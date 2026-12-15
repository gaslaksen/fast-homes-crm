import { Injectable, Inject, forwardRef, Logger, Optional, NotFoundException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { ScoringService } from '../scoring/scoring.service';
import { DripService } from '../drip/drip.service';
import { CampaignEnrollmentService } from '../campaigns/campaign-enrollment.service';
import { LEAD_EMAILS_SELECT, knownEmails } from '../campaigns/campaign-recipient';
import { LeadsService } from '../leads/leads.service';
import { SmsProvider, createSmsProvider } from './sms.provider';
import { MailerService } from '../mailer/mailer.service';
import { Brand, DEFAULT_PERSONA_NAME, brandForLeadSource, businessNameForLead, signOffLines } from '../common/company.constants';
import { BrandsService } from '../companies/brands.service';
import { PushService } from '../push/push.service';
import { ComplianceService } from './compliance.service';
import { PhoneNumbersService } from '../phone-numbers/phone-numbers.service';
import { LeadPhonesService } from '../phone-numbers/lead-phones.service';
import { SurplusProgressService } from '../surplus/surplus-progress.service';
import { isSignedStage } from '../surplus/surplus-progress.util';
import { DisclosureContext, DisclosureHoldException, disclosureHolds, isRelativeRole } from '../surplus/surplus-disclosure.util';
import { formatPhoneNumber } from '@fast-homes/shared';
import { OptOutService } from '../opt-out/opt-out.service';
import { SendHoursService } from '../send-hours/send-hours.service';
import { TextReachService } from '../text-reach/text-reach.service';
import { SEND_HOURS, isAllowed, sendTimeFor } from '../send-hours/send-hours.util';
import { isCarrierStop, isOptOutReply } from '../opt-out/opt-out.util';
import { dealFitFlags, propertyContextForPrompt } from '../leads/property-fit.util';
import { htmlToText, normalizeEditorHtml } from './html-to-text.util';
import {
  DUPLICATE_WINDOW_MS,
  SendRefusedError,
  numberSpellings,
  permanentProviderCode,
  sameWords,
} from './send-guard';

const MAX_AUTO_RESPONSES_PER_DAY = 20;
const AUTO_RESPONSE_DELAY_MS = 180_000;       // 3 minutes — wait for seller to finish typing
const DEMO_AUTO_RESPONSE_DELAY_MS = 2_000;    // 2 seconds in demo mode

// Send hours: an AI reply goes out only between 9 AM and 8 PM in the
// recipient's own time (SendHoursService). A text that arrives outside them
// gets the short acknowledgment at once, since it answers what they just
// sent, and the AI reply waits for their morning.

/**
 * Build a brief "after-hours acknowledgment" message — tells the seller we
 * received their message and will follow up in the morning. Warm and human.
 */
function buildAfterHoursAck(sellerFirstName: string, businessName: string): string {
  const name = sellerFirstName || 'there';
  return `Hey ${name}, got your message! We are not available right now but will follow up first thing in the morning. Talk soon!`;
}

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);
  private smsProvider: SmsProvider;
  private twilioNumber: string;
  // Debounce map: leadId → pending timer handle. When a new inbound message arrives
  // before the timer fires, we cancel the old one and schedule a fresh one so we
  // always respond to the seller's LAST message, not each individual one.
  private pendingResponseTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private prisma: PrismaService,
    private scoringService: ScoringService,
    private config: ConfigService,
    @Inject(forwardRef(() => DripService))
    private dripService: DripService,
    @Inject(forwardRef(() => CampaignEnrollmentService))
    private campaignEnrollmentService: CampaignEnrollmentService,
    @Inject(forwardRef(() => LeadsService))
    private leadsService: LeadsService,
    private mailerService: MailerService,
    private pushService: PushService,
    private complianceService: ComplianceService,
    private phoneNumbers: PhoneNumbersService,
    private leadPhones: LeadPhonesService,
    /** Moves a surplus case's stage and owner as a side effect of a text or email. */
    private progress?: SurplusProgressService,
    /** The one opt-out. Optional only so specs can build the service bare. */
    private optOut?: OptOutService,
    /** Recipient-local send hours. Optional only so specs can build the service bare. */
    private sendHours?: SendHoursService,
    /** Which company a lead sends as. Optional only so specs can build the service bare. */
    @Optional() private brands?: BrandsService,
    /** Landlines and numbers that never deliver. Optional only so specs can build the service bare. */
    @Optional() private textReach?: TextReachService,
  ) {
    this.smsProvider = createSmsProvider(this.config);
    this.twilioNumber = this.config.get<string>('TWILIO_PHONE_NUMBER') || '';
  }

  /**
   * Generate AI message drafts
   */
  async generateDrafts(leadId: string, context?: string) {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
      },
    });

    if (!lead) {
      throw new Error('Lead not found');
    }

    const conversationHistory = lead.messages.map(
      (m) => `${m.direction}: ${m.body}`,
    );

    const inboundMessages = lead.messages.filter((m) => m.direction === 'INBOUND');
    const lastInboundMessage = inboundMessages.length > 0
      ? inboundMessages[0].body  // messages ordered desc, so [0] is most recent
      : undefined;

    const drafts = await this.scoringService.generateMessageDrafts(
      {
        sellerName: lead.sellerFirstName,
        propertyAddress: lead.propertyAddress,
        personaName: (await this.brandFor(lead)).personaName,
        conversationHistory,
        purpose: context,
        knownData: {
          askingPrice: lead.askingPrice,
          timeline: lead.timeline,
          conditionLevel: lead.conditionLevel,
          ownershipStatus: lead.ownershipStatus,
        },
        lastInboundMessage,
      },
      undefined,
      lead,
      lead.messages,
    );

    return drafts;
  }

  /**
   * Send outbound message via Twilio
   */
  /**
   * Send an outbound SMS.
   *
   * `fromNumber` is the composer's explicit choice. Left undefined, the number
   * is resolved per lead: replies stick to whichever of our numbers that seller
   * already knows, and only a brand-new lead falls through to the default.
   * Anything supplied is validated against the allowlist, never used directly.
   *
   * `toNumber` is the composer's choice of which of the seller's numbers to
   * text. Foreclosure and probate skip traces attach up to four, and the one on
   * the Lead is not always the one that answers. Left undefined it is the
   * primary, which is what every automated path (drip, campaigns, auto-response)
   * uses. A value that is not on file for this lead is rejected rather than
   * redirected, so a stale picker cannot text a stranger.
   */
  async sendMessage(
    leadId: string,
    body: string,
    userId?: string,
    fromNumber?: string,
    toNumber?: string,
    /**
     * What is sending when no person is: 'drip' (a campaign or the CAMP
     * drip), 'ai' (an AI reply) or 'auto' (any other automated text). Shown
     * on the thread so a drip text is never taken for the AI agent.
     */
    source?: 'drip' | 'ai' | 'auto',
  ) {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
    });

    if (!lead) {
      throw new Error('Lead not found');
    }

    // Stop all automated sends: nothing automated goes to anybody on this
    // lead. A person can still text by hand.
    if (!userId && lead.sendsHeldAt) {
      throw new SendRefusedError('held', 'Automated sends are stopped on this lead');
    }

    const to = toNumber
      ? await this.leadPhones.resolveTo(leadId, toNumber)
      : formatPhoneNumber(lead.sellerPhone);
    // A person on a surplus case keeps their own footer clock and their own
    // opt-out. The lead's own slots win when a number is on both.
    const heirId = toNumber ? await this.leadPhones.heirIdForNumber(leadId, to).catch(() => null) : null;
    // Whoever this text reaches must not have opted out. The claimant's
    // opt-out is the claimant's alone: a relative on the case who never said
    // stop can still be texted (Geoff, 2026-12-02), and a relative's own stop
    // blocks only them.
    if (heirId) {
      const person = await this.prisma.surplusHeir.findUnique({
        where: { id: heirId },
        select: { name: true, doNotCall: true },
      });
      if (person?.doNotCall) {
        throw new SendRefusedError('blocked', `${person.name} is marked do not contact and cannot be texted`);
      }
    } else if (lead.doNotContact) {
      throw new SendRefusedError('blocked', 'Lead is marked as Do Not Contact');
    }
    // The per-number flag, not just the lead's do-not-contact. A surplus skip
    // trace routinely returns numbers on the federal registry or a litigator
    // list, and the flag beside the number was only ever a hint until here.
    const flag = await this.leadPhones.dncFor(leadId, to).catch(() => null);
    if (flag) {
      throw new SendRefusedError('blocked', `That number is flagged ${flag} and cannot be texted`);
    }
    // A landline, or a number Twilio has said texts do not reach, gets no
    // automated text: each one is billed and none arrives. The first text to
    // a number looks its line type up. A person sending by hand decides.
    if (!userId && this.textReach) {
      const cannot = await this.textReach.refusalFor(to);
      if (cannot) throw new SendRefusedError('blocked', cannot);
    }
    // The lead's footer clock is the claimant's, and the first text to a son
    // has to say who is writing and how to stop it even when the claimant
    // already heard that.
    const heirFooter = heirId
      ? await this.prisma.surplusHeir.findUnique({ where: { id: heirId }, select: { complianceFooterSentAt: true } })
      : null;
    // What may be said depends on who is reading it. A relative never hears
    // the amount or the source; the claimant hears the source once signed.
    if (lead.source === 'SURPLUS') await this.holdIfDisclosing(leadId, body, heirId);
    const from =
      (await this.phoneNumbers.resolveForLead(leadId, fromNumber).catch(() => null)) ||
      this.twilioNumber;

    // On a brand that signs, a text a person sends ends with their name, the
    // company, the site and the phone, so the claimant always has somebody
    // to come back to. Automated sends (no userId) are left alone: their
    // templates already carry the number and there is nobody to name.
    const text = userId ? await this.signTextAsUser(body, lead, userId) : body;

    // Compliance footer (sender ID + opt-out). Twilio does not add either, so
    // it is attached here per Settings > Messaging Compliance: first message to
    // this lead, then optionally on a repeating interval. Applied before the
    // Message row is written so the stored body matches what the seller sees.
    let outboundBody = text;
    let stampFooterSent = false;
    try {
      const compliance = await this.complianceService.get();
      // The sender name must be the company whose campaign the text goes out
      // under, which resolveForLead has just made the lead's own brand.
      const sendingBrand = await this.brandFor(lead);
      const footer = this.complianceService.buildFooter(compliance, sendingBrand);
      const attach = await this.complianceService.shouldAttachFooter(
        compliance,
        heirId ? heirFooter?.complianceFooterSentAt ?? null : lead.complianceFooterSentAt,
        sendingBrand,
      );
      if (attach) {
        const withFooter = this.complianceService.applyFooter(text, footer);
        if (withFooter !== text) {
          outboundBody = withFooter;
          stampFooterSent = true;
        }
      }
    } catch (err: any) {
      this.logger.warn(`Compliance footer lookup failed for ${leadId}: ${err.message}`);
    }

    // Duplicate guard: an automated text never repeats the same words to the
    // same phone within a day, whichever lead or sender it comes from. A
    // FAILED row counts when it reached Twilio (it has a sid: undelivered or
    // filtered by the carrier), since the carrier saw it; only one refused
    // before it left does not. On 2026-12-11 the same wording went to one
    // phone twice within hours because both copies showed FAILED. A person
    // sending by hand decides for themselves.
    if (!userId) {
      const recent = await this.prisma.message.findMany({
        where: {
          direction: 'OUTBOUND',
          to: { in: numberSpellings(to) },
          OR: [{ status: { not: 'FAILED' } }, { twilioSid: { not: null } }],
          createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
        },
        select: { body: true },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
      if (recent.some((m) => sameWords(m.body, outboundBody) || sameWords(m.body, text))) {
        throw new SendRefusedError('duplicate', `The same text already went to ${to} in the last 24 hours`);
      }
    }

    // Create message record
    const message = await this.prisma.message.create({
      data: {
        leadId,
        direction: 'OUTBOUND',
        status: 'PENDING',
        body: outboundBody,
        from,
        to,
        sentByUserId: userId ?? null,
        source: userId ? null : source ?? 'auto',
        heirId,
      },
    });
    await this.syncThreadSummary(leadId, outboundBody, 'OUTBOUND');
    await this.markSurplusUpdated(leadId, lead.source);
    if (lead.source === 'SURPLUS') {
      await this.progress?.owned(leadId, userId, 'first text');
      // A teammate has stepped into this conversation: the drip to the same
      // person pauses, the way the wholesale inbox pauses the AI when a
      // human replies. A relative's drip pauses when the relative is texted;
      // the claimant's keeps going. Resume from the campaign page.
      if (userId) await this.pauseDripFor(leadId, heirId || null, userId);
    }

    try {
      const sent = await this.smsProvider.sendSms(to, from, outboundBody);

      if (stampFooterSent && heirId) {
        await this.prisma.surplusHeir
          .update({ where: { id: heirId }, data: { complianceFooterSentAt: new Date() } })
          .catch((err) =>
            this.logger.warn(`Failed to stamp complianceFooterSentAt for case person ${heirId}: ${err.message}`),
          );
      } else if (stampFooterSent) {
        await this.prisma.lead
          .update({ where: { id: leadId }, data: { complianceFooterSentAt: new Date() } })
          .catch((err) =>
            this.logger.warn(`Failed to stamp complianceFooterSentAt for ${leadId}: ${err.message}`),
          );
      }

      await this.prisma.message.update({
        where: { id: message.id },
        data: {
          twilioSid: sent.sid,
          status: 'SENT',
          sentAt: new Date(),
        },
      });

      this.logger.log(`Message sent via ${this.smsProvider.constructor.name}: ${sent.sid}`);

      // Record touch (activity log + pipeline tracking)
      await this.leadsService.recordTouch(leadId, 'MESSAGE_SENT', {
        userId,
        description: userId ? `Message sent to ${to}` : `Auto-response sent to ${to}`,
        metadata: { body: text.substring(0, 100), automated: !userId },
      });

      // If an agent manually sent a message, pause AI and cancel any active drip
      if (userId) {
        await this.prisma.lead.update({
          where: { id: leadId },
          data: { autoRespond: false },
        });
        try {
          await this.dripService.cancelByLeadId(leadId, 'Agent manually sent a message');
        } catch {
          // Drip may not exist — that's fine
        }
        this.logger.log(`🤚 Agent manual send for lead ${leadId} — AI auto-respond paused`);
      }

      return message;
    } catch (error) {
      // Mark as failed
      await this.prisma.message.update({
        where: { id: message.id },
        data: { status: 'FAILED' },
      });

      // A refusal about the number itself (region not enabled, opted out at
      // the carrier, not a mobile) fails the same way every time. Say so, so
      // automated senders stop instead of retrying into it.
      const code = permanentProviderCode(error);
      if (code) {
        await this.textReach?.recordDelivery(to, 'failed', code);
        throw new SendRefusedError('blocked', `Failed to send message: ${error.message} (Twilio ${code})`);
      }
      throw new Error(`Failed to send message: ${error.message}`);
    }
  }

  /**
   * The number an automated reply should go to: whichever of the seller's
   * numbers last wrote in, else the primary. Never throws, and returns
   * undefined on any failure so sendMessage falls back to the primary rather
   * than the reply being lost.
   *
   * Only replies use this. Initial outreach, drip and campaigns still start on
   * the primary, since nothing has come in yet to reply to.
   */
  private async replyToFor(leadId: string): Promise<string | undefined> {
    try {
      return (await this.leadPhones.selectedToFor(leadId)) || undefined;
    } catch (err: any) {
      this.logger.warn(`Reply-to lookup failed for ${leadId}: ${err.message}`);
      return undefined;
    }
  }

  /**
   * Check if auto-response is allowed for this lead (safety controls).
   */
  private async canAutoRespond(leadId: string): Promise<boolean> {
    // ── Global master switch — always checked first ──────────────────────────
    const settings = await this.prisma.dripSettings.findUnique({ where: { id: 'default' } });
    if (!settings?.aiSmsEnabled) {
      this.logger.log(`⏸️  AI SMS master switch OFF — blocking auto-respond for lead ${leadId}`);
      return false;
    }

    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) return false;
    if (!lead.autoRespond) {
      this.logger.log(`⏸️ Auto-respond disabled for lead ${leadId}`);
      return false;
    }
    if (lead.sendsHeldAt) {
      this.logger.log(`⏸️ Automated sends stopped on lead ${leadId}`);
      return false;
    }
    if (lead.doNotContact) {
      this.logger.log(`🚫 Lead ${leadId} is Do Not Contact — blocking auto-respond`);
      return false;
    }

    // Check daily limit
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (lead.autoResponseDate && new Date(lead.autoResponseDate) >= today) {
      if (lead.autoResponseCount >= MAX_AUTO_RESPONSES_PER_DAY) {
        this.logger.warn(`Lead ${leadId}: daily auto-response limit reached (${MAX_AUTO_RESPONSES_PER_DAY})`);
        return false;
      }
    }

    return true;
  }

  /**
   * Increment the auto-response counter for rate limiting.
   */
  private async incrementAutoResponseCount(leadId: string): Promise<void> {
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) return;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const isToday = lead.autoResponseDate && new Date(lead.autoResponseDate) >= today;

    await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        autoResponseCount: isToday ? lead.autoResponseCount + 1 : 1,
        autoResponseDate: new Date(),
      },
    });
  }

  /**
   * Generate and send an automatic response based on CAMP prompt selection.
   * Returns the sent message body, or null if auto-response was skipped.
   */

  /** The company a lead sends as, from the brands table (BrandsService). */
  private brandFor(lead: { source?: string | null; organizationId?: string | null }): Promise<Brand> {
    return this.brands ? this.brands.forLead(lead) : Promise.resolve(brandForLeadSource(lead.source));
  }

  /** The company name a message to this lead says. */
  private businessName(
    lead: { source?: string | null; organizationId?: string | null },
    organizationName?: string | null,
  ): Promise<string> {
    return this.brands
      ? this.brands.businessNameForLead(lead, organizationName)
      : Promise.resolve(businessNameForLead(lead.source, organizationName));
  }

  /**
   * Append the sending person's sign-off to a text on a brand that signs.
   * Returns the body untouched on any other brand or when the user cannot
   * be read, so a lookup hiccup never blocks a send.
   */
  private async signTextAsUser(
    body: string,
    lead: { source?: string | null; organizationId?: string | null },
    userId: string,
  ): Promise<string> {
    const brand = await this.brandFor(lead);
    if (!brand.signOff) return body;
    const user = await this.prisma.user
      .findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } })
      .catch(() => null);
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ');
    const lines = signOffLines(brand, name);
    if (!lines) return body;
    return `${body.trimEnd()}\n\n${lines.join('\n')}`;
  }
  async sendAutoResponse(leadId: string, justExtracted?: Record<string, any>): Promise<string | null> {
    if (!(await this.canAutoRespond(leadId))) {
      return null;
    }

    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        messages: { orderBy: { createdAt: 'asc' }, take: 20 },
        organization: true,
      },
    });
    if (!lead) return null;

    const autoBusinessName = await this.businessName(lead, (lead as any).organization?.name);
    const conversationHistory = lead.messages.map(
      (m) => `${m.direction}: ${m.body}`,
    );

    // Find last inbound message
    const inboundMessages = lead.messages.filter((m) => m.direction === 'INBOUND');
    const lastInboundMessage = inboundMessages.length > 0
      ? inboundMessages[inboundMessages.length - 1].body
      : undefined;

    // Build a description of what was just extracted for acknowledgment
    const justExtractedDescriptions: string[] = [];
    if (justExtracted) {
      if (justExtracted.askingPrice != null) {
        // If seller gave a range, acknowledge both ends naturally
        if (justExtracted._askingPriceHigh) {
          const lo = Number(justExtracted.askingPrice).toLocaleString();
          const hi = Number(justExtracted._askingPriceHigh).toLocaleString();
          justExtractedDescriptions.push(`their asking price range is $${lo}–$${hi}`);
        } else {
          justExtractedDescriptions.push(`their asking price is $${Number(justExtracted.askingPrice).toLocaleString()}`);
        }
      } else if (justExtracted._askingPriceRaw) {
        // AI saw a price-like answer but couldn't pin down a number — still acknowledge it
        justExtractedDescriptions.push(`they mentioned a price of "${justExtracted._askingPriceRaw}" (treat this as their ballpark)`);
      }
      if (justExtracted.timeline != null) {
        // Describe urgency in plain language — do NOT give the AI a specific day number.
        // A short extracted timeline (e.g. 7 days) is an AI estimate from casual language;
        // actual closing timelines are discussed by the team, typically 30-60 days minimum.
        const days = justExtracted.timeline;
        const urgencyLabel = days <= 14 ? 'they want to move urgently / as soon as possible'
          : days <= 30 ? 'they want to move quickly, within about a month'
          : days <= 90 ? 'they have a moderate timeline of a couple months'
          : 'they are flexible on timing';
        justExtractedDescriptions.push(urgencyLabel);
      }
      if (justExtracted.conditionLevel != null) justExtractedDescriptions.push(`the property condition is ${justExtracted.conditionLevel}`);
      if (justExtracted.ownershipStatus != null) justExtractedDescriptions.push(`their ownership status is ${justExtracted.ownershipStatus}`);
      if (justExtracted.distressSignals != null) justExtractedDescriptions.push(`distress signals: ${justExtracted.distressSignals.join(', ')}`);
    }
    const justExtractedSummary = justExtractedDescriptions.length > 0
      ? `The seller just told you ${justExtractedDescriptions.join(' and ')}. Simply confirm you received their answer (e.g. "Got it", "Thanks for sharing that") — do NOT agree to, commit to, or validate their price or timeline. You are gathering information only, not making any offer or promise.`
      : '';

    // ── Determine CAMP progress ────────────────────────────────────────────────
    // Instead of rigid ordering, we just tell the AI what's known and unknown
    // and let it decide what to explore next based on conversation flow.
    const campFields = [
      { field: 'timeline', label: 'Timeline/Priority', known: lead.timeline != null },
      { field: 'askingPrice', label: 'Asking Price', known: lead.askingPrice != null },
      { field: 'conditionLevel', label: 'Property Condition', known: lead.conditionLevel != null },
      { field: 'ownershipStatus', label: 'Ownership/Authority', known: lead.ownershipStatus != null },
    ];

    const campComplete = campFields.every(f => f.known);
    const missingFields = campFields.filter(f => !f.known).map(f => f.label);
    const knownFields = campFields.filter(f => f.known).map(f => f.label);

    // ── Build rich property context so the AI can respond intelligently ────────
    // Pulls beds/baths/sqft/year, ARV (with ask-vs-ARV ratio), as-is/excellent
    // range, last sale, equity, MLS history & photos, photo-based repair range,
    // distress signals, and deal-fit concerns from the centralized helper.
    const latestCompAnalysis = await this.prisma.compAnalysis
      .findFirst({
        where: { leadId },
        orderBy: { createdAt: 'desc' },
        select: { photoRepairLow: true, photoRepairHigh: true },
      })
      .catch(() => null);
    const propertyContext = propertyContextForPrompt(lead, { latestCompAnalysis });
    const fitFlags = dealFitFlags(lead);

    // MLS listing status check disabled — automated check was producing false positives
    // on nearly every lead. isActiveListing logic removed until a reliable source is found.
    const isActiveListing = false; // disabled

    // ── Build the purpose string — conversational, AI decides the approach ─────
    let purpose: string;

    // We track whether this turn is an expectations-setting turn so the caller
    // can stamp `lead.expectationsSetAt` only after the message actually sends.
    //
    // Two ways an expectations turn can fire:
    //  1. CAMP complete + ANY fit concern unresolved (the standard path).
    //  2. EARLY money-killer: the asking price is known and the deal
    //     mathematically cannot pencil (ask >= ARV, mortgage > MAO, or a
    //     recent at-market purchase + high ask). In that case there's no
    //     point gathering ownership/condition first — the seller deserves
    //     a transparent expectations conversation NOW. (Meghan Kinee thread,
    //     2026-05-08: bought 2024 for $309k, owes $304k on FHA, asking $300k,
    //     ARV ~$288k — there was no math that worked, but the AI was still
    //     plodding through CAMP.)
    const earlyMoneyKiller =
      !lead.expectationsSetAt &&
      lead.askingPrice != null &&
      fitFlags.dealCannotPencil;
    const needsExpectationsTurn =
      !lead.expectationsSetAt &&
      ((campComplete && fitFlags.hasOpenFitConcern) || earlyMoneyKiller);

    // ── Photo turn ────────────────────────────────────────────────────────────
    // CAMP used to hand straight off to the closing message, so the thread died
    // the moment the last field landed. Now that sellers text photos in directly
    // (inbound MMS is stored on Message.mediaUrls), we spend one more turn asking
    // for them and only close on the reply after that.
    const sellerSentPhotos = lead.messages.some(
      (m) => m.direction === 'INBOUND' && Array.isArray(m.mediaUrls) && m.mediaUrls.length > 0,
    );
    const needsPhotoTurn =
      campComplete &&
      !needsExpectationsTurn &&
      !lead.photosRequestedAt &&
      !sellerSentPhotos;

    const isClosingTurn = campComplete && !needsExpectationsTurn && !needsPhotoTurn;

    if (needsPhotoTurn) {
      // CAMP is complete but we have no photos yet. Spend a turn asking for them
      // by text (MMS) rather than closing. autoRespond stays on, so the seller's
      // reply (with or without photos) triggers the closing turn next pass.
      purpose = `${propertyContext}CAMP COMPLETE, BUT DO NOT CLOSE THE CONVERSATION YET. This turn is the photo request.
Your message must:
1. Briefly acknowledge what ${lead.sellerFirstName} just told you.
2. Ask them to text a few photos of the property right here in this thread. Make it easy and low effort, for example a handful of quick phone shots of the main living areas, kitchen, bathrooms and anything that needs work.
3. Explain in one short clause why it helps, for example so the team can put together an accurate number without needing to schedule a walkthrough first.
4. Keep it casual and human, two or three sentences at most.
5. Do NOT send any link. Do NOT mention a website, a portal, a page, an upload form, or email. Photos come back as a text reply to this same number.
6. Do NOT use closing language like "before I let you go", "thanks for everything", or "the team will review and reach out". The conversation is still open.
7. Do NOT repeat back their price or timeline in a way that implies agreement or commitment.`;
    } else if (isClosingTurn) {
      // CAMP is complete — close the conversation warmly, no more questions
      const knownSummary = [
        lead.timeline != null ? `timeline of ${lead.timeline === 365 ? 'no specific urgency' : `~${lead.timeline} days`}` : null,
        lead.askingPrice != null ? `asking price around $${Number(lead.askingPrice).toLocaleString()}` : null,
        lead.conditionLevel != null ? `property in ${lead.conditionLevel} condition` : null,
        lead.ownershipStatus != null ? `ownership: ${lead.ownershipStatus.replace('_', ' ')}` : null,
      ].filter(Boolean).join(', ');

      const photoAck = sellerSentPhotos
        ? `\n${lead.sellerFirstName} has already texted photos in this thread. Thank them for the photos specifically, in your own words.`
        : '';

      purpose = `${propertyContext}CAMP COMPLETE — DO NOT ASK ANY MORE QUESTIONS. This is your closing message.
What you know: ${knownSummary || 'gathered all key details'}.${photoAck}
Your message must:
1. Thank ${lead.sellerFirstName} sincerely for their time and for sharing
2. Tell them someone from the team will review the information and reach out soon to discuss next steps
3. Keep it warm and genuine
4. Do NOT ask anything. Do NOT request more info. End the conversation professionally.
5. Do NOT repeat back their price or timeline in a way that implies agreement or commitment.
6. Do NOT send any link and do NOT mention a website, portal, page, or upload form.`;
    } else if (needsExpectationsTurn) {
      // The team has flagged a deal-fit concern that needs to be surfaced
      // honestly before we wrap up. This is its own turn — autoRespond stays
      // on, and the next inbound message will trigger the closing turn.
      const concernsList = fitFlags.concerns.map(c => `  - ${c}`).join('\n');
      const moneyKillerNote = earlyMoneyKiller
        ? `\nThis is being surfaced EARLY (without waiting for the rest of CAMP) because the math fundamentally does not work — there's no point asking more questions before being honest with the seller about the fit.`
        : '';
      purpose = `${propertyContext}DEAL-FIT EXPECTATIONS TURN — surface the flagged concern(s) to the seller before we wrap up.${moneyKillerNote}

Concerns to surface honestly (in your own words, in Dax's voice):
${concernsList}

This message must:
1. Briefly acknowledge what the seller just said.
2. Set realistic expectations on the flagged concern(s):
   - If ask-at-or-above-ARV: explain plainly that cash investors typically pay 60-70% of ARV (after-repair value), so paying near retail is not how the cash-offer model works. Don't quote a specific ARV number to them. Suggest listing with a realtor may be a better path.
   - If mortgage-exceeds-MAO: gently note that, given what cash investors typically offer (60-70% of ARV), our offer would not cover their loan payoff, so they'd likely have to bring money to the table at closing. That usually means listing on the open market is a better fit. Do NOT mention you know their specific mortgage balance — just describe the gap honestly.
   - If recent-purchase-no-equity: acknowledge that buying recently at near-current value leaves very thin equity, which makes a cash investor offer hard to pencil. Don't quote their purchase price unless they bring it up.
   - If manufactured/leased-land: be straight that those typically aren't a fit for cash buyers like us.
3. Leave the door open. Ask one open-ended follow-up — what's driving their timeline, whether they want the team to still take a look, or whether listing might be a better path.
4. Do NOT promise an offer. Do NOT say the team will reach out yet — that comes after they reply.
5. Do NOT use closing language like "before I let you go" or "team will review everything".
6. Do NOT recite numbers from the PROPERTY FACTS block back to the seller (ARV, mortgage balance, last sale price). Use them to inform what you say, but speak in plain language.`;
    } else {
      // CAMP not yet complete — let the AI decide what to explore next.

      // Once condition comes up and we still have no photos, asking for a
      // couple of texted photos is a natural way to dig into condition without
      // burning a CAMP question. Photos arrive as MMS on this same thread.
      const photoNudge = !sellerSentPhotos && lead.conditionLevel != null
        ? `\nOPTIONAL — if it fits naturally, you may ask ${lead.sellerFirstName} to text over a few quick photos of the property. Keep it casual and low effort. Never send a link or mention a website, portal, page, or upload form. Photos come back as a text reply to this same number.`
        : '';

      purpose = `${propertyContext}${justExtractedSummary ? justExtractedSummary + ' ' : ''}
CAMP PROGRESS:
- Already gathered: ${knownFields.length > 0 ? knownFields.join(', ') : 'Nothing yet'}
- Still need: ${missingFields.join(', ')}

Read the seller's last message carefully. Respond naturally to what they said.
${isActiveListing ? 'This property IS already listed for sale. Do not ask if they want to sell. Ask about their experience with the listing or why they are exploring a cash offer.' : ''}
KEEP THE CONVERSATION GOING. Do NOT wrap up just because they answered one question — there are still missing topics and there's plenty more to learn. After you acknowledge what they said, take ONE of these moves: ask about a missing CAMP topic, dig deeper into something they mentioned, or use a property fact you know (listing photos, last sale year) to ask a sharper question. Vary your approach across messages.
If the conversation naturally opens up a chance to learn about one of the missing topics, take it. But do NOT force it. It's fine to just respond to what the seller said without asking a CAMP question if the moment isn't right.
If the seller seems frustrated, confused, sharing something personal, or asked you a direct question, address THAT first. Building rapport is more important than checking boxes.
You decide the right approach based on the conversation flow.${photoNudge}`.trim();
    }

    const knownData = {
      askingPrice: lead.askingPrice,
      timeline: lead.timeline,
      conditionLevel: lead.conditionLevel,
      ownershipStatus: lead.ownershipStatus,
    };

    try {
      const drafts = await this.scoringService.generateMessageDrafts(
        {
          sellerName: lead.sellerFirstName,
          propertyAddress: lead.propertyAddress,
          businessName: autoBusinessName,
          personaName: (await this.brandFor(lead)).personaName,
          conversationHistory,
          purpose,
          knownData,
          justExtracted,
          lastInboundMessage,
        },
        undefined,
        lead,
        lead.messages,
      );

      const messageBody = drafts.message;

      // Only the true closing turn shuts off auto-respond. An expectations turn
      // still leaves the door open for the seller to reply, which then triggers
      // the closing turn on the next pass.
      if (isClosingTurn) {
        await this.prisma.lead.update({
          where: { id: leadId },
          data: { autoRespond: false, status: 'QUALIFIED' },
        }).catch(() => {
          this.prisma.lead.update({ where: { id: leadId }, data: { autoRespond: false } });
        });
        this.logger.log(`🔕 Auto-respond disabled for lead ${leadId} — CAMP complete, closing message sent`);
      }

      // Answer on the number the seller wrote in from. Skip trace gives us up to
      // four, and replying on the primary when they texted from another one
      // sends the answer to a phone they are not holding.
      await this.sendMessage(leadId, messageBody, undefined, undefined, await this.replyToFor(leadId), 'ai');
      await this.incrementAutoResponseCount(leadId);

      // Stamp expectations-set timestamp once the message has actually been
      // dispatched, so a future turn knows it's safe to move to the closing.
      if (needsExpectationsTurn) {
        await this.prisma.lead
          .update({ where: { id: leadId }, data: { expectationsSetAt: new Date() } })
          .catch((err) =>
            this.logger.warn(`Failed to stamp expectationsSetAt for ${leadId}: ${err.message}`),
          );
        this.logger.log(`📣 Expectations message sent for lead ${leadId} — concerns: ${fitFlags.concerns.join('; ')}`);
      }

      // Stamp the photo request once it has actually gone out, so the next
      // inbound message moves on to the closing turn instead of asking again.
      if (needsPhotoTurn) {
        await this.prisma.lead
          .update({ where: { id: leadId }, data: { photosRequestedAt: new Date() } })
          .catch((err) =>
            this.logger.warn(`Failed to stamp photosRequestedAt for ${leadId}: ${err.message}`),
          );
        this.logger.log(`📸 Photo request sent for lead ${leadId}`);
      }

      // Refresh CAMP flags
      await this.scoringService.refreshCampFlags(leadId);

      const phase = isClosingTurn ? 'closing'
        : needsExpectationsTurn ? 'expectations'
        : needsPhotoTurn ? 'photo request'
        : `missing ${missingFields.join(', ')}`;
      this.logger.log(`Auto-response sent for lead ${leadId} (CAMP: ${phase})`);
      return messageBody;
    } catch (error) {
      this.logger.error(`Auto-response failed for lead ${leadId}: ${error.message}`);
      return null;
    }
  }

  /**
   * Send the initial outreach message for a new lead.
   * Called automatically after lead creation with a delay.
   *
   * We now build a rich context block from everything we know about the
   * property at this point (AVM, beds/baths, ARV, listing status) so the
   * opening message references the specific property intelligently rather
   * than using a generic opener. We also make it clear we're following up
   * on their form submission — not cold-contacting them.
   */
  async sendInitialOutreach(leadId: string): Promise<string | null> {
    if (!(await this.canAutoRespond(leadId))) {
      return null;
    }

    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        messages: { orderBy: { createdAt: 'asc' }, take: 5 },
      },
    });
    if (!lead) return null;

    // Don't send if any real messages exist (ignore SIMULATED sids from old broken attempts)
    const realMessages = lead.messages.filter(
      (m) => !m.twilioSid?.startsWith('SIMULATED') && !m.twilioSid?.startsWith('BLOCKED'),
    );
    if (realMessages.length > 0) {
      this.logger.log(`Lead ${leadId}: real messages already exist (${realMessages.length}), skipping initial outreach`);
      return null;
    }

    // Fixed initial message — no AI. Asks for price and timeline upfront.
    const persona = (await this.brandFor(lead)).personaName || DEFAULT_PERSONA_NAME;
    const messageBody = `Hi ${lead.sellerFirstName}, this is ${persona}. We just received your information about you looking to sell your house. How much are you asking for it? What are your timelines to sell?`;

    try {
      await this.sendMessage(leadId, messageBody, undefined, undefined, undefined, 'auto');
      await this.incrementAutoResponseCount(leadId);

      this.logger.log(`Initial outreach sent for lead ${leadId}`);

      // Send a matching first email from deals@ (via Mailgun) when we have an address
      if (lead.sellerEmail && lead.organizationId) {
        this.sendInitialEmailOutreach(lead).catch((err) => {
          this.logger.error(`Initial email outreach failed for lead ${leadId}: ${err.message}`);
        });
      }

      return messageBody;
    } catch (error) {
      this.logger.error(`Initial outreach failed for lead ${leadId}: ${error.message}`);
      return null;
    }
  }

  /**
   * Send an initial outreach email mirroring the SMS, from deals@ via Mailgun.
   * Fire-and-forget — failures here should never block the SMS flow.
   */
  private async sendInitialEmailOutreach(lead: {
    id: string;
    organizationId: string | null;
    sellerFirstName: string;
    sellerEmail: string | null;
    propertyAddress: string;
    source: string;
  }): Promise<void> {
    if (!lead.sellerEmail || !lead.organizationId) return;

    const brand = await this.brandFor(lead);
    const emailBody = `Hi ${lead.sellerFirstName},\n\nThis is ${brand.personaName || DEFAULT_PERSONA_NAME} from ${brand.companyName}. We just received your information about selling your property at ${lead.propertyAddress}.\n\nWe'd love to learn more about your situation. How much are you asking for the property? And what's your ideal timeline to sell?\n\nLooking forward to hearing from you!`;

    const unsubscribeUrl = this.mailerService.buildUnsubscribeUrl(lead.id);

    await this.mailerService.sendAsDeals({
      orgId: lead.organizationId,
      to: lead.sellerEmail,
      subject: `Quick question about your property at ${lead.propertyAddress}`,
      bodyText: emailBody,
      leadId: lead.id,
      listUnsubscribeUrl: unsubscribeUrl,
      brand,
    });

    this.logger.log(`Initial email outreach sent for lead ${lead.id} to ${lead.sellerEmail}`);
  }

  /**
   * Handle an inbound email reply routed by Mailgun. The lead is identified by
   * the reply+{leadId}@ Reply-To address; falls back to matching sellerEmail.
   * Stores an inbound Email, surfaces it in the thread, and pauses automation.
   */
  /**
   * A surplus claimant has replied through this channel, so the file is
   * Tapped. First reply only: the date is when contact was first made, and a
   * later reply does not move it.
   */
  /**
   * We told a surplus claimant something: the monthly-update clock resets.
   * Every outbound counts, whether or not there was news, because the
   * course's point is that silence is what loses trust.
   */
  /**
   * Refuse a surplus message that tells the wrong person too much. The
   * reader is the claimant (or an heir who can sign), or a relative, by the
   * row the number or address sits on; the stage says whether the agreement
   * is signed. Throws a 400 the composer shows and the drip records as
   * skipped. Fails open on a lookup error: the rule must not take the
   * messaging down with it.
   */
  private async holdIfDisclosing(leadId: string, text: string, heirId: string | null): Promise<void> {
    let ctx: DisclosureContext = { audience: 'claimant', signed: false };
    let recipient = 'the claimant';
    try {
      const d = await this.prisma.surplusDetail.findUnique({ where: { leadId }, select: { stage: true } });
      ctx.signed = isSignedStage(d?.stage);
      if (heirId) {
        const person = await this.prisma.surplusHeir.findUnique({ where: { id: heirId }, select: { name: true, role: true } });
        if (person) {
          recipient = person.name;
          // The county's own contact hears the county, the case and the
          // amount: that is what writing to the clerk is for.
          if (person.role === 'clerk') return;
          if (isRelativeRole(person.role)) ctx = { ...ctx, audience: 'relative' };
        }
      }
    } catch (err: any) {
      this.logger.warn(`Disclosure check skipped on ${leadId}: ${err.message}`);
      return;
    }
    const holds = disclosureHolds(text, ctx);
    if (holds.length) throw new DisclosureHoldException(recipient, holds);
  }

  private async pauseDripFor(leadId: string, heirId: string | null, userId: string) {
    try {
      const paused = await this.prisma.campaignEnrollment.updateMany({
        where: { leadId, heirId, status: 'ACTIVE' },
        data: { status: 'PAUSED' },
      });
      if (paused.count) {
        await this.prisma.activity.create({
          data: {
            leadId,
            userId,
            type: 'CAMPAIGN_PAUSED',
            description: `Paused ${paused.count} drip${paused.count === 1 ? '' : 's'}: a teammate texted this person by hand.`,
            metadata: { heirId },
          },
        });
      }
    } catch (err: any) {
      this.logger.warn(`Could not pause the drip on ${leadId}: ${err.message}`);
    }
  }

  private async markSurplusUpdated(leadId: string, source?: string | null) {
    if (source !== 'SURPLUS') return;
    await this.prisma.surplusDetail
      .updateMany({ where: { leadId }, data: { lastClaimantUpdateAt: new Date() } })
      .catch((err: any) => this.logger.warn(`Could not stamp the claimant update on ${leadId}: ${err.message}`));
  }

  private async markSurplusTapped(leadId: string, source?: string | null, alsoClaimsOn?: string | null) {
    if (source !== 'SURPLUS') return;
    // A text from the claimant's own number reaches them on every claim they
    // hold, not just the one it was filed on.
    const siblings = alsoClaimsOn
      ? await this.leadPhones.liveClaimIdsOnNumber(alsoClaimsOn).catch((): string[] => [])
      : [];
    await this.prisma.surplusDetail
      .updateMany({
        where: { leadId: { in: Array.from(new Set([leadId, ...siblings])) }, tappedAt: null },
        data: { tappedAt: new Date() },
      })
      .catch((err: any) => this.logger.warn(`Could not mark ${leadId} tapped: ${err.message}`));
  }

  async handleInboundEmail(data: {
    leadId?: string | null;
    from: string;
    to: string;
    subject: string;
    bodyText: string;
    bodyHtml?: string | null;
    mailgunMessageId?: string | null;
    messageIdHeader?: string | null;
    inReplyTo?: string | null;
  }): Promise<{ success: boolean; reason?: string; leadId?: string; emailId?: string }> {
    const senderEmail = this.extractEmailAddress(data.from);

    // Resolve the lead, most-reliable signal first:
    //  1. reply+{leadId} tag, if a legacy plus-address was used
    //  2. In-Reply-To → the outbound Email it replies to → that lead
    //  3. sender email → matching sellerEmail (like SMS matches by phone)
    let lead = data.leadId
      ? await this.prisma.lead.findUnique({ where: { id: data.leadId } })
      : null;

    if (!lead && data.inReplyTo) {
      const parent = await this.prisma.email.findFirst({
        where: { messageIdHeader: data.inReplyTo, leadId: { not: null } },
        select: { leadId: true },
        orderBy: { sentAt: 'desc' },
      });
      if (parent?.leadId) {
        lead = await this.prisma.lead.findUnique({ where: { id: parent.leadId } });
      }
    }

    if (!lead && senderEmail) {
      lead = await this.prisma.lead.findFirst({
        where: { sellerEmail: { equals: senderEmail, mode: 'insensitive' } },
        orderBy: { updatedAt: 'desc' },
      });
    }

    //  4. sender email → a person on a surplus case (a daughter, a neighbor),
    //     who writes from their own address, not the claimant's.
    let heirId: string | null = null;
    if (!lead && senderEmail) {
      const heir = await this.prisma.surplusHeir.findFirst({
        where: {
          OR: [
            { email1: { equals: senderEmail, mode: 'insensitive' } },
            { email2: { equals: senderEmail, mode: 'insensitive' } },
          ],
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, surplusDetail: { select: { leadId: true } } },
      });
      if (heir) {
        lead = await this.prisma.lead.findUnique({ where: { id: heir.surplusDetail.leadId } });
        heirId = heir.id;
      }
    }

    if (!lead) {
      this.logger.warn(`Inbound email: no lead for leadId=${data.leadId} sender=${senderEmail}`);
      return { success: false, reason: 'Lead not found' };
    }
    if (!lead.organizationId) {
      return { success: false, reason: 'Lead has no organization' };
    }

    // A reply in a thread can come from somebody on the case other than the
    // claimant: the daughter answering the email her mother was sent. The
    // claimant's own address wins where both hold it.
    if (!heirId && senderEmail && lead.source === 'SURPLUS' && senderEmail !== String(lead.sellerEmail || '').toLowerCase()) {
      const onCase = await this.prisma.surplusHeir.findFirst({
        where: {
          surplusDetail: { leadId: lead.id },
          OR: [
            { email1: { equals: senderEmail, mode: 'insensitive' } },
            { email2: { equals: senderEmail, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
      });
      heirId = onCase?.id || null;
    }
    // Marked on their own row, as an inbound text from their number is.
    if (heirId) {
      await this.prisma.surplusHeir
        .update({ where: { id: heirId }, data: { lastContactedAt: new Date() } })
        .catch(() => undefined);
      await this.prisma.surplusHeir
        .updateMany({ where: { id: heirId, contactStatus: 'not_contacted' }, data: { contactStatus: 'contacted' } })
        .catch(() => undefined);
    }

    // Idempotency: Mailgun can retry deliveries.
    if (data.mailgunMessageId) {
      const existing = await this.prisma.email.findUnique({
        where: { mailgunMessageId: data.mailgunMessageId },
      });
      if (existing) {
        return { success: true, leadId: lead.id, emailId: existing.id };
      }
    }

    const email = await this.prisma.email.create({
      data: {
        orgId: lead.organizationId,
        leadId: lead.id,
        direction: 'inbound',
        fromAddress: senderEmail || data.from,
        toAddress: data.to,
        subject: data.subject || '(no subject)',
        bodyHtml: data.bodyHtml ?? null,
        bodyText: data.bodyText || '',
        sentAt: new Date(),
        threadId: lead.id,
        mailgunMessageId: data.mailgunMessageId ?? null,
        messageIdHeader: data.messageIdHeader ?? null,
        inReplyTo: data.inReplyTo ?? null,
        heirId,
      },
    });

    const summaryText = (data.bodyText || data.subject || '').trim().substring(0, 500);
    await this.syncThreadSummary(lead.id, summaryText, 'INBOUND');
    // A relative's email is their contact, not the claimant's reply.
    let heirRole: string | null = null;
    if (heirId) {
      try {
        heirRole = (await this.prisma.surplusHeir.findFirst({ where: { id: heirId }, select: { role: true } }))?.role || null;
      } catch {
        heirRole = null;
      }
    }
    if (!heirId || heirRole === 'heir') await this.markSurplusTapped(lead.id, lead.source);
    if (lead.source === 'SURPLUS') await this.progress?.contacted(lead.id, { heirId, how: 'emailed back' });

    // Push notify the assigned user (or the whole org) about the inbound reply
    this.pushService.notifyNewMessage(lead, summaryText).catch((err) =>
      this.logger.error(`Inbound-email push failed for ${lead.id}: ${err.message}`),
    );

    await this.prisma.activity.create({
      data: {
        leadId: lead.id,
        type: 'EMAIL_RECEIVED',
        description: `Email received from ${senderEmail || data.from}`,
        metadata: { subject: data.subject, preview: summaryText.substring(0, 100) },
      },
    });

    await this.prisma.lead.update({
      where: { id: lead.id },
      data: {
        lastTouchedAt: new Date(),
        touchCount: { increment: 1 },
        ...(lead.status === 'ATTEMPTING_CONTACT'
          ? { status: 'QUALIFYING', stageChangedAt: new Date(), daysInStage: 0 }
          : {}),
      },
    });

    // A human reply means the seller is engaging — pause automated sequences.
    try {
      await this.dripService.handleReply(lead.id);
    } catch {
      /* drip may not exist */
    }
    try {
      await this.campaignEnrollmentService.handleReply(lead.id);
    } catch {
      /* enrollment may not exist */
    }

    this.logger.log(`📧 Inbound email stored for lead ${lead.id} from ${senderEmail}`);
    return { success: true, leadId: lead.id, emailId: email.id };
  }

  /** Pull the bare address out of a "Name <addr@x>" or plain string. */
  private extractEmailAddress(from: string): string {
    if (!from) return '';
    const m = from.match(/<([^>]+)>/);
    return (m ? m[1] : from).trim().toLowerCase();
  }

  private get optOutService(): OptOutService {
    if (!this.optOut) throw new Error('OptOutService is not available');
    return this.optOut;
  }

  /**
   * Opt out everyone who holds this number: each lead whose own number it is
   * (the claimant, the seller) and each person on a surplus case who holds
   * it. One person can sit on many leads (an heir with sixteen probate
   * properties), and a STOP silences all of them.
   */
  async optOutNumber(rawPhone: string, reason: string): Promise<{ changed: boolean; leads: number; heirs: number }> {
    const phone = formatPhoneNumber(rawPhone || '');
    if (!phone) return { changed: false, leads: 0, heirs: 0 };
    const { leadIds, heirIds } = await this.leadPhones.findOptOutTargets(phone);
    let changed = false;
    for (const heirId of heirIds) {
      try {
        const r = await this.optOutService.optOutHeir(heirId, { source: 'text', reason });
        changed = changed || r.changed;
      } catch (err: any) {
        this.logger.error(`Opt-out failed for case person ${heirId}: ${err.message}`);
      }
    }
    for (const leadId of leadIds) {
      try {
        const r = await this.optOutService.optOutLead(leadId, { source: 'text', reason });
        changed = changed || r.changed;
      } catch (err: any) {
        this.logger.error(`Opt-out failed for lead ${leadId}: ${err.message}`);
      }
    }
    this.logger.log(`Opt-out (${reason}) from ${phone}: ${leadIds.length} lead(s), ${heirIds.length} case person(s)`);
    return { changed, leads: leadIds.length, heirs: heirIds.length };
  }

  /**
   * A START text. It undoes only opt-outs that came from a text; one a person
   * set, a call logged or an email link made stays until a person clears it.
   */
  async optInNumber(rawPhone: string): Promise<void> {
    const phone = formatPhoneNumber(rawPhone || '');
    if (!phone) return;
    const { leadIds, heirIds } = await this.leadPhones.findOptOutTargets(phone);
    for (const leadId of leadIds) {
      await this.optOutService.optInLead(leadId, { viaText: true }).catch((err) =>
        this.logger.error(`Opt-in failed for lead ${leadId}: ${err.message}`),
      );
    }
    for (const heirId of heirIds) {
      await this.optOutService.optInHeir(heirId, { viaText: true }).catch((err) =>
        this.logger.error(`Opt-in failed for case person ${heirId}: ${err.message}`),
      );
    }
  }

  /**
   * Handle inbound message from Twilio webhook
   */
  async handleInboundMessage(data: {
    MessageSid: string;
    From: string;
    To: string;
    Body: string;
  }) {
    const from = formatPhoneNumber(data.From);
    const body = data.Body.trim();

    this.logger.log(`📥 Inbound message from ${from}: "${body.substring(0, 80)}"`);

    // Find the lead by any number we hold for it, not just Lead.sellerPhone.
    // An agent can text a skip-traced second or third number, and the reply
    // comes back from that number: matching on the primary alone would drop it.
    // The line they texted decides which company's lead is tried first.
    const match = await this.leadPhones.findLeadByPhone(from, data.To);

    if (!match) {
      console.warn(`No lead found for phone: ${from}`);
      return { success: false, reason: 'Lead not found' };
    }
    // A surplus heir or associate texting back is marked on their own row so
    // the panel shows who answered, not just that somebody did.
    if (match.heirId) {
      await this.prisma.surplusHeir
        .update({ where: { id: match.heirId }, data: { lastContactedAt: new Date() } })
        .catch(() => undefined);
      await this.prisma.surplusHeir
        .updateMany({ where: { id: match.heirId, contactStatus: 'not_contacted' }, data: { contactStatus: 'contacted' } })
        .catch(() => undefined);
    }

    const lead = await this.prisma.lead.findUnique({
      where: { id: match.leadId },
      include: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
        organization: true,
      },
    });

    if (!lead) {
      console.warn(`No lead found for phone: ${from}`);
      return { success: false, reason: 'Lead not found' };
    }

    if (!match.isPrimary) {
      this.logger.log(
        `📱 Lead ${lead.id} replied from a secondary number (${from}), not ${lead.sellerPhone}`,
      );
    }

    // Somebody asking us to stop: the carrier keyword, or wording such as
    // "please stop texting me". Everyone holding the number goes through the
    // one opt-out (a relative speaks only for themselves, the claimant only
    // for the claimant). The reply is still saved so the thread shows what
    // they said, but nothing answers it and it does not count as engagement.
    if (isOptOutReply(body)) {
      let { changed } = await this.optOutNumber(from, 'Reply asked us to stop');
      if (!changed) {
        // The number matched on the thread but not as anyone's own (a stored
        // format the sweep missed). Opt out the person it matched.
        const r = match.heirId
          ? await this.optOutService.optOutHeir(match.heirId, { source: 'text', reason: 'Reply asked us to stop' })
          : await this.optOutService.optOutLead(lead.id, { source: 'text', reason: 'Reply asked us to stop' });
        changed = r.changed;
      }
      const pending = this.pendingResponseTimers.get(lead.id);
      if (pending) {
        clearTimeout(pending);
        this.pendingResponseTimers.delete(lead.id);
      }

      const optOutMessage = await this.prisma.message.create({
        data: {
          leadId: lead.id,
          direction: 'INBOUND',
          status: 'RECEIVED',
          body,
          from,
          to: data.To,
          twilioSid: data.MessageSid,
          sentAt: new Date(),
          heirId: match.heirId ?? null,
        },
      });
      await this.syncThreadSummary(lead.id, body, 'INBOUND');
      await this.prisma.activity
        .create({
          data: {
            leadId: lead.id,
            type: 'MESSAGE_RECEIVED',
            description: `Message received from ${from}`,
            metadata: { body: body.substring(0, 100), optOut: true },
          },
        })
        .catch(() => undefined);
      this.pushService.notifyNewMessage(lead, body).catch((err) =>
        this.logger.error(`Inbound-message push failed for ${lead.id}: ${err.message}`),
      );

      // Twilio answers a bare carrier keyword itself and refuses our text to a
      // number that has just sent one. Wider wording is not a carrier opt-out,
      // so that one we confirm, once.
      if (changed && !isCarrierStop(body)) {
        try {
          await this.smsProvider.sendSms(
            data.From,
            data.To,
            `You have been unsubscribed from ${await this.businessName(lead, (lead as any).organization?.name)}. You will not receive further messages.`,
          );
        } catch (err) {
          this.logger.warn(`Could not send opt-out confirmation: ${err.message}`);
        }
      }

      return { success: true, optOut: true, messageId: optOutMessage.id, leadId: lead.id };
    }

    // Save message
    const message = await this.prisma.message.create({
      data: {
        leadId: lead.id,
        direction: 'INBOUND',
        status: 'RECEIVED',
        body,
        from,
        to: data.To,
        twilioSid: data.MessageSid,
        sentAt: new Date(),
        heirId: match.heirId ?? null,
      },
    });
    await this.syncThreadSummary(lead.id, body, 'INBOUND');
    // Only the person who can sign taps the file. A son texting back from
    // his own number used to mark the father as having replied, which
    // switched the father's letters off.
    if (!match.heirId || match.heirRole === 'heir') {
      await this.markSurplusTapped(lead.id, lead.source, match.heirId ? null : from);
    }
    if (lead.source === 'SURPLUS') {
      await this.progress?.contacted(lead.id, { heirId: match.heirId || null, how: 'texted back' });
    }

    // Push notify the assigned user (or the whole org) about the inbound reply
    this.pushService.notifyNewMessage(lead, body).catch((err) =>
      this.logger.error(`Inbound-message push failed for ${lead.id}: ${err.message}`),
    );

    // Log activity
    await this.prisma.activity.create({
      data: {
        leadId: lead.id,
        type: 'MESSAGE_RECEIVED',
        description: `Message received from ${from}`,
        metadata: { body: body.substring(0, 100) },
      },
    });

    // Pipeline tracking: update touch count and auto-advance stage
    await this.prisma.lead.update({
      where: { id: lead.id },
      data: {
        lastTouchedAt: new Date(),
        touchCount: { increment: 1 },
        ...(lead.status === 'ATTEMPTING_CONTACT'
          ? { status: 'QUALIFYING', stageChangedAt: new Date(), daysInStage: 0 }
          : {}),
      },
    });

    // Cancel any pending drip messages so they don't fire and duplicate our auto-response
    try {
      await this.dripService.handleReply(lead.id);
      this.logger.log(`🛑 Drip paused for lead ${lead.id} — auto-response will handle follow-up`);
    } catch (error) {
      // Drip may not exist — that's fine
    }

    // Pause any active campaign enrollments for this lead
    try {
      await this.campaignEnrollmentService.handleReply(lead.id);
    } catch (error) {
      // Campaign enrollment may not exist — that's fine
    }

    // Auto-enroll in default campaigns on FIRST inbound reply (not on lead creation).
    // This ensures campaigns are for re-engagement after initial contact, not immediate spam.
    const priorInbound = lead.messages.filter((m) => m.direction === 'INBOUND');
    if (priorInbound.length === 0) {
      // This is the first reply — enroll in default campaigns (will fire after 24h+ delay)
      try {
        await this.campaignEnrollmentService.autoEnrollInDefaults(lead.id);
        this.logger.log(`📢 First reply from lead ${lead.id} — auto-enrolled in default campaigns`);
      } catch (err) {
        this.logger.warn(`Campaign auto-enroll failed for lead ${lead.id}: ${err.message}`);
      }
    }

    // Extract signals from message using AI.
    // Pass directional objects so the extractor can distinguish seller answers
    // from agent questions. lead.messages is ordered desc (most recent first),
    // so reverse before appending the just-saved inbound.
    const priorMessages = [...lead.messages]
      .reverse()
      .map((m) => ({ direction: m.direction as 'INBOUND' | 'OUTBOUND', body: m.body }));
    const allMessages = [
      ...priorMessages,
      { direction: 'INBOUND' as const, body },
    ];

    let updateData: any = {};
    try {
      const extracted = await this.scoringService.extractFromMessages(allMessages);
      const confidence = extracted.confidence ?? 100;

      if (confidence < 50) {
        this.logger.warn(`⚠️  Low confidence extraction (${confidence}) for lead ${lead.id} — skipping field updates`);
      } else {
        // Update lead with extracted info
        // Use 365 as sentinel for "no specific timeline" so the field isn't null forever
        if (extracted.timeline_days != null) updateData.timeline = extracted.timeline_days;
        if (extracted.asking_price) updateData.askingPrice = extracted.asking_price;
        if (extracted.condition_level) updateData.conditionLevel = extracted.condition_level;
        if (extracted.distress_signals) updateData.distressSignals = extracted.distress_signals;
        if (extracted.ownership_status) updateData.ownershipStatus = extracted.ownership_status;
        if (extracted.seller_motivation) updateData.sellerMotivation = extracted.seller_motivation;

        // Pass raw price text through so the AI response can acknowledge it naturally
        // even when the parsed number is uncertain (e.g. "70 to 80" → "around $70k–$80k")
        if (extracted.asking_price_raw) updateData._askingPriceRaw = extracted.asking_price_raw;
        if (extracted.asking_price_high) updateData._askingPriceHigh = extracted.asking_price_high;

        // Filter out virtual _underscore fields before writing to Prisma (they're not schema columns)
        const prismaUpdateData = Object.fromEntries(
          Object.entries(updateData).filter(([k]) => !k.startsWith('_')),
        );

        if (Object.keys(prismaUpdateData).length > 0) {
          await this.prisma.lead.update({
            where: { id: lead.id },
            data: prismaUpdateData,
          });

          this.logger.log(`💾 Updated lead ${lead.id} with extracted data (confidence: ${confidence}): ${JSON.stringify(prismaUpdateData)}`);

          // Refresh CAMP flags and rescore
          await this.scoringService.refreshCampFlags(lead.id);
          await this.rescoreLead(lead.id);
        }
      }
    } catch (error) {
      console.error('Failed to extract from messages:', error);
    }

    // Schedule auto-response with a delay (don't reply instantly — simulate human)
    this.scheduleAutoResponse(lead.id, updateData);

    return { success: true, messageId: message.id, leadId: lead.id };
  }

  /**
   * Schedule an auto-response with a human-like delay.
   * Debounced: if another inbound message arrives before the timer fires,
   * the old timer is cancelled and a new one starts. This prevents sending
   * duplicate/stale replies when a seller sends multiple texts in quick succession.
   *
   * Quiet-hours aware: if it is currently between 9 PM and 8 AM ET we send a
   * brief acknowledgment immediately ("got your message, we'll follow up in the
   * morning") and defer the full AI response until 8 AM ET.
   */
  private async scheduleAutoResponse(leadId: string, updateData: Record<string, any>) {
    let delay = AUTO_RESPONSE_DELAY_MS;
    let isDemoMode = false;
    try {
      const settings = await this.prisma.dripSettings.findUnique({ where: { id: 'default' } });
      if (settings?.demoMode) {
        delay = DEMO_AUTO_RESPONSE_DELAY_MS;
        isDemoMode = true;
      }
    } catch {
      // Use default delay
    }

    // Cancel any existing pending timer for this lead
    const existing = this.pendingResponseTimers.get(leadId);
    if (existing) {
      clearTimeout(existing);
      this.logger.log(`⏱️  Cancelled previous pending auto-response for lead ${leadId} (new message arrived)`);
    }

    // ── Send hours ─────────────────────────────────────────────────────────────
    // Checked at the time the reply would go, in every zone the person may be
    // in. Demo mode skips it so demos are not blocked.
    const zones = !isDemoMode && this.sendHours
      ? await this.sendHours.zonesFor({ leadId, phone: await this.replyToFor(leadId) }).catch(() => null)
      : null;
    const due = new Date(Date.now() + delay);
    if (zones && !isAllowed(due, zones)) {
      const sendAt = sendTimeFor(due, zones, SEND_HOURS, leadId);
      const msUntil = Math.max(delay, sendAt.getTime() - Date.now());
      this.logger.log(
        `🌙 Outside send hours for lead ${leadId} (${zones.join(', ')}): auto-response at ${sendAt.toISOString()} (~${Math.round(msUntil / 60000)} min)`,
      );

      // Send an immediate acknowledgment so the seller knows we received their
      // message. Only when the morning reply it promises will actually go out:
      // a lead with auto-respond off (every surplus, foreclosure, probate and
      // tax sale lead) got a bot text at night and then silence.
      try {
        const lead = await this.prisma.lead.findUnique({
          where: { id: leadId },
          include: { organization: true },
        });
        if (lead && !(await this.canAutoRespond(leadId))) {
          this.logger.log(`🌙 No after-hours ack for lead ${leadId}: auto-respond is not allowed`);
        } else if (lead) {
          const businessName = await this.businessName(lead, (lead as any).organization?.name);
          const ack = buildAfterHoursAck(lead.sellerFirstName, businessName);
          await this.sendMessage(leadId, ack, undefined, undefined, await this.replyToFor(leadId), 'ai');
          this.logger.log(`🌙 After-hours ack sent for lead ${leadId}`);
        }
      } catch (err) {
        this.logger.warn(`Could not send after-hours ack for lead ${leadId}: ${err.message}`);
      }

      const timer = setTimeout(async () => {
        this.pendingResponseTimers.delete(leadId);
        try {
          const responseBody = await this.sendAutoResponse(leadId, updateData);
          if (responseBody) {
            this.logger.log(`💬 Morning auto-response sent for lead ${leadId}: "${responseBody.substring(0, 80)}"`);
          }
        } catch (error) {
          this.logger.error(`Morning auto-response failed for lead ${leadId}: ${error.message}`);
        }
      }, msUntil);

      this.pendingResponseTimers.set(leadId, timer);
      return;
    }
    // ──────────────────────────────────────────────────────────────────────────

    this.logger.log(`⏱️  Auto-response for lead ${leadId} scheduled in ${delay}ms`);

    const timer = setTimeout(async () => {
      this.pendingResponseTimers.delete(leadId);
      try {
        const responseBody = await this.sendAutoResponse(leadId, updateData);
        if (responseBody) {
          this.logger.log(`💬 Auto-response sent for lead ${leadId}: "${responseBody.substring(0, 80)}"`);
        }
      } catch (error) {
        this.logger.error(`Auto-response failed for lead ${leadId}: ${error.message}`);
      }
    }, delay);

    this.pendingResponseTimers.set(leadId, timer);
  }

  /**
   * Rescore a lead (called after message updates or manual trigger)
   */
  async rescoreLead(leadId: string, userId?: string) {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
    });

    if (!lead) {
      throw new Error('Lead not found');
    }

    const oldScore = lead.totalScore;
    const oldBand = lead.scoreBand;

    // Calculate new score
    const scoringResult = await this.scoringService.scoreLead({
      timeline: lead.timeline,
      askingPrice: lead.askingPrice,
      arv: lead.arv,
      conditionLevel: lead.conditionLevel,
      distressSignals: lead.distressSignals as string[] | undefined,
      ownershipStatus: lead.ownershipStatus,
    });

    // Update lead
    await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        challengeScore: scoringResult.challengeScore,
        authorityScore: scoringResult.authorityScore,
        moneyScore: scoringResult.moneyScore,
        priorityScore: scoringResult.priorityScore,
        totalScore: scoringResult.totalScore,
        scoreBand: scoringResult.scoreBand,
        abcdFit: scoringResult.abcdFit,
        scoringRationale: scoringResult.rationale,
        lastScoredAt: new Date(),
      },
    });

    // Log activity if score changed
    if (oldScore !== scoringResult.totalScore) {
      await this.prisma.activity.create({
        data: {
          leadId,
          userId,
          type: 'SCORE_UPDATED',
          description: `Score updated: ${oldScore} → ${scoringResult.totalScore} (${scoringResult.scoreBand})`,
          metadata: {
            oldScore,
            newScore: scoringResult.totalScore,
            oldBand,
            newBand: scoringResult.scoreBand,
          },
        },
      });
    }

    return scoringResult;
  }

  /**
   * Simulate an inbound reply (demo mode).
   * Creates a fake inbound message, extracts CAMP data with simple
   * keyword matching (no AI needed), updates the lead, and auto-responds.
   */
  async simulateReply(leadId: string, body: string) {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
    });
    if (!lead) throw new Error('Lead not found');

    // Save the simulated inbound message
    const message = await this.prisma.message.create({
      data: {
        leadId,
        direction: 'INBOUND',
        status: 'RECEIVED',
        body,
        from: lead.sellerPhone,
        to: this.twilioNumber || '+15550000000',
        twilioSid: `SIMULATED_${Date.now()}`,
        sentAt: new Date(),
      },
    });
    await this.syncThreadSummary(leadId, body, 'INBOUND');

    await this.prisma.activity.create({
      data: {
        leadId,
        type: 'MESSAGE_RECEIVED',
        description: `Simulated reply from seller`,
        metadata: { body: body.substring(0, 100) },
      },
    });

    // Extract CAMP data using Claude AI — same path as real inbound messages
    const updateData: any = {};
    try {
      const allMessages = await this.prisma.message.findMany({
        where: { leadId },
        orderBy: { createdAt: 'asc' },
        select: { direction: true, body: true },
      });
      const directionalMessages = [
        ...allMessages.map((m) => ({
          direction: m.direction as 'INBOUND' | 'OUTBOUND',
          body: m.body,
        })),
        { direction: 'INBOUND' as const, body },
      ];
      const extracted = await this.scoringService.extractFromMessages(directionalMessages);
      const confidence = extracted.confidence ?? 100;

      if (confidence >= 50) {
        if (extracted.timeline_days != null) updateData.timeline = extracted.timeline_days;
        if (extracted.asking_price) updateData.askingPrice = extracted.asking_price;
        if (extracted.condition_level) updateData.conditionLevel = extracted.condition_level;
        if (extracted.ownership_status) updateData.ownershipStatus = extracted.ownership_status;
        if (extracted.seller_motivation) updateData.sellerMotivation = extracted.seller_motivation;
        if (extracted.distress_signals?.length) updateData.distressSignals = extracted.distress_signals;
        if (extracted.asking_price_high) updateData._askingPriceHigh = extracted.asking_price_high;
        if (extracted.asking_price_raw) updateData._askingPriceRaw = extracted.asking_price_raw;
      }
    } catch (err) {
      this.logger.error(`simulateReply extraction failed: ${err.message}`);
    }

    if (Object.keys(updateData).filter(k => !k.startsWith('_')).length > 0) {
      await this.prisma.lead.update({
        where: { id: leadId },
        data: Object.fromEntries(Object.entries(updateData).filter(([k]) => !k.startsWith('_'))),
      });
      this.logger.log(`💾 simulateReply: updated lead ${leadId}: ${JSON.stringify(updateData)}`);

      await this.scoringService.refreshCampFlags(leadId);
      await this.rescoreLead(leadId);
    }

    // Cancel any pending drip jobs so they don't fire and duplicate the auto-response
    try {
      await this.dripService.handleReply(leadId);
    } catch {
      // Drip may not exist — that's fine
    }

    // Schedule auto-response with a short delay (even in demo, simulate human)
    this.scheduleAutoResponse(leadId, updateData);

    return { success: true, messageId: message.id, extracted: updateData, autoResponse: '(scheduled)' };
  }

  /**
   * Get messages for a lead
   */
  async getMessages(leadId: string) {
    return this.prisma.message.findMany({
      where: { leadId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** All email correspondence for a lead, oldest first, for the merged thread. */
  async getEmails(leadId: string) {
    return this.prisma.email.findMany({
      where: { leadId },
      orderBy: { sentAt: 'asc' },
    });
  }

  /**
   * The address an email from this user to this lead would send from, and the
   * brand it would send as. Nothing is sent.
   *
   * The composer cannot work this out on its own: the brand comes off the
   * lead and the addresses come from server config. Returns null rather than
   * throwing, because a missing "sending as" line is a smaller problem than a
   * composer that will not open.
   */
  async getEmailSendIdentity(
    leadId: string,
    userId?: string,
  ): Promise<{ fromAddress: string; brandName: string; signOff: string[] | null } | null> {
    if (!userId) return null;
    const [lead, user] = await Promise.all([
      this.prisma.lead.findUnique({ where: { id: leadId }, select: { source: true, organizationId: true } }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, firstName: true, lastName: true },
      }),
    ]).catch(() => [null, null] as const);
    if (!lead || !user?.email) return null;

    const brand = await this.brandFor(lead);
    const { fromAddress, brandName } = this.mailerService.userSendIdentity(brand, user.email);
    // What gets appended to this person's emails and texts here, so the
    // composer can say so and nobody types a second signature.
    const signOff = signOffLines(brand, [user.firstName, user.lastName].filter(Boolean).join(' '));
    return { fromAddress, brandName, signOff };
  }

  /**
   * Send an email within a lead conversation, from the logged-in user's own
   * address. Handles replies (to the seller) and forwards (to an arbitrary
   * recipient via `to`). Accepts rich HTML from the composer; a plain-text
   * part is derived for the multipart alternative. Replies route back into the
   * thread via the clean Reply-To on the crm subdomain.
   */
  async sendEmailReply(
    leadId: string,
    userId: string,
    params: {
      subject?: string;
      body?: string;
      bodyHtml?: string;
      to?: string;
      inReplyToEmailId?: string;
    },
  ) {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        id: true,
        organizationId: true,
        propertyAddress: true,
        source: true,
        doNotContact: true,
        ...LEAD_EMAILS_SELECT,
      },
    });
    if (!lead) throw new NotFoundException('Lead not found');
    if (!lead.organizationId) throw new BadRequestException('Lead has no organization');

    // Reply → seller; forward → the provided recipient.
    const recipient = params.to?.trim() || lead.sellerEmail;
    if (!recipient) throw new BadRequestException('No recipient email address');

    // The address says who is reading: a person on a surplus case has their own.
    const onCase =
      lead.source === 'SURPLUS'
        ? await this.prisma.surplusHeir
            .findFirst({
              where: {
                surplusDetail: { leadId: lead.id },
                OR: [
                  { email1: { equals: recipient, mode: 'insensitive' } },
                  { email2: { equals: recipient, mode: 'insensitive' } },
                ],
              },
              select: { id: true, name: true, doNotCall: true },
            })
            .catch(() => null)
        : null;
    // Whoever this reaches must not have opted out. A forward to somebody
    // who is neither (a title company, an attorney) is not outreach.
    if (onCase?.doNotCall) {
      throw new BadRequestException(`${onCase.name} is marked do not contact and cannot be emailed`);
    }
    const claimantAddress = knownEmails(lead).some((e) => e.toLowerCase() === recipient.toLowerCase());
    if (!onCase && claimantAddress && lead.doNotContact) {
      throw new BadRequestException('This lead is marked Do Not Contact and cannot be emailed');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true, email: true },
    });
    if (!user?.email) throw new BadRequestException('Sending user has no email address');

    const subject =
      params.subject?.trim() ||
      `Re: your property at ${lead.propertyAddress ?? 'your property'}`;

    // Clean the editor's HTML for email, then derive a plain-text alternative
    // from it when only HTML is supplied.
    const rawHtml = params.bodyHtml?.trim() || undefined;
    const bodyHtml = rawHtml ? normalizeEditorHtml(rawHtml) : undefined;
    const bodyText =
      params.body?.trim() || (bodyHtml ? htmlToText(bodyHtml) : '');
    if (!bodyText && !bodyHtml) throw new BadRequestException('Empty message');
    if (lead.source === 'SURPLUS') {
      await this.holdIfDisclosing(lead.id, `${subject}\n${bodyText}`, onCase?.id || null);
    }

    let res: { mailgunId: string | null };
    try {
      res = await this.mailerService.sendAsUser({
        orgId: lead.organizationId,
        user,
        to: recipient,
        subject,
        bodyText,
        bodyHtml,
        leadId: lead.id,
        inReplyToEmailId: params.inReplyToEmailId,
        sentByUserId: userId,
        brand: await this.brandFor(lead),
      });
    } catch (err: any) {
      // Surface the real Mailgun reason (e.g. auth/region/domain) to the UI
      // instead of a generic 500 "Internal server error".
      const detail = err?.details || err?.message || 'Unknown error';
      const status = err?.status ? ` (status ${err.status})` : '';
      this.logger.error(`Email reply send failed for lead ${lead.id}: ${detail}${status}`);
      throw new BadRequestException(`Email send failed: ${detail}${status}`);
    }

    await this.syncThreadSummary(lead.id, bodyText || subject, 'OUTBOUND');
    await this.markSurplusUpdated(lead.id, lead.source);
    if (lead.source === 'SURPLUS') await this.progress?.owned(lead.id, userId, 'first email');
    await this.leadsService.recordTouch(lead.id, 'EMAIL_SENT', {
      description: `Email sent to ${recipient} from ${user.email}`,
      metadata: { subject, mailgunId: res.mailgunId, sentByUserId: userId },
    });

    return { success: true, mailgunId: res.mailgunId };
  }

  /**
   * Keep the lead's denormalized inbox summary in sync after a message is
   * persisted. Inbound messages mark the thread unread; outbound clears it.
   */
  async syncThreadSummary(leadId: string, body: string, direction: string) {
    try {
      await this.prisma.lead.update({
        where: { id: leadId },
        data: {
          lastMessageAt: new Date(),
          lastMessagePreview: body.slice(0, 160),
          lastMessageDirection: direction,
          threadUnread: direction === 'INBOUND',
        },
      });
    } catch (err: any) {
      this.logger.warn(`Failed to sync thread summary for ${leadId}: ${err.message}`);
    }
  }
}
