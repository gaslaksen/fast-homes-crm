import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';
import { IS_PUBLIC_KEY, ORG_OPTIONAL_KEY } from './public.decorator';

export interface AuthUser {
  userId: string;
  email?: string;
  role?: string;
  organizationId?: string | null;
}

/**
 * The token a request carries: the Authorization header, or for a GET only,
 * a `token` query parameter. The query form exists because an <audio> element,
 * expo-av and EventSource cannot set headers, and the call recording player
 * and the comp curation stream load that way.
 */
export function tokenFromRequest(req: any): string | null {
  const header = req?.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    if (token) return token;
  }
  const query = req?.query?.token;
  if (req?.method === 'GET' && typeof query === 'string' && query.trim()) return query.trim();
  return null;
}

/**
 * Every route needs a signed, unexpired token unless it is marked @Public().
 *
 * Before this, most controllers read the caller with jwt.decode, which never
 * checks the signature, and treated a missing token as "no org filter". A
 * request with no token, or a hand-made one, could read and change every lead.
 * Registered globally in AppModule, so a new controller is protected by
 * default and has to opt out on purpose.
 *
 * The verified payload is put on req.user. Controllers that still decode the
 * header themselves now decode a token this guard has already verified.
 */
/** How long a user's standing is trusted before the guard reads it again. */
export const MEMBER_CHECK_MS = 30_000;

interface Standing {
  at: number;
  /** Null when the user is gone or removed from the team. */
  organizationId: string | null;
  active: boolean;
  role: string | null;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly logger = new Logger(JwtAuthGuard.name);
  private standing = new Map<string, Standing>();

  constructor(
    private reflector: Reflector,
    private config: ConfigService,
    /**
     * Reads the user behind a token. A token lasts 30 days and used to be
     * trusted on its own, so a teammate removed or moved stayed signed in
     * until it ran out. Optional only so specs can build the guard bare.
     */
    @Optional() private prisma?: PrismaService,
  ) {}

  /**
   * The user's standing now, cached for MEMBER_CHECK_MS. A lookup failure
   * lets the request through on the token alone: the database being down
   * must not sign everybody out, and nothing works without it anyway.
   */
  private async standingOf(userId: string): Promise<Standing | null> {
    if (!this.prisma) return null;
    const hit = this.standing.get(userId);
    if (hit && Date.now() - hit.at < MEMBER_CHECK_MS) return hit;
    try {
      const u = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { organizationId: true, deactivatedAt: true, role: true },
      });
      const s: Standing = {
        at: Date.now(),
        organizationId: u?.organizationId ?? null,
        active: !!u && !u.deactivatedAt,
        role: u?.role ?? null,
      };
      this.standing.set(userId, s);
      if (this.standing.size > 5000) this.standing.clear();
      return s;
    } catch (err: any) {
      this.logger.warn(`Could not check user ${userId}, trusting the token: ${err?.message || err}`);
      return null;
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;

    const req = context.switchToHttp().getRequest();
    const token = tokenFromRequest(req);
    if (!token) throw new UnauthorizedException('Sign in required');

    let payload: any;
    try {
      payload = jwt.verify(token, this.config.get<string>('JWT_SECRET') || 'dev-secret-key');
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
    if (!payload || typeof payload !== 'object' || !payload.userId) {
      throw new UnauthorizedException('Invalid token');
    }
    if (!payload.organizationId && !this.reflector.getAllAndOverride<boolean>(ORG_OPTIONAL_KEY, targets)) {
      throw new ForbiddenException('This account is not part of an organization');
    }

    // Still on the team, and still in the account the token names.
    const now = await this.standingOf(payload.userId);
    if (now) {
      if (!now.active) throw new UnauthorizedException('This account was removed from the team');
      if (payload.organizationId && now.organizationId !== payload.organizationId) {
        throw new UnauthorizedException('Sign in again');
      }
      // The role as it is now, not as it was when the token was issued.
      if (now.role) payload.role = now.role;
    }

    req.user = payload as AuthUser;
    return true;
  }
}
