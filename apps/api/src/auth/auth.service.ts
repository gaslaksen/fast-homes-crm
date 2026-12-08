import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { MailerService } from '../mailer/mailer.service';
import * as bcrypt from 'bcrypt';
import * as jwt from 'jsonwebtoken';
import * as crypto from 'crypto';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private mailer: MailerService,
  ) {}

  private get jwtSecret() {
    return this.config.get('JWT_SECRET') || 'dev-secret-key';
  }

  private signToken(user: { id: string; email: string; role: string; organizationId?: string | null }) {
    return jwt.sign(
      { userId: user.id, email: user.email, role: user.role, organizationId: user.organizationId },
      this.jwtSecret,
      { expiresIn: '30d' },
    );
  }

  private userShape(user: any) {
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      avatarUrl: user.avatarUrl || null,
      organizationId: user.organizationId,
      organization: user.organization
        ? { id: user.organization.id, name: user.organization.name, plan: user.organization.plan }
        : null,
    };
  }

  /** Who an email belongs to, for the sign-in audit entry. Null when nobody. */
  async accountOfEmail(email: string): Promise<{ id: string; organizationId: string | null; name: string } | null> {
    const u = await this.prisma.user
      .findUnique({ where: { email: String(email || '').toLowerCase().trim() }, select: { id: true, organizationId: true, firstName: true, lastName: true, email: true } })
      .catch(() => null);
    return u ? { id: u.id, organizationId: u.organizationId, name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email } : null;
  }

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      include: { organization: true },
    });

    if (!user) throw new Error('Invalid credentials');

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) throw new Error('Invalid credentials');
    // Said only after the password matched, so it reveals nothing to a guesser.
    if (user.deactivatedAt) throw new Error('This account was removed from the team. Ask an admin to invite you again.');

    return { token: this.signToken(user), user: this.userShape(user) };
  }

  async verifyToken(token: string) {
    try {
      const decoded = jwt.verify(token, this.jwtSecret) as any;
      const user = await this.prisma.user.findUnique({
        where: { id: decoded.userId },
        include: { organization: true },
      });
      if (!user) throw new Error('User not found');
      return this.userShape(user);
    } catch {
      throw new Error('Invalid token');
    }
  }

  // ── Admin: invite a new team member to an org ────────────────────────────
  async inviteUser(data: {
    email: string;
    firstName: string;
    lastName: string;
    role: string;
    organizationId: string;
    tempPassword: string;
  }) {
    const org = await this.prisma.organization.findUnique({ where: { id: data.organizationId } });
    if (!org) throw new Error('Organization not found');

    // Removed people do not count against the plan.
    const memberCount = await this.prisma.user.count({ where: { organizationId: data.organizationId, deactivatedAt: null } });
    if (memberCount >= org.maxUsers) throw new Error(`Plan limit reached (${org.maxUsers} users). Upgrade to add more.`);

    const existing = await this.prisma.user.findUnique({ where: { email: data.email.toLowerCase().trim() } });
    // Somebody removed from this team, invited back: the same person, so the
    // same row, keeping their history, with the new password and role.
    if (existing && existing.deactivatedAt && existing.organizationId === data.organizationId) {
      const back = await this.prisma.user.update({
        where: { id: existing.id },
        data: {
          deactivatedAt: null,
          password: await bcrypt.hash(data.tempPassword, 10),
          firstName: data.firstName || existing.firstName,
          lastName: data.lastName || existing.lastName,
          role: data.role || existing.role,
        },
        include: { organization: true },
      });
      return { user: this.userShape(back) };
    }
    if (existing) throw new Error('Email already registered');

    // A new teammate sees every company in the account, the same as everyone
    // who was here before companies existed.
    const brands = await this.prisma.brand.findMany({
      where: { organizationId: data.organizationId },
      select: { id: true },
    });

    const hashedPassword = await bcrypt.hash(data.tempPassword, 10);
    const user = await this.prisma.user.create({
      data: {
        email: data.email.toLowerCase().trim(),
        password: hashedPassword,
        firstName: data.firstName,
        lastName: data.lastName,
        role: data.role || 'AGENT',
        organizationId: data.organizationId,
        brands: { create: brands.map((b) => ({ brandId: b.id })) },
      },
      include: { organization: true },
    });

    return { user: this.userShape(user) };
  }

  // ── List users in the same org ───────────────────────────────────────────
  async getOrgUsers(organizationId: string) {
    return this.prisma.user.findMany({
      where: { organizationId, deactivatedAt: null },
      select: {
        id: true, email: true, firstName: true, lastName: true,
        role: true, phone: true, title: true, avatarUrl: true, createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  // ── Admin: update a team member's details ────────────────────────────────
  async updateTeamMember(
    actorId: string,
    actorRole: string,
    organizationId: string,
    targetUserId: string,
    data: { firstName?: string; lastName?: string; phone?: string; title?: string; role?: string },
  ) {
    // Verify target belongs to same org
    const target = await this.prisma.user.findUnique({ where: { id: targetUserId } });
    if (!target || target.organizationId !== organizationId) throw new Error('User not found');
    // Only admins can change roles; non-admins can only edit their own profile
    if (actorRole !== 'ADMIN' && actorId !== targetUserId) throw new Error('Forbidden');
    // Only admins can change roles
    const updateData: any = {};
    if (data.firstName !== undefined) updateData.firstName = data.firstName;
    if (data.lastName  !== undefined) updateData.lastName  = data.lastName;
    if (data.phone     !== undefined) updateData.phone     = data.phone || null;
    if (data.title     !== undefined) updateData.title     = data.title || null;
    if (data.role      !== undefined && actorRole === 'ADMIN') updateData.role = data.role;
    const updated = await this.prisma.user.update({
      where: { id: targetUserId },
      data: updateData,
      select: { id: true, email: true, firstName: true, lastName: true, role: true, phone: true, title: true },
    });
    return updated;
  }

  // ── Change own password ──────────────────────────────────────────────────
  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new Error('User not found');
    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) throw new Error('Current password is incorrect');
    const hashed = await bcrypt.hash(newPassword, 10);
    await this.prisma.user.update({ where: { id: userId }, data: { password: hashed } });
    return { success: true };
  }

  // ── Admin: reset a user's password ──────────────────────────────────────
  /**
   * Remove a teammate: they cannot sign in, and the auth guard refuses their
   * token within 30 seconds. Their notes, calls and history keep their name.
   * Inviting the same email again brings them back. It used to report
   * success and change nothing.
   */
  async removeUser(organizationId: string | null | undefined, actorId: string, userId: string) {
    if (actorId === userId) throw new ForbiddenException('You cannot remove yourself.');
    const target = await this.prisma.user.findUnique({ where: { id: userId }, select: { organizationId: true, deactivatedAt: true } });
    if (!organizationId || !target || target.organizationId !== organizationId) {
      throw new NotFoundException('User not found');
    }
    if (!target.deactivatedAt) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { deactivatedAt: new Date(), passwordResetToken: null, passwordResetExpires: null },
      });
    }
    return { success: true };
  }

  async resetPassword(organizationId: string | null | undefined, userId: string, newPassword: string) {
    // Only a teammate in the admin's own account. This was unchecked, so an
    // admin could reset anyone's password, in any account.
    const target = await this.prisma.user.findUnique({ where: { id: userId }, select: { organizationId: true } });
    if (!organizationId || !target || target.organizationId !== organizationId) {
      throw new NotFoundException('User not found');
    }
    const hashed = await bcrypt.hash(newPassword, 10);
    await this.prisma.user.update({ where: { id: userId }, data: { password: hashed } });
    return { success: true };
  }

  // ── Forgot password (self-service) ───────────────────────────────────────
  async forgotPassword(email: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
    });
    // Always return success to prevent user enumeration. A removed person
    // gets no reset link: a new password would not let them in anyway.
    if (!user || user.deactivatedAt) return { success: true };

    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 3600000); // 1 hour

    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordResetToken: token, passwordResetExpires: expires },
    });

    try {
      await this.mailer.sendPasswordResetEmail(user.email, token, user.firstName);
    } catch (err) {
      console.error('Failed to send password reset email:', err);
    }

    return { success: true };
  }

  // ── Reset password with token ──────────────────────────────────────────
  async resetPasswordWithToken(token: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({
      where: { passwordResetToken: token },
    });
    if (!user || !user.passwordResetExpires || user.passwordResetExpires < new Date()) {
      throw new Error('Invalid or expired reset link');
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await this.prisma.user.update({
      where: { id: user.id },
      data: { password: hashed, passwordResetToken: null, passwordResetExpires: null },
    });
    return { success: true };
  }

  // ── Update organization name (business branding) ─────────────────────────
  async updateOrganization(organizationId: string, name: string) {
    const org = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { name },
    });
    return { id: org.id, name: org.name, plan: org.plan };
  }
}
