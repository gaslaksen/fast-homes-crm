import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import Mailgun from 'mailgun.js';
import FormData from 'form-data';
import * as crypto from 'crypto';
import { Brand, DEFAULT_BRAND, DIG_DEEPER_BRAND, signOffLines } from '../common/company.constants';
import { brandFromRow } from '../companies/brands.service';

/**
 * All outbound email flows through Mailgun on a verified sending subdomain
 * (e.g. crm.quickcashhomebuyers.com). Visible From addresses use the matching
 * root domain (deals@ / user@quickcashhomebuyers.com) so recipients see a
 * natural address; DKIM signs as the subdomain. Replies are routed back into
 * Dealcore via a Reply-To on that same subdomain, whose MX points at Mailgun,
 * which POSTs them to the inbound webhook.
 *
 * There is more than one brand. Which one a lead gets is decided by
 * BrandsService.forLead() from the brands table, and the brand then picks the
 * sending domain, the From identity and the signature together. Anything with
 * no lead behind it (password resets, the daily brief, partner deal packages)
 * stays on the default brand. Each brand needs its own verified domain and its
 * own Mailgun inbound route; the webhook signing key is account-wide.
 */
/**
 * Everything Mailgun told us about a failure, on one line.
 *
 * err.message alone is only the HTTP status text - a bare "Forbidden" that
 * cannot distinguish a plan limit from an unverified domain from a recipient
 * Mailgun refuses to touch. The API's own explanation arrives on `details`
 * (and on some client versions `body.message`), which is the part worth
 * having in the logs at 3am.
 */
export function describeMailgunError(err: any): string {
  const status = err?.status ?? err?.statusCode ?? '';
  const detail =
    err?.details ||
    err?.body?.message ||
    err?.response?.body?.message ||
    '';
  const detailText =
    typeof detail === 'string' ? detail.trim() : JSON.stringify(detail);
  return [
    status ? `HTTP ${status}` : '',
    err?.message || 'unknown error',
    detailText ? `- ${detailText}` : '',
  ].filter(Boolean).join(' ');
}

/**
 * Whether Mailgun refused this send because of a sending limit rather than
 * anything wrong with the message.
 *
 * 429 is the documented rate-limit status; 420 is the one Mailgun actually
 * returns for the short-window recipient limit. Both arrive with an
 * explanation naming the limit, which is matched too so a status we have not
 * seen yet still reads as throttling rather than as a broken message we should
 * hammer three more times.
 */
export function isMailgunRateLimit(err: any): boolean {
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  if (status === 429 || status === 420) return true;
  const text = `${err?.message ?? ''} ${describeMailgunError(err)}`;
  return /rate limit|limit \(\d+\) exceeded|try again after|too many requests/i.test(text);
}

/**
 * The moment Mailgun told us to come back, e.g. "...try again after Thu, 06
 * Aug 2026 14:05:00 UTC".
 *
 * Worth preferring over any ceiling we maintain ourselves: it is authoritative,
 * it covers limits we do not know about, and it stays correct when the account
 * changes plan. Returns null when no usable time is quoted, leaving the caller
 * to fall back on its own guess.
 */
export function parseMailgunRetryAfter(err: any, now: Date = new Date()): Date | null {
  // A Retry-After header, when present, is expressed in seconds.
  const header =
    err?.headers?.['retry-after'] ??
    err?.response?.headers?.['retry-after'];
  if (header != null && String(header).trim() !== '') {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) {
      return new Date(now.getTime() + secs * 1000);
    }
  }

  const text = describeMailgunError(err);
  const m = /try again after\s+([^,;]*?(?:,\s*)?[^,;]*?(?:UTC|GMT|Z))/i.exec(text);
  if (!m) return null;
  const parsed = new Date(m[1].trim());
  if (isNaN(parsed.getTime())) return null;
  // A quoted time already in the past tells us nothing useful.
  return parsed > now ? parsed : null;
}

@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
  ) {}

  /** The default brand's sending domain, for mail that has no lead behind it. */
  private get domain(): string {
    return this.brandConfig().domain;
  }

  /**
   * How a brand actually sends: verified Mailgun domain plus deals identity.
   *
   * A brand whose domain is not configured yet falls back to the default brand
   * entirely, rather than pushing its copy through another brand's domain or
   * failing the send. DNS and Mailgun verification land before the env var
   * does, so an unset var means "not live yet" and those leads keep getting
   * default-brand email until it is. The returned `brand` is the one actually
   * used, so the signature can never disagree with the From address.
   */
  private brandConfig(brand?: Brand): {
    brand: Brand;
    domain: string;
    dealsAddress: string;
    dealsName: string;
  } {
    // A brand from BrandsService carries its email setup. A bare constant
    // (old callers, tests) gets the same fallbacks filled here.
    const b = brand?.email ? brand : brandFromRow({ key: (brand || DEFAULT_BRAND).key, legalName: (brand || DEFAULT_BRAND).companyName }, (k) => this.config.get<string>(k));
    const domain = b.email?.domain || '';
    // D.I.G. Deeper before its Mailgun domain was verified sent as Quick
    // Cash, rather than through another company's domain. Kept for that one
    // company. Any other company with no domain sends nothing under somebody
    // else's name: Mailgun refuses the send and the error says why.
    if (!domain && b.key === DIG_DEEPER_BRAND.key) {
      this.logger.warn(`No email domain for ${b.companyName}, sending as ${DEFAULT_BRAND.companyName} instead`);
      return this.brandConfig(DEFAULT_BRAND);
    }
    if (!domain) this.logger.error(`No email domain set for ${b.companyName}. Set one in Settings > Companies.`);
    return {
      brand: b,
      domain,
      dealsAddress: b.email?.fromAddress || (domain ? `deals@${domain}` : ''),
      dealsName: b.email?.fromName || b.companyName,
    };
  }

  private get mg() {
    const mailgun = new Mailgun(FormData as any);
    return mailgun.client({
      username: 'api',
      key: this.config.get<string>('MAILGUN_API_KEY') || '',
      url: this.config.get<string>('MAILGUN_API_BASE') || 'https://api.mailgun.net',
    });
  }

  /**
   * A clean, human-looking inbound address on the sending subdomain (whose MX
   * points at Mailgun). Replies here are matched back to a lead by the
   * In-Reply-To header first, then by sender email - so the address itself
   * carries no lead id and reads naturally (deals@crm..., ian@crm...).
   */
  private inboundReplyTo(localPart: string, domain: string = this.domain): string {
    const clean = (localPart || 'deals').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'deals';
    return `${clean}@${domain}`;
  }

  /**
   * The person on a surplus case an email went to, when it was not the
   * claimant: a relative or heir whose address this is. The claimant's own
   * address wins where both hold it. Null for every other lead.
   */
  private async heirIdForEmail(leadId: string, to: string): Promise<string | null> {
    const address = String(to || '').replace(/^.*<([^>]+)>.*$/, '$1').trim().toLowerCase();
    if (!address) return null;
    try {
      const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, select: { source: true, sellerEmail: true } });
      if (lead?.source !== 'SURPLUS' || String(lead.sellerEmail || '').toLowerCase() === address) return null;
      const heir = await this.prisma.surplusHeir.findFirst({
        where: {
          surplusDetail: { leadId },
          OR: [
            { email1: { equals: address, mode: 'insensitive' } },
            { email2: { equals: address, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
      });
      return heir?.id || null;
    } catch {
      return null;
    }
  }

  private buildFrom(displayName: string | undefined, address: string): string {
    return displayName ? `${displayName} <${address}>` : address;
  }

  /**
   * Low-level send + Email persistence. Callers pick the From identity.
   */
  private async send(params: {
    from: string;
    fromAddress: string;
    to: string;
    subject: string;
    bodyText: string;
    bodyHtml: string;
    replyTo?: string;
    inReplyTo?: string;
    references?: string;
    listUnsubscribeUrl?: string;
    orgId?: string | null;
    leadId?: string | null;
    sentByUserId?: string | null;
    tags?: string[];
    /** Sending brand's verified domain; defaults to the default brand's. */
    domain?: string;
    /** Mailgun open tracking (a pixel). Drip emails only (owner, 2026-12-09). */
    trackOpens?: boolean;
  }): Promise<{ mailgunId: string | null }> {
    const domain = params.domain || this.domain;
    const message: Record<string, any> = {
      from: params.from,
      to: params.to,
      subject: params.subject,
      text: params.bodyText,
      html: params.bodyHtml,
    };
    if (params.replyTo) message['h:Reply-To'] = params.replyTo;
    if (params.inReplyTo) message['h:In-Reply-To'] = params.inReplyTo;
    if (params.references) message['h:References'] = params.references;
    if (params.listUnsubscribeUrl) {
      message['h:List-Unsubscribe'] = `<mailto:unsubscribe@${domain}>, <${params.listUnsubscribeUrl}>`;
      message['h:List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }
    if (params.leadId) message['v:leadId'] = params.leadId;
    if (params.tags && params.tags.length) message['o:tag'] = params.tags;
    // Off unless asked for, whatever the domain's own setting says, so an
    // email a person writes is never tracked.
    message['o:tracking-opens'] = params.trackOpens ? 'yes' : 'no';

    let mailgunId: string | null = null;
    try {
      const res = await this.mg.messages.create(domain, message as any);
      // Mailgun returns id wrapped in angle brackets: <xxx@domain>
      mailgunId = (res?.id || '').replace(/^</, '').replace(/>$/, '') || null;
    } catch (err: any) {
      this.logger.error(`Mailgun send to ${params.to} failed: ${describeMailgunError(err)}`);
      throw err;
    }

    // Persist to the Email table so it shows in the lead conversation thread.
    if (params.orgId) {
      try {
        const heirId = params.leadId ? await this.heirIdForEmail(params.leadId, params.to) : null;
        await this.prisma.email.create({
          data: {
            orgId: params.orgId,
            leadId: params.leadId ?? null,
            direction: 'outbound',
            fromAddress: params.fromAddress,
            toAddress: params.to,
            subject: params.subject,
            bodyHtml: params.bodyHtml,
            bodyText: params.bodyText,
            sentByUserId: params.sentByUserId ?? null,
            sentAt: new Date(),
            threadId: params.leadId ?? null,
            mailgunMessageId: mailgunId,
            messageIdHeader: mailgunId ? `<${mailgunId}>` : null,
            heirId,
          },
        });
      } catch (err: any) {
        this.logger.warn(`Failed to persist Email record: ${err?.message}`);
      }
    }

    return { mailgunId };
  }

  /**
   * Initial lead outreach + any automated org-level email, sent as deals@.
   * Body is wrapped with the branded signature + unsubscribe footer.
   *
   * `brand` decides the sending domain, the From identity and the signature
   * together. Callers with a lead in hand should pass brandForLeadSource(),
   * never a brand of their own choosing.
   */
  async sendAsDeals(params: {
    orgId: string;
    to: string;
    subject: string;
    bodyText: string;
    leadId?: string;
    listUnsubscribeUrl?: string;
    sentByUserId?: string | null;
    brand?: Brand;
    /** Track opens: drip emails only. */
    trackOpens?: boolean;
  }): Promise<{ mailgunId: string | null }> {
    const identity = this.brandConfig(params.brand);
    const { bodyText, bodyHtml } = this.wrapEmailBody(
      params.bodyText,
      params.listUnsubscribeUrl,
      identity.brand,
    );
    return this.send({
      from: this.buildFrom(identity.dealsName, identity.dealsAddress),
      fromAddress: identity.dealsAddress,
      to: params.to,
      subject: params.subject,
      bodyText,
      bodyHtml,
      replyTo: this.inboundReplyTo('deals', identity.domain),
      listUnsubscribeUrl: params.listUnsubscribeUrl,
      orgId: params.orgId,
      leadId: params.leadId,
      sentByUserId: params.sentByUserId ?? null,
      tags: ['deals-outreach'],
      domain: identity.domain,
      trackOpens: !!params.trackOpens,
    });
  }

  /**
   * A reply/message sent by a logged-in user, appearing from their own
   * root-domain address (e.g. Ian@quickcashhomebuyers.com).
   *
   * On another brand the user keeps their mailbox name and takes that brand's
   * domain: Ian on a Dig Deeper thread writes as ian@digdeeperllc.com, with
   * replies routed back through ian@crm.digdeeperllc.com. The team asked for
   * this so a claimant sees the person they spoke to, not a shared deals@
   * box. Set EMAIL_DIGDEEPER_USER_FROM="deals" to put everyone back on the
   * brand's deals@ address (display name still the user's), for instance if
   * the per-user mailboxes do not exist and a direct reply would bounce.
   */
  /**
   * How a user-sent email will actually appear, without sending anything.
   *
   * sendAsUser and the composer's "sending as" line both read this, so a
   * preview cannot drift from the send it is previewing. That mattered enough
   * to share: the two disagreeing is exactly the bug the line exists to catch.
   */
  userSendIdentity(
    brand: Brand | undefined,
    userEmail: string,
  ): { fromAddress: string; replyTo: string; brandName: string } {
    const identity = this.brandConfig(brand);
    const localPart = (userEmail.split('@')[0] || '').trim().toLowerCase();
    const userDomain = (userEmail.split('@')[1] || '').trim().toLowerCase();
    // The user's own mailbox is used as is on Quick Cash (the team's own
    // company, whatever domain their login is on) and on any company whose
    // email lives on the same domain as the login.
    const ownBrand =
      identity.brand.key === DEFAULT_BRAND.key ||
      (!!userDomain && userDomain === (identity.dealsAddress.split('@')[1] || '').toLowerCase());
    let fromAddress: string;
    let replyLocalPart: string;
    if (ownBrand) {
      fromAddress = userEmail;
      replyLocalPart = localPart;
    } else {
      // The user's name on the brand's root domain, which is where the
      // brand's deals@ already lives (deals@digdeeperllc.com, so
      // ian@digdeeperllc.com). Falls back to deals@ when switched off or
      // when the user's address has no usable name in front of the @.
      const mode = (this.config.get<string>('EMAIL_DIGDEEPER_USER_FROM') || 'user').trim().toLowerCase();
      const rootDomain = identity.dealsAddress.split('@')[1] || '';
      const asSelf = mode !== 'deals' && /^[a-z0-9._-]+$/.test(localPart) && !!rootDomain;
      fromAddress = asSelf ? `${localPart}@${rootDomain}` : identity.dealsAddress;
      replyLocalPart = asSelf ? localPart : 'deals';
    }
    return {
      fromAddress,
      replyTo: this.inboundReplyTo(replyLocalPart, identity.domain),
      brandName: identity.brand.companyName,
    };
  }

  async sendAsUser(params: {
    orgId: string;
    user: { firstName?: string | null; lastName?: string | null; email: string };
    to: string;
    subject: string;
    bodyText: string;
    bodyHtml?: string;
    leadId?: string;
    inReplyToEmailId?: string;
    sentByUserId?: string | null;
    brand?: Brand;
  }): Promise<{ mailgunId: string | null }> {
    const identity = this.brandConfig(params.brand);
    const sender = this.userSendIdentity(params.brand, params.user.email);
    const displayName = [params.user.firstName, params.user.lastName].filter(Boolean).join(' ') || undefined;
    const signOff = signOffLines(identity.brand, displayName);

    // Thread onto the prior message if replying within a lead conversation.
    let inReplyTo: string | undefined;
    let references: string | undefined;
    if (params.inReplyToEmailId) {
      const prior = await this.prisma.email.findUnique({
        where: { id: params.inReplyToEmailId },
        select: { messageIdHeader: true },
      });
      if (prior?.messageIdHeader) {
        inReplyTo = prior.messageIdHeader;
        references = prior.messageIdHeader;
      }
    }

    // The composer hands over its own HTML, which wrapEmailBody never
    // touches, so a person's sign-off is appended to it here. A plain-text
    // caller goes through the wrap, which signs with the name in the block.
    let bodyText = params.bodyText;
    let bodyHtml: string;
    if (params.bodyHtml) {
      bodyHtml = params.bodyHtml;
      if (signOff) {
        bodyText = `${bodyText.trimEnd()}\n\n${signOff.join('\n')}`;
        bodyHtml = `${bodyHtml}\n${this.signOffHtml(identity.brand, signOff)}`;
      }
    } else {
      const wrapped = this.wrapEmailBody(params.bodyText, undefined, identity.brand, displayName);
      bodyText = wrapped.bodyText;
      bodyHtml = wrapped.bodyHtml;
    }
    return this.send({
      from: this.buildFrom(displayName, sender.fromAddress),
      fromAddress: sender.fromAddress,
      to: params.to,
      subject: params.subject,
      bodyText,
      bodyHtml,
      replyTo: sender.replyTo,
      inReplyTo,
      references,
      orgId: params.orgId,
      leadId: params.leadId,
      sentByUserId: params.sentByUserId ?? null,
      tags: ['user-reply'],
      domain: identity.domain,
    });
  }

  /**
   * Internal team email with a fully-formed HTML body (daily digest, ops
   * alerts). Unlike sendAsDeals/sendAsUser this does NOT run the body through
   * wrapEmailBody - the caller owns the whole document, signature included.
   * Nothing is persisted to the Email table because there is no lead thread.
   */
  async sendInternalHtml(params: {
    to: string;
    subject: string;
    html: string;
    text?: string;
    tags?: string[];
  }): Promise<{ mailgunId: string | null }> {
    const address = this.config.get<string>('EMAIL_INTERNAL_FROM') || 'deals@quickcashhomebuyers.com';
    const displayName = this.config.get<string>('EMAIL_INTERNAL_FROM_NAME') || 'Dealcore';

    const message: Record<string, any> = {
      from: this.buildFrom(displayName, address),
      to: params.to,
      subject: params.subject,
      html: params.html,
      'o:tag': params.tags?.length ? params.tags : ['internal'],
    };
    if (params.text) message.text = params.text;

    try {
      const res = await this.mg.messages.create(this.domain, message as any);
      const mailgunId = (res?.id || '').replace(/^</, '').replace(/>$/, '') || null;
      return { mailgunId };
    } catch (err: any) {
      this.logger.error(`Mailgun internal send to ${params.to} failed: ${describeMailgunError(err)}`);
      throw err;
    }
  }

  /**
   * Deal-package share email. Kept for the partners flow.
   */
  async sendDealPackage(to: string, subject: string, html: string, replyTo?: string) {
    const from = this.config.get('SMTP_FROM') || 'Deal Core <noreply@crm.quickcashhomebuyers.com>';
    const fromAddress = this.extractAddress(from);
    await this.mg.messages.create(this.domain, {
      from,
      to,
      subject,
      html,
      ...(replyTo ? { 'h:Reply-To': replyTo } : {}),
      'o:tag': ['deal-package'],
    });
  }

  async sendPasswordResetEmail(email: string, token: string, firstName: string) {
    const frontendUrl = this.config.get('FRONTEND_URL') || 'http://localhost:3000';
    const resetUrl = `${frontendUrl}/reset-password?token=${token}`;
    const from = this.config.get('SMTP_FROM') || 'Deal Core <noreply@crm.quickcashhomebuyers.com>';

    await this.mg.messages.create(this.domain, {
      from,
      to: email,
      subject: 'Reset your Deal Core password',
      'o:tag': ['password-reset'],
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 40px 20px;">
          <h2 style="color: #111827; margin-bottom: 16px;">Reset your password</h2>
          <p style="color: #4b5563; font-size: 14px; line-height: 1.6;">
            Hi ${firstName},
          </p>
          <p style="color: #4b5563; font-size: 14px; line-height: 1.6;">
            We received a request to reset your Deal Core password. Click the button below to choose a new password.
          </p>
          <div style="margin: 32px 0;">
            <a href="${resetUrl}" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 24px; border-radius: 8px;">
              Reset Password
            </a>
          </div>
          <p style="color: #9ca3af; font-size: 13px; line-height: 1.5;">
            This link expires in 1 hour. If you didn't request a password reset, you can safely ignore this email.
          </p>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />
          <p style="color: #9ca3af; font-size: 12px;">Deal Core, real estate deal intelligence</p>
        </div>
      `,
    });
  }

  private extractAddress(from: string): string {
    const m = from.match(/<([^>]+)>/);
    return m ? m[1] : from;
  }

  // ─── Unsubscribe token machinery (moved from GmailService) ──────────────────

  /**
   * Build a stateless, HMAC-signed unsubscribe URL for a lead. Reused by
   * campaign sends and any transactional email that should honor opt-outs.
   */
  buildUnsubscribeUrl(leadId: string, heirId?: string | null): string {
    // A person on a surplus case gets a link naming them, so their click
    // unsubscribes them and leaves the claimant alone. Ids are cuids, which
    // never contain ':' or '.'.
    const subject = heirId ? `${leadId}:${heirId}` : leadId;
    const token = `${subject}.${this.signUnsubscribe(subject)}`;
    const apiBase = this.config.get<string>('API_URL') || 'https://api.mydealcore.com';
    return `${apiBase.replace(/\/$/, '')}/email/unsubscribe?token=${encodeURIComponent(token)}`;
  }

  /**
   * Verify an unsubscribe token and return who it names if valid, else null.
   * heirId is set when the email went to a person on a surplus case rather
   * than the lead. Tokens minted before people could be mailed carry the
   * leadId alone and still verify.
   */
  verifyUnsubscribeToken(token: string): { leadId: string; heirId: string | null } | null {
    if (!token || typeof token !== 'string') return null;
    const idx = token.lastIndexOf('.');
    if (idx <= 0) return null;
    const subject = token.slice(0, idx);
    const sig = token.slice(idx + 1);
    const expected = this.signUnsubscribe(subject);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return null;
    if (!crypto.timingSafeEqual(a, b)) return null;
    const [leadId, heirId] = subject.split(':');
    return { leadId, heirId: heirId || null };
  }

  private signUnsubscribe(leadId: string): string {
    const secret = this.config.get<string>('JWT_SECRET') || 'dev-secret-key';
    return crypto
      .createHmac('sha256', secret)
      .update(leadId)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  /**
   * The sign-off as an HTML block, for appending to editor HTML that is not
   * going through wrapEmailBody. Same lines, same order, links on the site
   * and the phone.
   */
  private signOffHtml(brand: Brand, lines: string[]): string {
    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const rendered = lines.map((line) => {
      if (line === brand.website && brand.websiteUrl) {
        return `<a href="${escape(brand.websiteUrl)}" style="color:#555;text-decoration:none;">${escape(line)}</a>`;
      }
      if (line === brand.phone) {
        return `<a href="tel:${brand.phoneE164}" style="color:#555;text-decoration:none;">${escape(line)}</a>`;
      }
      return escape(line);
    });
    return `<p style="margin:16px 0 0 0;color:#555;">${rendered.join('<br>')}</p>`;
  }

  /**
   * Wrap a plain-text body into a branded plain+HTML pair with the sending
   * brand's signature and an optional unsubscribe footer. Defaults to the
   * default brand so existing callers are unaffected. `signedBy` puts the
   * sending person's name at the top of the block, for a brand that signs
   * every message a person sends.
   */
  wrapEmailBody(
    bodyText: string,
    unsubscribeUrl?: string,
    brand: Brand = DEFAULT_BRAND,
    signedBy?: string | null,
  ): { bodyText: string; bodyHtml: string } {
    const companyName = brand.companyName;
    const phone = brand.phone;
    const website = brand.website;
    const websiteHref = brand.websiteUrl;
    const name = brand.signOff ? (signedBy || '').trim() : '';

    // Name, company, website, phone: the order the team asked for. A brand
    // with no public site omits the line rather than printing a blank.
    const textSignature = `\n\n-\n${name ? `${name}\n` : ''}${companyName}${website ? `\n${website}` : ''}\n${phone}`;
    const textUnsub = unsubscribeUrl ? `\n\nNot interested? Unsubscribe: ${unsubscribeUrl}` : '';
    const finalText = `${bodyText}${textSignature}${textUnsub}`;

    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const paragraphs = bodyText
      .split(/\n{2,}/)
      .map((p) => `<p style="margin:0 0 14px 0;">${escape(p).replace(/\n/g, '<br>')}</p>`)
      .join('\n');

    const unsubHtml = unsubscribeUrl
      ? `<p style="margin:16px 0 0 0;font-size:12px;color:#888;">
  If these messages aren't useful, you can
  <a href="${escape(unsubscribeUrl)}" style="color:#888;text-decoration:underline;">unsubscribe here</a>
  and we won't contact you again.
</p>`
      : '';

    const bodyHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;">
<div style="max-width:600px;margin:0 auto;padding:24px 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#222;background:#ffffff;">
${paragraphs}
<div style="margin-top:24px;padding-top:16px;border-top:1px solid #e5e5e5;font-size:14px;color:#555;">
  ${name ? `<div style="font-weight:600;color:#222;">${escape(name)}</div>` : ''}
  <div style="${name ? '' : 'font-weight:600;color:#222;'}">${companyName}</div>
  ${website && websiteHref ? `<div><a href="${escape(websiteHref)}" style="color:#555;text-decoration:none;">${escape(website)}</a></div>` : ''}
  <div><a href="tel:${brand.phoneE164}" style="color:#555;text-decoration:none;">${phone}</a></div>
</div>
${unsubHtml}
</div>
</body>
</html>`;

    return { bodyText: finalText, bodyHtml };
  }
}
