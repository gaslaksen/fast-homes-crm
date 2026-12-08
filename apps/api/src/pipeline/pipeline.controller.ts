import { Controller, Get, Patch, Post, Param, Body } from '@nestjs/common';
import { PipelineService } from './pipeline.service';
import { Audited, count, idsFromBody } from '../audit/audited.decorator';

@Controller('pipeline')
export class PipelineController {
  constructor(private pipelineService: PipelineService) {}

  @Get()
  async getPipeline() {
    const leadsByStage = await this.pipelineService.getLeadsByStage();
    return { leadsByStage };
  }

  @Patch('leads/:id/stage')
  async updateStage(
    @Param('id') id: string,
    @Body() body: { stage: string; reason?: string; userId?: string },
  ) {
    return this.pipelineService.updateLeadStage(id, body.stage, {
      reason: body.reason,
      userId: body.userId,
    });
  }

  @Audited({
    action: 'leads.bulk_stage',
    area: 'leads',
    leadIds: idsFromBody,
    summary: (c) => `${count(idsFromBody(c.req).length, 'lead')} moved to stage ${c.body?.stage}`,
  })
  @Post('leads/bulk-stage')
  async bulkUpdateStage(
    @Body() body: { ids: string[]; stage: string; reason?: string; userId?: string },
  ) {
    return this.pipelineService.bulkUpdateStage(body.ids, body.stage, {
      reason: body.reason,
      userId: body.userId,
    });
  }

  @Post('insights')
  async getInsights() {
    const leadsByStage = await this.pipelineService.getLeadsByStage();
    return this.pipelineService.generateAiInsights(leadsByStage);
  }
}
