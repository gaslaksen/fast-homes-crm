import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OptOutService } from '../opt-out/opt-out.service';

/**
 * Mailgun's event webhook (Road to January 4A): what happened to an email
 * after it left. Owner's decisions (2026-12-09):
 *   - delivered and opened are recorded (opens on drip emails only, and a
 *     rough signal: Apple Mail opens everything);
 *   - a permanent failure pauses the drip that sent it, so nobody keeps
 *     emailing an address that does not exist;
 *   - a spam complaint opts the person out, the same as the unsubscribe link.
 * Temporary failures are Mailgun still trying, so they change nothing.
 */

export type EmailEventKind = 'delivered' | 'opened' | 'failed' | 'complained';

export interface EmailEvent {
  kind: EmailEventKind;
  /** Mailgun's Message-Id, angle brackets stripped. */
  messageId: string;
  at: Date;
  /** For a failure: true when Mailgun has given up. */
  permanent: boolean;
  reason: string | null;
}

/** The useful part of a Mailgun event payload, or null for one we ignore. */
export function readEmailEvent(body: any): EmailEvent | null {
  const e = body?.['event-data'];
  if (!e || typeof e !== 'object') return null;
  const raw = String(e.event || '').toLowerCase();
  const kind: EmailEventKind | null =
    raw === 'delivered' ? 'delivered' : raw === 'opened' ? 'opened' : raw === 'failed' ? 'failed' : raw === 'complained' ? 'complained' : null;
  if (!kind) return null;
  const messageId = String(e.message?.headers?.['message-id'] || '').replace(/^</, '').replace(/>$/, '').trim();
  if (!messageId) return null;
  const at = typeof e.timestamp === 'number' ? new Date(e.timestamp * 1000) : new Date();
  const ds = e['delivery-status'] || {};
  const reason =
    [ds.description, ds.message, e.reason].map((x: unknown) => String(x || '').trim()).find((x: string) => x) || null;
  return {
    kind,
    messageId,
    at: isNaN(at.getTime()) ? new Date() : at,
    permanent: kind === 'failed' && String(e.severity || '').toLowerCase() === 'permanent',
    reason: reason ? reason.slice(0, 300) : null,
  };
}

@Injectable()
export class EmailEventsService {
  private readonly logger = new Logger(EmailEventsService.name);

  constructor(
    private prisma: PrismaService,
    private optOut: OptOutService,
  ) {}

  /** Apply one event. Never throws: Mailgun retries a failed webhook, and a bad row must not loop. */
  async apply(event: EmailEvent): Promise<{ applied: boolean; note?: string }> {
    try {
      const email = await this.prisma.email.findUnique({
        where: { mailgunMessageId: event.messageId },
        select: { id: true, leadId: true, heirId: true, toAddress: true, openedAt: true, deliveredAt: true },
      });
      if (!email) return { applied: false, note: 'no email with that message id' };

      if (event.kind === 'delivered') {
        if (!email.deliveredAt) await this.prisma.email.update({ where: { id: email.id }, data: { deliveredAt: event.at } });
        return { applied: true };
      }
      if (event.kind === 'opened') {
        // The first open is the one that counts.
        if (!email.openedAt) await this.prisma.email.update({ where: { id: email.id }, data: { openedAt: event.at } });
        return { applied: true };
      }
      if (event.kind === 'failed') {
        if (!event.permanent) return { applied: false, note: 'temporary failure, Mailgun is still trying' };
        await this.prisma.email.update({ where: { id: email.id }, data: { failedAt: event.at, failReason: event.reason } });
        const paused = await this.pauseDripFor(event.messageId, email.toAddress, event.reason);
        return { applied: true, note: paused ? `paused ${paused} enrollment(s)` : undefined };
      }
      // complained
      await this.prisma.email.update({ where: { id: email.id }, data: { complainedAt: event.at } });
      if (email.heirId) {
        await this.optOut.optOutHeir(email.heirId, { source: 'email', reason: 'Marked a Dealcore email as spam' });
      } else if (email.leadId) {
        await this.optOut.optOutLead(email.leadId, { source: 'email', reason: 'Marked a Dealcore email as spam' });
      }
      return { applied: true };
    } catch (err: any) {
      this.logger.warn(`Mailgun ${event.kind} for ${event.messageId} not applied: ${err?.message || err}`);
      return { applied: false, note: 'error' };
    }
  }

  /**
   * The drip that sent a bounced email stops at once, with the reason, so
   * the next step does not go to the same dead address. Fix the address and
   * resume it from the person's card.
   */
  private async pauseDripFor(messageId: string, address: string, reason: string | null): Promise<number> {
    const log = await this.prisma.campaignMessageLog.findFirst({
      where: { externalId: messageId, channel: 'EMAIL' },
      select: { enrollmentId: true },
    });
    if (!log) return 0;
    const res = await this.prisma.campaignEnrollment.updateMany({
      where: { id: log.enrollmentId, status: 'ACTIVE' },
      data: {
        status: 'PAUSED',
        nextSendAt: null,
        waitReason: `Email bounced at ${address}${reason ? `: ${reason}` : ''}. Fix the address, then resume.`.slice(0, 500),
      },
    });
    if (res.count) this.logger.warn(`Drip paused: email to ${address} bounced (${reason || 'no reason given'})`);
    return res.count;
  }
}
