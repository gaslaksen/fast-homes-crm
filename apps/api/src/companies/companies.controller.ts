import { Body, Controller, Get, Param, Patch, Req } from '@nestjs/common';
import { AuthUser } from '../auth/jwt-auth.guard';
import { CompaniesService } from './companies.service';

@Controller('companies')
export class CompaniesController {
  constructor(private companies: CompaniesService) {}

  /** The companies the signed-in user can switch between. */
  @Get()
  async mine(@Req() req: { user: AuthUser }) {
    // The guard has already refused a token with no account.
    return this.companies.forUser(req.user.userId, req.user.organizationId as string);
  }

  /** Settings > Companies: every company's details, stored and in use. */
  @Get('settings')
  async settings(@Req() req: { user: AuthUser }) {
    return this.companies.settings(req.user.organizationId as string);
  }

  /** An admin's edit to one company. */
  @Patch(':id')
  async update(@Req() req: { user: AuthUser }, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.companies.update(req.user.organizationId as string, req.user.role, id, body || {});
  }
}
