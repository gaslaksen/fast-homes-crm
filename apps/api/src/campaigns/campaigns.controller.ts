import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  Headers,
  HttpException,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { CampaignsService } from './campaigns.service';
import { CampaignEnrollmentService } from './campaign-enrollment.service';
import { CampaignAiService } from './campaign-ai.service';
import { assertMergeFields } from './campaign-merge-fields.util';
import { Audited, count, idsFromBody } from '../audit/audited.decorator';
import type { PrismaService } from '../prisma/prisma.service';

/** A campaign as the audit log keeps it, before and after an edit. */
const campaignRow = (prisma: PrismaService, id?: string) =>
  id
    ? prisma.campaign.findUnique({
        where: { id },
        select: {
          name: true,
          isActive: true,
          enrollmentMode: true,
          fromNumber: true,
          brandId: true,
          steps: {
            orderBy: { stepOrder: 'asc' },
            select: { stepOrder: true, channel: true, delayDays: true, delayHours: true, subject: true, body: true, relativeBody: true, isActive: true },
          },
        },
      })
    : Promise.resolve(null);

@Controller()
export class CampaignsController {
  constructor(
    private campaignsService: CampaignsService,
    private enrollmentService: CampaignEnrollmentService,
    private aiService: CampaignAiService,
  ) {}

  private decodeToken(authHeader?: string): {
    userId?: string;
    organizationId?: string;
    role?: string;
  } {
    try {
      const token = authHeader?.replace('Bearer ', '');
      if (!token) return {};
      return (jwt.decode(token) as any) || {};
    } catch {
      return {};
    }
  }

  // ─── Campaign CRUD ────────────────────────────────────────────────────────

  @Audited({
    action: 'campaign.create',
    area: 'campaign',
    summary: (c) => `Campaign "${c.result?.name || c.body?.name || ''}" created`,
    target: (c) => ({ type: 'campaign', id: c.result?.id, label: c.result?.name || c.body?.name }),
  })
  @Post('campaigns')
  async createCampaign(
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.createCampaign(body, organizationId);
  }

  @Get('campaigns')
  async listCampaigns(@Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.getCampaigns(organizationId);
  }

  @Get('campaigns/:id')
  async getCampaign(@Param('id') id: string) {
    return this.campaignsService.getCampaignDetail(id);
  }

  /**
   * Edit a campaign. When the edit changed the timing (a delay, a send
   * window, or a step added, removed or moved), the enrolled queue is moved
   * later onto the new delays; nothing is ever moved earlier. A wording-only
   * edit moves nobody. A save that changed a step is recorded in the
   * campaign's version history first.
   */
  @Audited({
    action: 'campaign.update',
    area: 'campaign',
    load: (prisma, req) => campaignRow(prisma, req.params?.id),
    summary: (c) => `Campaign "${c.after?.name || c.before?.name || ''}" edited`,
    target: (c) => ({ type: 'campaign', id: c.params.id, label: c.after?.name || c.before?.name }),
  })
  @Put('campaigns/:id')
  async updateCampaign(
    @Param('id') id: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const campaign = await this.campaignsService.updateCampaign(id, body, organizationId, { userId });
    return this.withResync(id, campaign);
  }

  /** Resync after a save, but only when the save changed the timing. */
  private async withResync(id: string, campaign: any) {
    if (!campaign.scheduleChanged) return campaign;
    const resync = await this.enrollmentService.resyncSchedule(id);
    return { ...campaign, resync };
  }

  /**
   * What saving this body would do to the people enrolled, without saving.
   * Takes the same body as PUT. The builder asks before a save that would
   * move anyone, remove a step that has sent messages, or release a backlog.
   */
  @Post('campaigns/:id/preview')
  async previewCampaign(
    @Param('id') id: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    const owned = await this.campaignsService.assertOwned(id, organizationId);
    // Refuse a bad merge field here too, so the builder says so before it
    // asks about the schedule, not after.
    if (Array.isArray(body?.steps)) assertMergeFields(body.steps);
    return this.enrollmentService.previewEdit(id, body ?? {}, owned.isActive);
  }

  /** The campaign's version history: its steps as they were before each edit. */
  @Get('campaigns/:id/revisions')
  async listRevisions(
    @Param('id') id: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.listRevisions(id, organizationId);
  }

  /**
   * Put the steps back the way a revision recorded them. Runs through the
   * same save as PUT, so it is itself recorded and can be undone, enrolled
   * leads keep their place by step id, and sends only move later.
   */
  @Audited({
    action: 'campaign.restore',
    area: 'campaign',
    load: (prisma, req) => campaignRow(prisma, req.params?.id),
    summary: (c) => `Campaign "${c.after?.name || ''}" put back to an earlier version`,
    target: (c) => ({ type: 'campaign', id: c.params.id, label: c.after?.name }),
  })
  @Post('campaigns/:id/revisions/:revisionId/restore')
  async restoreRevision(
    @Param('id') id: string,
    @Param('revisionId') revisionId: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const campaign = await this.campaignsService.restoreRevision(id, revisionId, organizationId, { userId });
    return this.withResync(id, campaign);
  }

  /**
   * Bring the enrolled queue onto the campaign's current delays without
   * editing anything. The recovery path for enrollments stranded on an older
   * schedule by an edit made before this resync existed.
   */
  @Post('campaigns/:id/resync-schedule')
  async resyncSchedule(@Param('id') id: string) {
    return this.enrollmentService.resyncSchedule(id);
  }

  /** Recover enrollments a provider outage paused in bulk. */
  @Audited({
    action: 'campaign.resume_paused',
    area: 'campaign',
    load: (prisma, req) => campaignRow(prisma, req.params?.id),
    summary: (c) => `Every paused enrollment on "${c.after?.name || ''}" resumed`,
    target: (c) => ({ type: 'campaign', id: c.params.id, label: c.after?.name }),
  })
  @Post('campaigns/:id/resume-paused')
  async resumePaused(@Param('id') id: string) {
    return this.enrollmentService.resumeAllPaused(id);
  }

  @Audited({
    action: 'campaign.delete',
    area: 'campaign',
    load: (prisma, req) => campaignRow(prisma, req.params?.id),
    summary: (c) => `Campaign "${c.before?.name || ''}" deleted`,
    target: (c) => ({ type: 'campaign', id: c.params.id, label: c.before?.name }),
  })
  @Delete('campaigns/:id')
  async deleteCampaign(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.deleteCampaign(id, organizationId);
  }

  @Audited({
    action: 'campaign.duplicate',
    area: 'campaign',
    summary: (c) => `Campaign "${c.result?.name || ''}" created as a copy`,
    target: (c) => ({ type: 'campaign', id: c.result?.id, label: c.result?.name }),
  })
  @Post('campaigns/:id/duplicate')
  async duplicateCampaign(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.duplicateCampaign(id, organizationId);
  }

  @Audited({
    action: 'campaign.toggle',
    area: 'campaign',
    load: (prisma, req) => campaignRow(prisma, req.params?.id),
    summary: (c) => `Campaign "${c.after?.name || ''}" switched ${c.after?.isActive ? 'on' : 'off'}`,
    target: (c) => ({ type: 'campaign', id: c.params.id, label: c.after?.name }),
  })
  @Patch('campaigns/:id/toggle')
  async toggleCampaign(
    @Param('id') id: string,
    @Body() body: { isActive: boolean },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.toggleCampaign(id, body.isActive, organizationId);
  }

  // ─── Campaign Stats ───────────────────────────────────────────────────────

  @Get('campaigns/:id/stats')
  async getCampaignStats(@Param('id') id: string) {
    return this.campaignsService.getCampaignDetail(id);
  }

  // ─── Enrollments ─────────────────────────────────────────────────────────

  /**
   * Body { toEmail } picks which email the campaign uses. { heirId } enrolls a
   * person on a surplus case (an heir, a relative, a neighbor) instead of the
   * claimant.
   */
  @Post('campaigns/:id/enroll/:leadId')
  async enrollLead(
    @Param('id') campaignId: string,
    @Param('leadId') leadId: string,
    @Body() body?: { toEmail?: string | null; heirId?: string | null },
  ) {
    return this.enrollmentService.enrollLead(leadId, campaignId, {
      toEmail: body?.toEmail,
      heirId: body?.heirId,
    });
  }

  /** Bulk enroll. Reports per-lead skips rather than failing the whole batch. */
  @Audited({
    action: 'campaign.bulk_enroll',
    area: 'campaign',
    leadIds: idsFromBody,
    summary: (c) => `${count(c.result?.enrolled ?? 0, 'lead')} enrolled in a campaign${c.result?.skipped?.length ? `, ${c.result.skipped.length} skipped` : ''}`,
    target: (c) => ({ type: 'campaign', id: c.params.id }),
  })
  @Post('campaigns/:id/enroll')
  async enrollLeads(
    @Param('id') campaignId: string,
    @Body() body: { leadIds: string[] },
  ) {
    if (!Array.isArray(body?.leadIds) || body.leadIds.length === 0) {
      throw new BadRequestException('No lead ids provided');
    }
    return this.enrollmentService.enrollLeads(body.leadIds, campaignId);
  }

  @Get('campaigns/:id/enrollments')
  async getCampaignEnrollments(
    @Param('id') campaignId: string,
    @Query('status') status?: string,
  ) {
    return this.enrollmentService.getEnrollmentsForCampaign(campaignId, status);
  }

  @Delete('campaigns/enrollments/:enrollmentId')
  async unenrollLead(@Param('enrollmentId') enrollmentId: string) {
    return this.enrollmentService.unenrollLead(enrollmentId);
  }

  @Patch('campaigns/enrollments/:enrollmentId/pause')
  async pauseEnrollment(@Param('enrollmentId') enrollmentId: string) {
    return this.enrollmentService.pauseEnrollment(enrollmentId);
  }

  /** Send now (active row) or Retry (paused row): run its step straight away, every check still applied. */
  @Post('campaigns/enrollments/:enrollmentId/send-now')
  async sendNow(@Param('enrollmentId') enrollmentId: string) {
    return this.enrollmentService.sendNow(enrollmentId);
  }

  @Patch('campaigns/enrollments/:enrollmentId/resume')
  async resumeEnrollment(@Param('enrollmentId') enrollmentId: string) {
    return this.enrollmentService.resumeEnrollment(enrollmentId);
  }

  // ─── Lead-scoped enrollments ──────────────────────────────────────────────

  @Get('leads/:leadId/campaigns')
  async getLeadCampaigns(@Param('leadId') leadId: string) {
    return this.enrollmentService.getEnrollmentsForLead(leadId);
  }

  // ─── AI Endpoints ─────────────────────────────────────────────────────────

  @Post('campaigns/ai/suggest')
  async aiSuggest(@Body() body: any) {
    try {
      return await this.aiService.generateSuggestion(body);
    } catch (err) {
      throw new HttpException(err.message, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Post('campaigns/ai/improve')
  async aiImprove(@Body() body: any) {
    try {
      return await this.aiService.improveMessage(body);
    } catch (err) {
      throw new HttpException(err.message, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Post('campaigns/ai/generate-sequence')
  async aiGenerateSequence(@Body() body: any) {
    try {
      return await this.aiService.generateFullSequence(body);
    } catch (err) {
      throw new HttpException(err.message, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }
}
