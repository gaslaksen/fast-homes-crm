import { Controller, Post, Get, Patch, Delete, Body, Headers, Param, Req, Optional, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { Audited } from '../audit/audited.decorator';
import { AuthService } from './auth.service';
import * as jwt from 'jsonwebtoken';
import { ConfigService } from '@nestjs/config';
import { OrgOptional, Public } from './public.decorator';

@OrgOptional()
@Controller('auth')
export class AuthController {
  constructor(
    private authService: AuthService,
    private config: ConfigService,
    /** The account's audit log, for sign-ins. Optional only so specs can build it bare. */
    @Optional() private audit?: AuditService,
  ) {}

  /**
   * Each sign-in, good or bad, on the account's audit log with the IP. A
   * failed one is only logged for an email that belongs to somebody, since
   * nobody's log is the place for a stranger's typo.
   */
  private async auditSignIn(req: any, email: string, ok: boolean, reason?: string) {
    if (!this.audit) return;
    try {
      const who = await this.authService.accountOfEmail(email);
      if (!who) return;
      const ip = String(req?.headers?.['x-forwarded-for'] || req?.ip || '').split(',')[0].trim() || null;
      await this.audit.record({
        organizationId: who.organizationId,
        actorUserId: who.id,
        actorName: who.name,
        action: ok ? 'auth.sign_in' : 'auth.sign_in_failed',
        area: 'sign_in',
        targetType: 'user',
        targetId: who.id,
        targetLabel: String(email).toLowerCase().trim(),
        summary: ok ? `${who.name} signed in` : `Failed sign-in for ${who.name}${reason ? `: ${reason}` : ''}`,
        details: { ip, userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 200) || null },
      });
    } catch {
      // The sign-in answer never waits on, or fails because of, the log.
    }
  }

  private getUser(authHeader: string) {
    const token = authHeader?.replace('Bearer ', '');
    if (!token) throw new UnauthorizedException('No token');
    try {
      return jwt.verify(token, this.config.get('JWT_SECRET') || 'dev-secret-key') as any;
    } catch {
      throw new UnauthorizedException('Invalid token');
    }
  }

  @Public()
  @Post('login')
  async login(@Body() body: { email: string; password: string }, @Req() req: any) {
    try {
      const result = await this.authService.login(body.email, body.password);
      void this.auditSignIn(req, body.email, true);
      return result;
    } catch (err: any) {
      void this.auditSignIn(req, body.email, false, err?.message === 'Invalid credentials' ? 'wrong password' : err?.message);
      throw new UnauthorizedException(err.message);
    }
  }

  @Public()
  @Post('forgot-password')
  async forgotPassword(@Body() body: { email: string }) {
    return this.authService.forgotPassword(body.email);
  }

  @Public()
  @Post('reset-password')
  async resetPasswordWithToken(@Body() body: { token: string; newPassword: string }) {
    if (!body.newPassword || body.newPassword.length < 6) {
      throw new UnauthorizedException('Password must be at least 6 characters');
    }
    try {
      return await this.authService.resetPasswordWithToken(body.token, body.newPassword);
    } catch (err: any) {
      throw new UnauthorizedException(err.message);
    }
  }

  /**
   * Closed. It was public and took organizationId from the body, so anyone
   * could make an account inside the company, or one with no org, which most
   * queries treated as "see everything". No page uses it: people join through
   * POST /auth/invite, which an admin sends.
   */
  @Post('register')
  async register() {
    throw new ForbiddenException('Sign-up is closed. Ask an admin to invite you.');
  }

  @Get('me')
  async me(@Headers('authorization') authHeader: string) {
    const token = authHeader?.replace('Bearer ', '');
    if (!token) throw new UnauthorizedException('No token');
    try {
      return await this.authService.verifyToken(token);
    } catch (err: any) {
      // 401 (not 500) so the web client clears the stale session and redirects to login
      throw new UnauthorizedException(err.message);
    }
  }

  // ── Team management (admin only) ──────────────────────────────────────────

  @Get('team')
  async getTeam(@Headers('authorization') authHeader: string) {
    const decoded = this.getUser(authHeader);
    if (!decoded.organizationId) throw new ForbiddenException('Not part of an organization');
    return this.authService.getOrgUsers(decoded.organizationId);
  }

  @Audited({
    action: 'team.invite',
    area: 'team',
    summary: (c) => `${c.body?.firstName || ''} ${c.body?.lastName || ''} (${c.body?.email || ''}) invited as ${c.body?.role || 'AGENT'}`.replace(/^\s+/, ''),
    target: (c) => ({ type: 'user', id: c.result?.user?.id, label: c.body?.email }),
  })
  @Post('invite')
  async invite(
    @Headers('authorization') authHeader: string,
    @Body() body: { email: string; firstName: string; lastName: string; role: string; tempPassword: string },
  ) {
    const decoded = this.getUser(authHeader);
    if (decoded.role !== 'ADMIN') throw new ForbiddenException('Admin only');
    if (!decoded.organizationId) throw new ForbiddenException('Not part of an organization');
    return this.authService.inviteUser({ ...body, organizationId: decoded.organizationId });
  }

  @Patch('password')
  async changePassword(
    @Headers('authorization') authHeader: string,
    @Body() body: { currentPassword: string; newPassword: string },
  ) {
    const decoded = this.getUser(authHeader);
    return this.authService.changePassword(decoded.userId, body.currentPassword, body.newPassword);
  }

  @Audited({
    action: 'team.password_reset',
    area: 'team',
    load: (prisma, req) => prisma.user.findFirst({ where: { id: req.params?.userId, organizationId: req.user?.organizationId }, select: { id: true, email: true, firstName: true, lastName: true, role: true, phone: true, title: true, deactivatedAt: true } }),
    summary: (c) => `Password reset for ${c.before?.email || 'a teammate'}`,
    target: (c) => ({ type: 'user', id: c.params.userId, label: c.before?.email }),
  })
  @Patch('team/:userId/password')
  async resetPassword(
    @Headers('authorization') authHeader: string,
    @Param('userId') userId: string,
    @Body() body: { newPassword: string },
  ) {
    const decoded = this.getUser(authHeader);
    if (decoded.role !== 'ADMIN') throw new ForbiddenException('Admin only');
    return this.authService.resetPassword(decoded.organizationId, userId, body.newPassword);
  }

  @Audited({
    action: 'team.update',
    area: 'team',
    load: (prisma, req) => prisma.user.findFirst({ where: { id: req.params?.userId, organizationId: req.user?.organizationId }, select: { id: true, email: true, firstName: true, lastName: true, role: true, phone: true, title: true, deactivatedAt: true } }),
    summary: (c) =>
      c.before && c.after && c.before.role !== c.after.role
        ? `${c.after.email} role changed from ${c.before.role} to ${c.after.role}`
        : `Profile of ${c.after?.email || c.before?.email || 'a teammate'} edited`,
    target: (c) => ({ type: 'user', id: c.params.userId, label: c.after?.email || c.before?.email }),
  })
  @Patch('team/:userId')
  async updateTeamMember(
    @Headers('authorization') authHeader: string,
    @Param('userId') userId: string,
    @Body() body: { firstName?: string; lastName?: string; phone?: string; title?: string; role?: string },
  ) {
    const decoded = this.getUser(authHeader);
    if (!decoded.organizationId) throw new ForbiddenException('Not part of an organization');
    return this.authService.updateTeamMember(
      decoded.userId, decoded.role, decoded.organizationId, userId, body,
    );
  }

  @Audited({
    action: 'account.rename',
    area: 'team',
    load: (prisma, req) => prisma.organization.findUnique({ where: { id: req.user?.organizationId || '' }, select: { name: true } }),
    summary: (c) => `Business name changed from "${c.before?.name || ''}" to "${c.after?.name || ''}"`,
  })
  @Patch('organization')
  async updateOrganization(
    @Headers('authorization') authHeader: string,
    @Body() body: { name: string },
  ) {
    const decoded = this.getUser(authHeader);
    if (decoded.role !== 'ADMIN') throw new ForbiddenException('Admin only');
    if (!decoded.organizationId) throw new ForbiddenException('Not part of an organization');
    if (!body.name?.trim()) throw new ForbiddenException('Name cannot be empty');
    return this.authService.updateOrganization(decoded.organizationId, body.name.trim());
  }

  @Audited({
    action: 'team.remove',
    area: 'team',
    load: (prisma, req) => prisma.user.findFirst({ where: { id: req.params?.userId, organizationId: req.user?.organizationId }, select: { id: true, email: true, firstName: true, lastName: true, role: true, phone: true, title: true, deactivatedAt: true } }),
    summary: (c) => `${c.before?.firstName || ''} ${c.before?.lastName || ''} (${c.before?.email || ''}) removed from the team`.replace(/^\s+/, ''),
    target: (c) => ({ type: 'user', id: c.params.userId, label: c.before?.email }),
  })
  @Delete('team/:userId')
  async removeUser(
    @Headers('authorization') authHeader: string,
    @Param('userId') userId: string,
  ) {
    const decoded = this.getUser(authHeader);
    if (decoded.role !== 'ADMIN') throw new ForbiddenException('Admin only');
    return this.authService.removeUser(decoded.organizationId, decoded.userId, userId);
  }
}
