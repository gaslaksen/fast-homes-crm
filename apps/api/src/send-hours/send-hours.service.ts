import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { heirTextNumber } from '../campaigns/campaign-recipient';
import { SEND_HOURS, SendWindow, isAllowed, recipientZones, sendTimeFor } from './send-hours.util';

export interface Recipient {
  leadId: string;
  /** A person on a surplus case; null or omitted means the lead's own person. */
  heirId?: string | null;
  /** The number being texted, when it is known; otherwise the person's own. */
  phone?: string | null;
}

/**
 * Works out which time zones a recipient may be in, from what is on file,
 * and so when an automated send to them may go. See send-hours.util.ts for
 * the rule. Prisma only, so any module can use it.
 */
@Injectable()
export class SendHoursService {
  constructor(private prisma: PrismaService) {}

  async zonesFor(r: Recipient): Promise<string[]> {
    if (r.heirId) {
      const heir = await this.prisma.surplusHeir
        .findUnique({
          where: { id: r.heirId },
          select: {
            state: true,
            zip: true,
            phone1: true, phone2: true, phone3: true, phone4: true,
            phone1Dnc: true, phone2Dnc: true, phone3Dnc: true, phone4Dnc: true,
          },
        })
        .catch(() => null);
      if (heir) {
        return recipientZones({ state: heir.state, zip: heir.zip, phone: r.phone || heirTextNumber(heir as any) });
      }
    }
    const lead = await this.prisma.lead
      .findUnique({
        where: { id: r.leadId },
        select: {
          sellerPhone: true,
          propertyState: true,
          propertyZip: true,
          surplusDetail: { select: { ownerMailingState: true, ownerMailingZip: true } },
          foreclosureDetail: { select: { mailState: true, mailZip: true } },
        },
      })
      .catch(() => null);
    if (!lead) return recipientZones({ phone: r.phone });
    // Where the person lives, not where the property is: a surplus claimant's
    // address comes off the mailed notice and is usually out of the area.
    // A seller's or an heir's property is the fallback.
    const mailing = lead.surplusDetail?.ownerMailingState
      ? { state: lead.surplusDetail.ownerMailingState, zip: lead.surplusDetail.ownerMailingZip }
      : lead.foreclosureDetail?.mailState
        ? { state: lead.foreclosureDetail.mailState, zip: lead.foreclosureDetail.mailZip }
        : { state: lead.propertyState, zip: lead.propertyZip };
    return recipientZones({ ...mailing, phone: r.phone || lead.sellerPhone });
  }

  /** Whether an automated send to this person may go now. */
  async allowedNow(r: Recipient, window: SendWindow = SEND_HOURS, now = new Date()): Promise<boolean> {
    return isAllowed(now, await this.zonesFor(r), window);
  }

  /**
   * When a send planned for `at` may go. `spreadId` spreads sends held
   * overnight across the first hour.
   */
  async sendTime(r: Recipient, at: Date, window: SendWindow = SEND_HOURS, spreadId?: string): Promise<Date> {
    return sendTimeFor(at, await this.zonesFor(r), window, spreadId);
  }
}
