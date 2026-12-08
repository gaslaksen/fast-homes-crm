import { Controller, Get, Query, Req } from '@nestjs/common';
import { AuthUser } from '../auth/jwt-auth.guard';
import { AUDIT_AREA_LABEL, AuditService } from './audit.service';

@Controller('audit')
export class AuditController {
  constructor(private audit: AuditService) {}

  /** Settings > Activity log: newest first, filtered by area, person or text. */
  @Get()
  async list(
    @Req() req: { user: AuthUser },
    @Query('area') area?: string,
    @Query('userId') userId?: string,
    @Query('q') search?: string,
    @Query('before') before?: string,
  ) {
    const page = await this.audit.list(req.user.organizationId as string, { area, userId, search, before });
    return { ...page, areas: AUDIT_AREA_LABEL };
  }
}
