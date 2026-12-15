import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Twilio from 'twilio';
import { PrismaService } from '../prisma/prisma.service';
import { toE164 } from '../phone-numbers/phone-numbers.service';
import { LineCheck, afterDelivery, needsLookup, textRefusal } from './text-reach.util';

/** A Lookup slower than this is given up on, and the text is allowed. */
const LOOKUP_TIMEOUT_MS = 8000;

/**
 * Whether an automated text can reach a number, and what we learn when one
 * does not. One row per number in `phone_line_checks`, shared by every lead
 * and case person that holds it.
 *
 * Two sources:
 *   - Twilio Lookup (Line Type Intelligence), asked once before the first
 *     automated text to a number and again after 180 days. Roughly a cent a
 *     number. SMS_LINE_LOOKUP="false" turns it off.
 *   - The delivery status webhook: a hard failure (30005, 30006) blocks the
 *     number, two soft ones in a row (30003, 30007) block it, a delivered
 *     text clears it.
 *
 * Only automated texts are refused. Calls never read this, and a person
 * texting by hand is never stopped (a delivered hand text clears the block).
 * Every failure here fails open: a Lookup that errors lets the text go.
 */
@Injectable()
export class TextReachService {
  private readonly logger = new Logger(TextReachService.name);
  private client: Twilio.Twilio | null = null;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  private lookupEnabled(): boolean {
    if ((this.config.get<string>('SMS_LINE_LOOKUP') || '').toLowerCase() === 'false') return false;
    // Local testing texts nobody real, so it buys no lookups either.
    if ((this.config.get<string>('SMS_TEST_MODE') || '').toLowerCase() === 'true') return false;
    return !!(this.config.get<string>('TWILIO_ACCOUNT_SID') && this.config.get<string>('TWILIO_AUTH_TOKEN'));
  }

  private twilio(): Twilio.Twilio {
    if (!this.client) {
      this.client = Twilio(
        this.config.get<string>('TWILIO_ACCOUNT_SID')!,
        this.config.get<string>('TWILIO_AUTH_TOKEN')!,
      );
    }
    return this.client;
  }

  /** The stored row for a number, or null. Never throws. */
  async checkFor(number: string): Promise<LineCheck | null> {
    const e164 = toE164(number);
    if (!e164) return null;
    try {
      return await this.prisma.phoneLineCheck.findUnique({ where: { number: e164 } });
    } catch (err: any) {
      this.logger.warn(`Line check read failed for ${e164}: ${err.message}`);
      return null;
    }
  }

  /**
   * Why an automated text must not go to this number, or null when it may.
   * Looks the line type up first when it is not known yet.
   */
  async refusalFor(number: string): Promise<string | null> {
    const e164 = toE164(number);
    if (!e164) return null;
    let check = await this.checkFor(e164);
    const stored = textRefusal(check);
    if (stored) return stored;
    if (this.lookupEnabled() && needsLookup(check)) {
      check = (await this.lookup(e164)) ?? check;
    }
    return textRefusal(check);
  }

  /**
   * Ask Twilio Lookup for the line type and save it. Null on any failure, so
   * the caller falls back to what it already had.
   */
  async lookup(e164: string): Promise<LineCheck | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res: any = await Promise.race([
        this.twilio().lookups.v2.phoneNumbers(e164).fetch({ fields: 'line_type_intelligence' }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Lookup timed out')), LOOKUP_TIMEOUT_MS);
        }),
      ]);
      const lti = res?.lineTypeIntelligence || {};
      // Lookup answers an unknown number with an error code and no type.
      const lineType: string | null = lti.type || null;
      const carrierName: string | null = lti.carrier_name || null;
      const now = new Date();
      this.logger.log(`Lookup ${e164}: ${lineType || `no type (${lti.error_code ?? 'none'})`}${carrierName ? `, ${carrierName}` : ''}`);
      return await this.prisma.phoneLineCheck.upsert({
        where: { number: e164 },
        create: { number: e164, lineType, carrierName, lookedUpAt: now },
        update: { lineType, carrierName, lookedUpAt: now },
      });
    } catch (err: any) {
      this.logger.warn(`Lookup failed for ${e164}, text allowed: ${err.message}`);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * What Twilio said happened to a text to this number. Called by the status
   * webhook and by a send the API refused outright. Never throws.
   */
  async recordDelivery(number: string, status: string, errorCode: number | null): Promise<void> {
    const e164 = toE164(number);
    if (!e164) return;
    try {
      const check = await this.prisma.phoneLineCheck.findUnique({ where: { number: e164 } });
      const change = afterDelivery(check, status, errorCode);
      if (!change) return;
      await this.prisma.phoneLineCheck.upsert({
        where: { number: e164 },
        create: { number: e164, ...change },
        update: change,
      });
      if (change.textBlockedAt) {
        this.logger.warn(`Automated texts to ${e164} stopped: Twilio ${change.textBlockedCode}`);
      } else if (change.textBlockedCode === null) {
        this.logger.log(`Text delivered to ${e164}; it can take automated texts again`);
      }
    } catch (err: any) {
      this.logger.warn(`Recording delivery for ${e164} failed: ${err.message}`);
    }
  }
}
