import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { toE164 } from '../phone-numbers/phone-numbers.service';
import { planStepMerge } from './campaign-step-merge.util';
import { CAMPAIGN_REVISIONS_KEPT, relativeWording, snapshotStep, stepsDiffer } from './campaign-revisions.util';
import { assertMergeFields } from './campaign-merge-fields.util';

/** Who made an edit, for the version history. */
export interface CampaignActor {
  userId?: string;
}

/**
 * Gap between the overdue sends a campaign releases when it is switched back
 * on. Two minutes against the five-minute cron is two or three sends a run
 * per campaign, so a paused week comes back as a trickle, not a burst.
 */
export const BACKLOG_SPACING_MS = 2 * 60 * 1000;

export interface CreateCampaignDto {
  name: string;
  description?: string;
  triggerDays?: number;
  enrollmentMode?: string;
  isActive?: boolean;
  /**
   * E.164 number TEXT steps send from. Null or omitted keeps the existing
   * per-lead resolution (sticky thread, else the org default).
   */
  fromNumber?: string | null;
  /** The company the campaign sends as. Must be a company in the account. */
  brandId?: string | null;
  steps?: CreateStepDto[];
}

export interface CreateStepDto {
  /** The saved step this edits. Absent on a step added in this edit. */
  id?: string;
  stepOrder: number;
  channel: 'TEXT' | 'EMAIL';
  delayDays?: number;
  delayHours?: number;
  sendWindowStart?: string;
  sendWindowEnd?: string;
  subject?: string;
  body: string;
  /**
   * Wording for relatives. Blank means relatives get the main wording. Omitted is
   * treated as blank: the builder always posts both, so a missing value is
   * an old revision being restored, and the old revision had none.
   */
  relativeSubject?: string | null;
  relativeBody?: string | null;
  isActive?: boolean;
}

@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Store a campaign's sending number in one spelling, so the builder's
   * dropdown matches what is saved however the value arrived.
   *
   * Absent means "leave it alone" on an edit; an explicitly empty value means
   * "clear it" and go back to the default. Whether the number is actually one
   * of ours is not settled here: PhoneNumbersService re-checks it against the
   * active SMS list on every send, because a number can be deactivated long
   * after a campaign was written.
   */
  private normalizeFromNumber(value: string | null | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value.trim() === '') return null;
    const e164 = toE164(value);
    if (!e164) throw new BadRequestException('Enter a valid US phone number to send from');
    return e164;
  }

  /**
   * A company id from the client is only kept when it is one of this
   * account's companies. Null or omitted leaves the campaign unassigned.
   */
  private async checkBrand(brandId: string | null | undefined, organizationId?: string): Promise<string | null> {
    if (!brandId) return null;
    const brand = organizationId
      ? await this.prisma.brand.findFirst({ where: { id: brandId, organizationId }, select: { id: true } })
      : null;
    if (!brand) throw new BadRequestException('Unknown company');
    return brand.id;
  }

  /**
   * The campaign fields the builder edits. The request body is otherwise
   * taken as sent, and the edit page posts the whole campaign back, so
   * anything else in it (the account, timestamps, counts, the id) is
   * dropped here rather than written.
   */
  private editableFields(dto: Partial<CreateCampaignDto>) {
    return {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.triggerDays !== undefined && { triggerDays: dto.triggerDays }),
      ...(dto.enrollmentMode !== undefined && { enrollmentMode: dto.enrollmentMode }),
      ...(dto.isActive !== undefined && { isActive: dto.isActive }),
    };
  }

  /**
   * The campaign, when it belongs to this account. Every write by id goes
   * through here so one account cannot change another's campaign. A request
   * with no account matches nothing.
   */
  private async findOwned(id: string, organizationId?: string) {
    const campaign = organizationId
      ? await this.prisma.campaign.findFirst({ where: { id, organizationId }, select: { id: true, isActive: true } })
      : null;
    if (!campaign) throw new NotFoundException('Campaign not found');
    return campaign;
  }

  /** The campaign's id and on/off state, or 404 when it is not this account's. */
  async assertOwned(id: string, organizationId?: string) {
    return this.findOwned(id, organizationId);
  }

  private async actorName(actor?: CampaignActor): Promise<string | null> {
    if (!actor?.userId) return null;
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { firstName: true, lastName: true },
    });
    return user ? `${user.firstName} ${user.lastName}`.trim() : null;
  }

  async createCampaign(dto: CreateCampaignDto, organizationId?: string) {
    const steps = dto.steps ?? [];
    assertMergeFields(steps);
    const fromNumber = this.normalizeFromNumber(dto.fromNumber);
    const brandId = await this.checkBrand(dto.brandId, organizationId);
    const campaignData = { ...this.editableFields(dto), name: dto.name, fromNumber: fromNumber ?? null, brandId };
    return this.prisma.$transaction(async (tx) => {
      const campaign = await tx.campaign.create({
        data: {
          ...campaignData,
          organizationId,
          steps: {
            create: steps.map((s) => ({
              stepOrder: s.stepOrder,
              channel: s.channel,
              delayDays: s.delayDays ?? 0,
              delayHours: s.delayHours ?? 0,
              sendWindowStart: s.sendWindowStart,
              sendWindowEnd: s.sendWindowEnd,
              subject: s.subject,
              body: s.body,
              ...relativeWording(s),
              isActive: s.isActive ?? true,
            })),
          },
        },
        include: { steps: { orderBy: { stepOrder: 'asc' } } },
      });
      return campaign;
    });
  }

  /**
   * Save an edit. The result carries `scheduleChanged`, true only when a step
   * was added, removed or moved or a delay or send window changed; the
   * controller resyncs the enrolled leads only then. A wording-only edit
   * leaves every send time exactly where it was: resyncing on every save is
   * what made seven leads due at once on 2026-11-27.
   *
   * A save that changes any step first writes the steps as they were to
   * campaign_revisions, so the edit can be undone from the version history.
   */
  async updateCampaign(
    id: string,
    dto: Partial<CreateCampaignDto>,
    organizationId?: string,
    actor?: CampaignActor,
  ) {
    const owned = await this.findOwned(id, organizationId);
    if (dto.steps !== undefined) assertMergeFields(dto.steps);
    const createdByName = dto.steps !== undefined ? await this.actorName(actor) : null;
    const { steps } = dto;
    const fromNumber = this.normalizeFromNumber(dto.fromNumber);
    // Absent leaves the company alone; null clears it.
    const brandId =
      dto.brandId === undefined ? undefined : await this.checkBrand(dto.brandId, organizationId);
    const campaignData = {
      ...this.editableFields(dto),
      ...(fromNumber !== undefined && { fromNumber }),
      ...(brandId !== undefined && { brandId }),
    };
    let scheduleChanged = false;
    await this.prisma.$transaction(async (tx) => {
      await tx.campaign.update({
        where: { id },
        data: campaignData,
      });

      if (steps !== undefined) {
        const existing = await tx.campaignStep.findMany({
          where: { campaignId: id },
        });
        const plan = planStepMerge(existing, steps);
        scheduleChanged = plan.scheduleChanged;

        if (stepsDiffer(existing, steps)) {
          await tx.campaignRevision.create({
            data: {
              campaignId: id,
              steps: [...existing].sort((a, b) => a.stepOrder - b.stepOrder).map(snapshotStep) as any,
              createdById: actor?.userId ?? null,
              createdByName,
            },
          });
          const stale = await tx.campaignRevision.findMany({
            where: { campaignId: id },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip: CAMPAIGN_REVISIONS_KEPT,
            select: { id: true },
          });
          if (stale.length > 0) {
            await tx.campaignRevision.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
          }
        }

        const dataOf = (s: CreateStepDto) => ({
          stepOrder: s.stepOrder,
          channel: s.channel,
          delayDays: s.delayDays ?? 0,
          delayHours: s.delayHours ?? 0,
          sendWindowStart: s.sendWindowStart,
          sendWindowEnd: s.sendWindowEnd,
          subject: s.subject,
          body: s.body,
          ...relativeWording(s),
          isActive: s.isActive ?? true,
        });

        for (const u of plan.updates) {
          await tx.campaignStep.update({ where: { id: u.id }, data: dataOf(u.step) });
        }
        for (const s of plan.creates) {
          await tx.campaignStep.create({ data: { campaignId: id, ...dataOf(s) } });
        }
        // Their message logs stay, with the step link set to null by the
        // foreign key, so what a lead was sent is still on record.
        if (plan.removedIds.length > 0) {
          await tx.campaignStep.deleteMany({ where: { id: { in: plan.removedIds } } });
        }

        // Enrollments count progress by position. Move each one to the new
        // position of the last step it received, so an inserted step is not
        // sent to someone already past it and nobody is sent a step twice.
        if (plan.positionsChanged) {
          const enrolled = await tx.campaignEnrollment.findMany({
            where: { campaignId: id, status: { in: ['ACTIVE', 'PAUSED'] }, currentStepOrder: { gt: 0 } },
            select: { id: true, currentStepOrder: true },
          });
          for (const e of enrolled) {
            const next = plan.remapPosition(e.currentStepOrder);
            if (next !== e.currentStepOrder) {
              await tx.campaignEnrollment.update({ where: { id: e.id }, data: { currentStepOrder: next } });
            }
          }
        }
      }
    });

    if (owned.isActive === false && dto.isActive === true) await this.spreadBacklog(id);

    const detail = await this.getCampaignDetail(id);
    return { ...detail, scheduleChanged };
  }

  /**
   * The campaign's version history, newest first. Each row is the steps as
   * they were before one edit.
   */
  async listRevisions(id: string, organizationId?: string) {
    await this.findOwned(id, organizationId);
    return this.prisma.campaignRevision.findMany({
      where: { campaignId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: CAMPAIGN_REVISIONS_KEPT,
      select: { id: true, createdAt: true, createdByName: true, steps: true },
    });
  }

  /**
   * Put a campaign's steps back the way a revision recorded them. It runs
   * through the ordinary save, so the steps being replaced become a revision
   * of their own (the restore can be undone), enrolled leads are remapped by
   * step id, and send times only ever move later.
   */
  async restoreRevision(id: string, revisionId: string, organizationId?: string, actor?: CampaignActor) {
    await this.findOwned(id, organizationId);
    const revision = await this.prisma.campaignRevision.findFirst({
      where: { id: revisionId, campaignId: id },
      select: { steps: true },
    });
    if (!revision) throw new NotFoundException('Version not found');
    const steps = (revision.steps as any[]).map((s) => ({ ...s, id: s.id ?? undefined }));
    return this.updateCampaign(id, { steps }, organizationId, actor);
  }

  /**
   * Space out the sends that came due while a campaign was switched off.
   *
   * The cron holds an inactive campaign's enrollments where they are, so a
   * campaign off for a week has a week of sends due the moment it is turned
   * back on, and they used to go out together on the next run. Each overdue
   * enrollment gets its own slot, oldest first, BACKLOG_SPACING_MS apart.
   * The write is conditional on the time it read, so a send the cron already
   * claimed is left alone.
   */
  async spreadBacklog(campaignId: string, now = new Date()) {
    const overdue = await this.prisma.campaignEnrollment.findMany({
      where: { campaignId, status: 'ACTIVE', nextSendAt: { lte: now } },
      select: { id: true, nextSendAt: true },
      orderBy: [{ nextSendAt: 'asc' }, { id: 'asc' }],
    });
    let slot = 0;
    for (const e of overdue) {
      slot += 1;
      await this.prisma.campaignEnrollment.updateMany({
        where: { id: e.id, nextSendAt: e.nextSendAt },
        data: { nextSendAt: new Date(now.getTime() + slot * BACKLOG_SPACING_MS) },
      });
    }
    if (overdue.length > 0) {
      this.logger.log(`Campaign ${campaignId} switched on: ${overdue.length} overdue send(s) spread over ${(slot * BACKLOG_SPACING_MS) / 60000} minutes`);
    }
    return overdue.length;
  }

  async deleteCampaign(id: string, organizationId?: string) {
    await this.findOwned(id, organizationId);
    await this.prisma.campaign.delete({ where: { id } });
    return { success: true };
  }

  async duplicateCampaign(id: string, organizationId?: string) {
    await this.findOwned(id, organizationId);
    const original = await this.prisma.campaign.findUnique({
      where: { id },
      include: { steps: { orderBy: { stepOrder: 'asc' } } },
    });
    if (!original) throw new NotFoundException('Campaign not found');

    const { id: _id, createdAt: _ca, updatedAt: _ua, steps, ...rest } = original;
    return this.prisma.$transaction(async (tx) => {
      return tx.campaign.create({
        data: {
          ...rest,
          name: `${rest.name} (Copy)`,
          isDefault: false,
          steps: {
            create: steps.map((s) => {
              const { id: _sid, campaignId: _cid, createdAt: _sca, updatedAt: _sua, ...sRest } = s;
              return sRest;
            }),
          },
        },
        include: { steps: { orderBy: { stepOrder: 'asc' } } },
      });
    });
  }

  async toggleCampaign(id: string, isActive: boolean, organizationId?: string) {
    const owned = await this.findOwned(id, organizationId);
    const campaign = await this.prisma.campaign.update({
      where: { id },
      data: { isActive },
    });
    if (owned.isActive === false && isActive) await this.spreadBacklog(id);
    return campaign;
  }

  async getCampaigns(organizationId?: string) {
    const campaigns = await this.prisma.campaign.findMany({
      where: organizationId ? { organizationId } : undefined,
      include: {
        steps: { orderBy: { stepOrder: 'asc' } },
        // Exclude REMOVED enrollments: they're soft-deleted history that
        // shouldn't inflate the "Enrolled" stat in the UI.
        _count: {
          select: {
            enrollments: { where: { status: { not: 'REMOVED' } } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Attach per-status enrollment counts (REMOVED excluded so the buckets
    // sum to the same total the dashboard's "Enrolled" stat shows).
    return Promise.all(
      campaigns.map(async (c) => {
        const enrollmentStats = await this.prisma.campaignEnrollment.groupBy({
          by: ['status'],
          where: { campaignId: c.id, status: { not: 'REMOVED' } },
          _count: true,
        });
        const stats: Record<string, number> = {};
        for (const s of enrollmentStats) {
          stats[s.status] = s._count;
        }
        return { ...c, enrollmentStats: stats };
      }),
    );
  }

  async getCampaignDetail(id: string) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: {
        steps: { orderBy: { stepOrder: 'asc' } },
        // Exclude REMOVED. See comment in getCampaigns above.
        _count: {
          select: {
            enrollments: { where: { status: { not: 'REMOVED' } } },
          },
        },
      },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');

    const enrollmentStats = await this.prisma.campaignEnrollment.groupBy({
      by: ['status'],
      where: { campaignId: id, status: { not: 'REMOVED' } },
      _count: true,
    });
    const stats: Record<string, number> = {};
    for (const s of enrollmentStats) {
      stats[s.status] = s._count;
    }

    // Per-step send counts. Only SENT rows. FAILED retries and SKIPPED
    // rows should not inflate the "N sent" label in the funnel.
    const stepStats = await this.prisma.campaignMessageLog.groupBy({
      by: ['stepId'],
      where: {
        enrollment: { campaignId: id },
        status: 'SENT',
      },
      _count: true,
    });
    const stepSentMap: Record<string, number> = {};
    for (const s of stepStats) {
      stepSentMap[s.stepId] = s._count;
    }

    const stepFunnel = await this.stepFunnel(id, campaign.steps);

    return {
      ...campaign,
      enrollmentStats: stats,
      stepSentMap,
      stepFunnel,
    };
  }

  /**
   * Per step: sent, delivered, opened (email only), failed, and replied,
   * which counts the people whose last message before they answered was this
   * step. Email delivery comes from Mailgun's event webhook; text delivery
   * from Twilio's status callback, through the message id on the send log.
   * Sends from before the step log kept those ids show as sent only.
   */
  async stepFunnel(campaignId: string, steps: { id: string; stepOrder: number; channel: string }[]) {
    const logs = await this.prisma.campaignMessageLog.findMany({
      where: { enrollment: { campaignId }, status: 'SENT', stepId: { not: null } },
      select: { stepId: true, channel: true, externalId: true },
    });
    const emailIds = logs.filter((l) => l.channel === 'EMAIL' && l.externalId).map((l) => l.externalId as string);
    const textIds = logs.filter((l) => l.channel === 'TEXT' && l.externalId).map((l) => l.externalId as string);
    const [emails, texts, replied] = await Promise.all([
      emailIds.length
        ? this.prisma.email.findMany({
            where: { mailgunMessageId: { in: emailIds } },
            select: { mailgunMessageId: true, deliveredAt: true, openedAt: true, failedAt: true },
          })
        : Promise.resolve([] as any[]),
      textIds.length
        ? this.prisma.message.findMany({ where: { id: { in: textIds } }, select: { id: true, status: true, deliveredAt: true } })
        : Promise.resolve([] as any[]),
      this.prisma.campaignEnrollment.groupBy({
        by: ['currentStepOrder'],
        where: { campaignId, status: 'REPLIED' },
        _count: true,
      }),
    ]);
    const emailBy = new Map(emails.map((e: any) => [e.mailgunMessageId, e]));
    const textBy = new Map(texts.map((m: any) => [m.id, m]));
    const repliedAt = new Map(replied.map((r) => [r.currentStepOrder, r._count]));

    const out: Record<string, { sent: number; tracked: number; delivered: number; opened: number | null; failed: number; replied: number }> = {};
    for (const step of steps) {
      out[step.id] = {
        sent: 0,
        tracked: 0,
        delivered: 0,
        opened: step.channel === 'EMAIL' ? 0 : null,
        failed: 0,
        replied: repliedAt.get(step.stepOrder) || 0,
      };
    }
    for (const l of logs) {
      const row = l.stepId ? out[l.stepId] : undefined;
      if (!row) continue;
      row.sent += 1;
      if (!l.externalId) continue;
      if (l.channel === 'EMAIL') {
        const e: any = emailBy.get(l.externalId);
        if (!e) continue;
        row.tracked += 1;
        if (e.deliveredAt) row.delivered += 1;
        if (e.openedAt && row.opened !== null) row.opened += 1;
        if (e.failedAt) row.failed += 1;
      } else {
        const m: any = textBy.get(l.externalId);
        if (!m) continue;
        row.tracked += 1;
        const st = String(m.status || '').toUpperCase();
        if (m.deliveredAt || st === 'DELIVERED') row.delivered += 1;
        if (st === 'FAILED' || st === 'UNDELIVERED') row.failed += 1;
      }
    }
    return out;
  }
}
