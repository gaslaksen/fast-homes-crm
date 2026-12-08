import { SetMetadata } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuditArea } from './audit.service';

export const AUDIT_KEY = 'dealcore:audit';

/** What a summary or target function is given. */
export interface AuditContext {
  req: any;
  body: any;
  params: Record<string, string>;
  /** What the route returned. */
  result: any;
  /** load() before the route ran, and after it. */
  before: any;
  after: any;
  /** The leads the request named, read before it ran: "Mary Jones, 12 Oak St". */
  leads: { id: string; label: string }[];
}

export interface AuditSpec {
  /** Dotted, for example "phone_number.update". */
  action: string;
  area: AuditArea;
  /** One plain sentence for the Activity log. */
  summary: (c: AuditContext) => string;
  /** The thing it was about. */
  target?: (c: AuditContext) => { type?: string; id?: string; label?: string } | null;
  /** A snapshot read before the route and again after it, for before and after. */
  load?: (prisma: PrismaService, req: any) => Promise<unknown>;
  /** The lead ids the request touches. Their names are read first, so a delete keeps them. */
  leadIds?: (req: any) => string[];
}

/**
 * Put a route on the audit log. The interceptor records it after the route
 * succeeds, with who did it; a route that throws records nothing.
 */
export const Audited = (spec: AuditSpec) => SetMetadata(AUDIT_KEY, spec);

/** The usual lead id lists: body.ids, body.leadIds, or :id. */
export const idsFromBody = (req: any): string[] => {
  const b = req?.body || {};
  const list = Array.isArray(b.ids) ? b.ids : Array.isArray(b.leadIds) ? b.leadIds : [];
  return list.filter((x: unknown) => typeof x === 'string');
};
export const idFromParam = (req: any): string[] => (req?.params?.id ? [String(req.params.id)] : []);

/** "3 leads" / "1 lead". */
export const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
