import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export type AuditArea =
  | 'settings'
  | 'company'
  | 'team'
  | 'campaign'
  | 'leads'
  | 'surplus'
  | 'foreclosures'
  | 'probate'
  | 'tax_sales'
  | 'opt_out'
  | 'sign_in';

export const AUDIT_AREA_LABEL: Record<AuditArea, string> = {
  settings: 'Settings',
  company: 'Companies',
  team: 'Team',
  campaign: 'Drip campaigns',
  leads: 'Leads',
  surplus: 'Surplus',
  foreclosures: 'Foreclosures',
  probate: 'Probate',
  tax_sales: 'Tax Sales',
  opt_out: 'Opt-outs',
  sign_in: 'Sign-ins',
};

export interface AuditEntry {
  organizationId?: string | null;
  actorUserId?: string | null;
  /** Filled from the user when omitted. */
  actorName?: string | null;
  action: string;
  area: AuditArea;
  targetType?: string | null;
  targetId?: string | null;
  targetLabel?: string | null;
  summary: string;
  before?: unknown;
  after?: unknown;
  details?: unknown;
}

/** Secrets never go into the log, whatever a route returned. */
const SECRET_KEYS = /password|token|secret|apikey|api_key|authorization/i;

/** A value safe and small enough to store: secrets blanked, long text cut. */
export function scrub(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (depth > 5) return '[nested]';
  if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}...` : value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEYS.test(k) ? '[hidden]' : scrub(v, depth + 1);
  }
  return out;
}

/**
 * The account's audit log: who changed what, and when, kept forever.
 *
 * record() never throws. An audit write that fails is logged and dropped,
 * because the change the person asked for has already happened and must not
 * be reported as a failure on account of the log.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);
  private names = new Map<string, { at: number; name: string | null }>();

  constructor(private prisma: PrismaService) {}

  /** A user's display name, cached for ten minutes. */
  async nameOf(userId?: string | null): Promise<string | null> {
    if (!userId) return null;
    const hit = this.names.get(userId);
    if (hit && Date.now() - hit.at < 600_000) return hit.name;
    try {
      const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true, email: true } });
      const name = u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email : null;
      this.names.set(userId, { at: Date.now(), name });
      return name;
    } catch {
      return null;
    }
  }

  async record(e: AuditEntry): Promise<void> {
    try {
      await this.prisma.auditEvent.create({
        data: {
          organizationId: e.organizationId ?? null,
          actorUserId: e.actorUserId ?? null,
          actorName: e.actorName ?? (await this.nameOf(e.actorUserId)),
          action: e.action,
          area: e.area,
          targetType: e.targetType ?? null,
          targetId: e.targetId ?? null,
          targetLabel: e.targetLabel ? String(e.targetLabel).slice(0, 300) : null,
          summary: String(e.summary).slice(0, 1000),
          before: (scrub(e.before) ?? undefined) as any,
          after: (scrub(e.after) ?? undefined) as any,
          details: (scrub(e.details) ?? undefined) as any,
        },
      });
    } catch (err: any) {
      this.logger.warn(`Audit entry ${e.action} not written: ${err?.message || err}`);
    }
  }

  /** The Activity log page: newest first, 50 at a time, older ones by cursor. */
  async list(
    organizationId: string,
    q: { area?: string; userId?: string; search?: string; before?: string; limit?: number } = {},
  ) {
    const take = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const where: any = { organizationId };
    if (q.area) where.area = q.area;
    if (q.userId) where.actorUserId = q.userId;
    if (q.search?.trim()) {
      const s = q.search.trim();
      where.OR = [
        { summary: { contains: s, mode: 'insensitive' } },
        { targetLabel: { contains: s, mode: 'insensitive' } },
        { actorName: { contains: s, mode: 'insensitive' } },
      ];
    }
    if (q.before) {
      const d = new Date(q.before);
      if (!isNaN(d.getTime())) where.createdAt = { lt: d };
    }
    const rows = await this.prisma.auditEvent.findMany({ where, orderBy: { createdAt: 'desc' }, take: take + 1 });
    const more = rows.length > take;
    const page = rows.slice(0, take);
    return { events: page, next: more ? page[page.length - 1].createdAt.toISOString() : null };
  }
}
