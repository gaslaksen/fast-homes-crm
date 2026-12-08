import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuditInterceptor } from './audit.interceptor';
import { AuditService, scrub } from './audit.service';
import { AUDIT_KEY, AuditSpec, count, idsFromBody } from './audited.decorator';
import { OptOutService } from '../opt-out/opt-out.service';

/** The audit log: what it keeps, and that it never gets in the way. */
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('scrub', () => {
  it('blanks secrets and cuts long text', () => {
    expect(scrub({ password: 'x', newPassword: 'y', apiKey: 'k', name: 'Acme' })).toEqual({
      password: '[hidden]',
      newPassword: '[hidden]',
      apiKey: '[hidden]',
      name: 'Acme',
    });
    expect((scrub('a'.repeat(3000)) as string).length).toBeLessThan(2100);
  });
});

describe('AuditService.record', () => {
  it('never throws when the write fails', async () => {
    const svc = new AuditService({ auditEvent: { create: jest.fn(async () => { throw new Error('db'); }) }, user: { findUnique: jest.fn(async () => null) } } as any);
    await expect(svc.record({ action: 'x', area: 'settings', summary: 'x' })).resolves.toBeUndefined();
  });

  it('keeps the actor name as text', async () => {
    const create = jest.fn(async () => ({}));
    const svc = new AuditService({ auditEvent: { create }, user: { findUnique: jest.fn(async () => ({ firstName: 'Ian', lastName: 'B', email: 'i@x.com' })) } } as any);
    await svc.record({ organizationId: 'o1', actorUserId: 'u1', action: 'x', area: 'team', summary: 'x' });
    expect((create.mock.calls[0] as any)[0].data).toMatchObject({ actorName: 'Ian B', organizationId: 'o1' });
  });
});

describe('AuditInterceptor', () => {
  function run(spec: AuditSpec, handle: () => any, req: any, prisma: any = {}) {
    const handler = () => undefined;
    Reflect.defineMetadata(AUDIT_KEY, spec, handler);
    const record = jest.fn(async () => undefined);
    const ic = new AuditInterceptor(new Reflector(), prisma, { record } as any);
    const ctx: any = { getHandler: () => handler, getType: () => 'http', switchToHttp: () => ({ getRequest: () => req }) };
    return { out: lastValueFrom(ic.intercept(ctx, { handle } as any)), record };
  }
  const user = { userId: 'u1', organizationId: 'o1' };

  it('records a bulk delete with the lead names read before they were deleted', async () => {
    const prisma = {
      lead: { findMany: jest.fn(async () => [{ id: 'l1', sellerFirstName: 'Mary', sellerLastName: 'Jones', propertyAddress: '12 Oak St' }]) },
    };
    const spec: AuditSpec = {
      action: 'leads.bulk_delete',
      area: 'leads',
      leadIds: idsFromBody,
      summary: (c) => `${count(idsFromBody(c.req).length, 'lead')} deleted`,
    };
    const { out, record } = run(spec, () => of({ deleted: 1 }), { user, body: { ids: ['l1'] }, params: {} }, prisma);
    await out;
    await flush();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'o1',
        actorUserId: 'u1',
        action: 'leads.bulk_delete',
        summary: '1 lead deleted',
        details: { leads: [{ id: 'l1', label: 'Mary Jones, 12 Oak St' }] },
      }),
    );
  });

  it('keeps the before and after of a settings change', async () => {
    let value = 'old';
    const spec: AuditSpec = { action: 'x.update', area: 'settings', load: async () => ({ v: value }), summary: () => 'changed' };
    const { out, record } = run(spec, () => { value = 'new'; return of({}); }, { user, body: {}, params: {} });
    await out;
    await flush();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ before: { v: 'old' }, after: { v: 'new' } }));
  });

  it('records nothing when the route fails', async () => {
    const spec: AuditSpec = { action: 'x', area: 'settings', summary: () => 'x' };
    const { out, record } = run(spec, () => throwError(() => new Error('nope')), { user, body: {}, params: {} });
    await expect(out).rejects.toThrow('nope');
    await flush();
    expect(record).not.toHaveBeenCalled();
  });

  it('lets an untagged route straight through', async () => {
    const handler = () => undefined;
    const ic = new AuditInterceptor(new Reflector(), {} as any, { record: jest.fn() } as any);
    const ctx: any = { getHandler: () => handler, getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({}) }) };
    await expect(lastValueFrom(ic.intercept(ctx, { handle: () => of('ok') } as any))).resolves.toBe('ok');
  });
});

describe('opt-outs on the audit log', () => {
  it('records a STOP with the lead, which outlives the lead\'s own history', async () => {
    const record = jest.fn(async () => undefined);
    const prisma: any = {
      activity: { create: jest.fn(async () => ({})) },
      lead: { findUnique: jest.fn(async () => ({ organizationId: 'o1', sellerFirstName: 'Mary', sellerLastName: 'Jones', propertyAddress: '12 Oak St' })) },
    };
    const svc: any = new OptOutService(prisma, { record } as any);
    await svc.log('l1', 'OPTED_OUT', 'Opted out by text (STOP)', { userId: null }, { source: 'text' });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'o1', area: 'opt_out', action: 'opt_out.set', targetLabel: 'Mary Jones, 12 Oak St', summary: 'Opted out by text (STOP)' }),
    );
  });
});
