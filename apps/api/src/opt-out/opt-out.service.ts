import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  ENDED_ENROLLMENT_STATUSES,
  OptOutSource,
  describeOptIn,
  describeOptOut,
  mergeOptOutSource,
  startUndoes,
} from './opt-out.util';

export interface OptOutOpts {
  source: OptOutSource;
  /** Why, for the logs and the legacy drip's pausedReason. */
  reason?: string;
  /** The person who did it, when a person did. */
  userId?: string | null;
}

export interface OptInOpts {
  /** True for a START text, which undoes only a 'text' opt-out. */
  viaText?: boolean;
  userId?: string | null;
}

export interface OptOutResult {
  /** Something was written: the person was not fully opted out before. */
  changed: boolean;
  /** Live drip enrollments ended. */
  enrollmentsEnded: number;
}

const DETAILS = ['surplusDetail', 'probateDetail', 'taxSaleDetail', 'foreclosureDetail'] as const;

/**
 * The one opt-out. Every way somebody says "stop" (a STOP text, a reply that
 * asks us to stop, the email unsubscribe link, the Do not call call outcome,
 * a person ticking a box) comes through here, so each of them does all of it:
 *
 * The claimant (the lead's own person):
 *   - Lead.doNotContact on, AI replies off, the timeline says how
 *   - the do not call on whichever file the lead has (surplus, probate, tax
 *     sale, foreclosure), which is what letters and call queues read
 *   - lead status DNC when they asked themselves (text or email), as the STOP
 *     handler always did; a person's box leaves the status they chose
 *   - every live drip enrollment of theirs ends as OPTED_OUT, and the old
 *     drip sequence is cancelled
 *
 * A person on a surplus case (a son, a neighbor): their own do not call and
 * their own drips. The claimant and everyone else on the case stay reachable,
 * and a claimant's opt-out likewise leaves the relatives' drips alone
 * (Geoff's call, 2026-12-02: "claimant only").
 *
 * Prisma only, so any module can use it without an import cycle.
 */
@Injectable()
export class OptOutService {
  private readonly logger = new Logger(OptOutService.name);

  constructor(
    private prisma: PrismaService,
    /** The account's audit log. Optional only so specs can build the service bare. */
    @Optional() private audit?: AuditService,
  ) {}

  async optOutLead(leadId: string, opts: OptOutOpts): Promise<OptOutResult> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        id: true,
        doNotContact: true,
        optOutSource: true,
        surplusDetail: { select: { id: true, doNotCall: true } },
        probateDetail: { select: { id: true, doNotCall: true } },
        taxSaleDetail: { select: { id: true, doNotCall: true } },
        foreclosureDetail: { select: { id: true, doNotCall: true } },
      },
    });
    if (!lead) return { changed: false, enrollmentsEnded: 0 };

    const unflagged = DETAILS.filter((k) => (lead as any)[k] && !(lead as any)[k].doNotCall);
    const source = mergeOptOutSource(lead.optOutSource, opts.source);
    const changed = !lead.doNotContact || unflagged.length > 0;

    const data: any = { doNotContact: true, autoRespond: false, optOutSource: source };
    if (!lead.doNotContact) data.unsubscribedAt = new Date();
    if (opts.source === 'text' || opts.source === 'email') data.status = 'DNC';
    for (const k of unflagged) data[k] = { update: { doNotCall: true } };
    await this.prisma.lead.update({ where: { id: leadId }, data });

    const ended = await this.prisma.campaignEnrollment.updateMany({
      where: { leadId, heirId: null, status: { notIn: [...ENDED_ENROLLMENT_STATUSES] } },
      data: { status: 'OPTED_OUT', nextSendAt: null },
    });
    // The legacy drip re-reads doNotContact before each send and cancels
    // itself, so marking the sequence is enough; no queue access needed here.
    await this.prisma.dripSequence.updateMany({
      where: { leadId, status: 'ACTIVE' },
      data: { status: 'CANCELLED', pausedReason: opts.reason || 'Lead opted out' },
    });

    if (changed) {
      await this.log(leadId, 'OPTED_OUT', describeOptOut(opts.source, null, await this.nameOf(opts.userId)), opts, {
        source: opts.source,
        enrollmentsEnded: ended.count,
      });
    }
    this.logger.log(
      `Opted out lead ${leadId} (${opts.source}${opts.reason ? `: ${opts.reason}` : ''})` +
        `${changed ? '' : ', already opted out'}, ${ended.count} enrollment(s) ended`,
    );
    return { changed, enrollmentsEnded: ended.count };
  }

  async optOutHeir(heirId: string, opts: OptOutOpts): Promise<OptOutResult & { leadId: string | null }> {
    const heir = await this.prisma.surplusHeir.findUnique({
      where: { id: heirId },
      select: { id: true, name: true, doNotCall: true, optOutSource: true, surplusDetail: { select: { leadId: true } } },
    });
    if (!heir) return { changed: false, enrollmentsEnded: 0, leadId: null };
    const leadId = heir.surplusDetail?.leadId ?? null;
    const changed = !heir.doNotCall;

    await this.prisma.surplusHeir.update({
      where: { id: heirId },
      data: {
        doNotCall: true,
        optOutSource: mergeOptOutSource(heir.optOutSource, opts.source),
        ...(changed ? { optedOutAt: new Date() } : {}),
      },
    });
    const ended = await this.prisma.campaignEnrollment.updateMany({
      where: { heirId, status: { notIn: [...ENDED_ENROLLMENT_STATUSES] } },
      data: { status: 'OPTED_OUT', nextSendAt: null },
    });

    if (changed && leadId) {
      await this.log(leadId, 'OPTED_OUT', describeOptOut(opts.source, heir.name, await this.nameOf(opts.userId)), opts, {
        source: opts.source,
        heirId,
        enrollmentsEnded: ended.count,
      });
    }
    this.logger.log(
      `Opted out case person ${heirId} on lead ${leadId} (${opts.source})${changed ? '' : ', already opted out'}, ` +
        `${ended.count} enrollment(s) ended`,
    );
    return { changed, enrollmentsEnded: ended.count, leadId };
  }

  /**
   * Clear the claimant's opt-out. A START text clears only an opt-out that
   * came from a text; one a person, a call or an email link set stays until a
   * person clears it. Ended enrollments stay ended: nobody is put back on a
   * drip without a person choosing to.
   */
  async optInLead(leadId: string, opts: OptInOpts = {}): Promise<{ changed: boolean; kept?: boolean }> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        id: true,
        doNotContact: true,
        optOutSource: true,
        surplusDetail: { select: { id: true, doNotCall: true } },
        probateDetail: { select: { id: true, doNotCall: true } },
        taxSaleDetail: { select: { id: true, doNotCall: true } },
        foreclosureDetail: { select: { id: true, doNotCall: true } },
      },
    });
    if (!lead) return { changed: false };
    const flagged = DETAILS.filter((k) => (lead as any)[k]?.doNotCall);
    if (!lead.doNotContact && !flagged.length) return { changed: false };
    if (opts.viaText && !startUndoes(lead.optOutSource)) {
      this.logger.log(`START from lead ${leadId} ignored: opted out by ${lead.optOutSource || 'unknown'}, not by text`);
      return { changed: false, kept: true };
    }

    const data: any = { doNotContact: false, optOutSource: null };
    for (const k of flagged) data[k] = { update: { doNotCall: false } };
    await this.prisma.lead.update({ where: { id: leadId }, data });
    await this.log(leadId, 'OPTED_IN', describeOptIn(!!opts.viaText, null, await this.nameOf(opts.userId)), opts, {
      viaText: !!opts.viaText,
    });
    return { changed: true };
  }

  async optInHeir(heirId: string, opts: OptInOpts = {}): Promise<{ changed: boolean; kept?: boolean }> {
    const heir = await this.prisma.surplusHeir.findUnique({
      where: { id: heirId },
      select: { id: true, name: true, doNotCall: true, optOutSource: true, surplusDetail: { select: { leadId: true } } },
    });
    if (!heir || !heir.doNotCall) return { changed: false };
    if (opts.viaText && !startUndoes(heir.optOutSource)) return { changed: false, kept: true };

    await this.prisma.surplusHeir.update({
      where: { id: heirId },
      data: { doNotCall: false, optOutSource: null, optedOutAt: null },
    });
    const leadId = heir.surplusDetail?.leadId;
    if (leadId) {
      await this.log(leadId, 'OPTED_IN', describeOptIn(!!opts.viaText, heir.name, await this.nameOf(opts.userId)), opts, {
        viaText: !!opts.viaText,
        heirId,
      });
    }
    return { changed: true };
  }

  /** Set or clear the claimant's opt-out from a box a person ticked. */
  async setLeadByTeam(leadId: string, optedOut: boolean, userId?: string | null) {
    return optedOut ? this.optOutLead(leadId, { source: 'team', userId }) : this.optInLead(leadId, { userId });
  }

  /** Set or clear a case person's opt-out from a box a person ticked. */
  async setHeirByTeam(heirId: string, optedOut: boolean, userId?: string | null) {
    return optedOut ? this.optOutHeir(heirId, { source: 'team', userId }) : this.optInHeir(heirId, { userId });
  }

  private async nameOf(userId?: string | null): Promise<string | null> {
    if (!userId) return null;
    const u = await this.prisma.user
      .findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } })
      .catch(() => null);
    return u ? [u.firstName, u.lastName].filter(Boolean).join(' ') || null : null;
  }

  private async log(leadId: string, type: string, description: string, opts: { userId?: string | null }, metadata: any) {
    try {
      await this.prisma.activity.create({
        data: { leadId, type, description, userId: opts.userId || null, metadata },
      });
    } catch (err: any) {
      this.logger.warn(`Could not log ${type} for lead ${leadId}: ${err.message}`);
    }
    // Also on the account's audit log, which outlives the lead: the lead's
    // own history goes when the lead is deleted.
    if (this.audit) {
      const lead = await this.prisma.lead
        .findUnique({ where: { id: leadId }, select: { organizationId: true, sellerFirstName: true, sellerLastName: true, propertyAddress: true } })
        .catch(() => null);
      await this.audit.record({
        organizationId: lead?.organizationId ?? null,
        actorUserId: opts.userId || null,
        action: type === 'OPTED_IN' ? 'opt_out.undo' : 'opt_out.set',
        area: 'opt_out',
        targetType: 'lead',
        targetId: leadId,
        targetLabel: lead
          ? [`${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim(), lead.propertyAddress].filter(Boolean).join(', ')
          : null,
        summary: description,
        details: metadata,
      });
    }
  }
}
