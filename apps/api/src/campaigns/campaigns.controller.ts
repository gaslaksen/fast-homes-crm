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
   * Edit a campaign. When the edit touched the steps, the already-enrolled
   * queue is resynced onto the new delays: changing step 1 from "day 2" to
   * "immediately" should move the leads already waiting, not just future
   * enrollments. Idempotent, so a copy-only edit moves nobody.
   */
  @Put('campaigns/:id')
  async updateCampaign(
    @Param('id') id: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    const campaign = await this.campaignsService.updateCampaign(id, body, organizationId);
    // Only a timing change touches the enrolled leads' send times.
    if (body?.steps === undefined || !campaign.scheduleChanged) return campaign;
    const resync = await this.enrollmentService.resyncSchedule(id);
    return { ...campaign, resync };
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
  @Post('campaigns/:id/resume-paused')
  async resumePaused(@Param('id') id: string) {
    return this.enrollmentService.resumeAllPaused(id);
  }

  @Delete('campaigns/:id')
  async deleteCampaign(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.deleteCampaign(id, organizationId);
  }

  @Post('campaigns/:id/duplicate')
  async duplicateCampaign(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.campaignsService.duplicateCampaign(id, organizationId);
  }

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
