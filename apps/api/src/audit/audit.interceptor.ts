import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, from } from 'rxjs';
import { mergeMap, tap } from 'rxjs/operators';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from './audit.service';
import { AUDIT_KEY, AuditContext, AuditSpec } from './audited.decorator';

/**
 * Records every @Audited route after it succeeds: who, what, the before and
 * after snapshot, and the names of the leads it touched. Routes without the
 * tag pass straight through. Nothing here can fail the request: a snapshot
 * or a write that goes wrong is logged and the response goes out as normal.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(
    private reflector: Reflector,
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const spec = this.reflector.get<AuditSpec | undefined>(AUDIT_KEY, context.getHandler());
    if (!spec || context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();

    const prepare = async () => {
      const ctx: Partial<AuditContext> = { req, body: req.body || {}, params: req.params || {}, leads: [] };
      try {
        if (spec.load) ctx.before = await spec.load(this.prisma, req);
        const ids = spec.leadIds ? spec.leadIds(req).slice(0, 200) : [];
        if (ids.length) {
          const rows = await this.prisma.lead.findMany({
            where: { id: { in: ids } },
            select: { id: true, sellerFirstName: true, sellerLastName: true, propertyAddress: true },
          });
          ctx.leads = rows.map((r) => ({
            id: r.id,
            label: [`${r.sellerFirstName || ''} ${r.sellerLastName || ''}`.trim(), r.propertyAddress].filter(Boolean).join(', ') || r.id,
          }));
        }
      } catch (err: any) {
        this.logger.warn(`Audit snapshot for ${spec.action} failed: ${err?.message || err}`);
      }
      return ctx;
    };

    return from(prepare()).pipe(
      mergeMap((ctx) =>
        next.handle().pipe(
          tap((result) => {
            void this.finish(spec, { ...(ctx as AuditContext), result });
          }),
        ),
      ),
    );
  }

  private async finish(spec: AuditSpec, ctx: AuditContext) {
    try {
      if (spec.load) ctx.after = await spec.load(this.prisma, ctx.req);
      const target = spec.target?.(ctx) || null;
      const user = ctx.req?.user || {};
      await this.audit.record({
        organizationId: user.organizationId ?? null,
        actorUserId: user.userId ?? null,
        action: spec.action,
        area: spec.area,
        targetType: target?.type ?? null,
        targetId: target?.id ?? null,
        targetLabel: target?.label ?? null,
        summary: spec.summary(ctx),
        before: spec.load ? ctx.before : undefined,
        after: spec.load ? ctx.after : undefined,
        details: ctx.leads.length ? { leads: ctx.leads } : undefined,
      });
    } catch (err: any) {
      this.logger.warn(`Audit entry for ${spec.action} failed: ${err?.message || err}`);
    }
  }
}
