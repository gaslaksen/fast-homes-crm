import { SendHoursService } from './send-hours.service';
import { CT, ET, PT } from './send-hours.util';
import { CampaignExecutionService } from '../campaigns/campaign-execution.service';
import { LeadsService } from '../leads/leads.service';

/**
 * Every automated sender respects 9 AM to 8 PM in the recipient's own time.
 */

function hoursFor({ lead = null as any, heir = null as any } = {}) {
  return new SendHoursService({
    lead: { findUnique: jest.fn(async () => lead) },
    surplusHeir: { findUnique: jest.fn(async () => heir) },
  } as any);
}

describe('SendHoursService.zonesFor', () => {
  it("goes by a claimant's mailing address, not the property", async () => {
    const svc = hoursFor({
      lead: {
        sellerPhone: '+19045550100',
        propertyState: 'FL',
        propertyZip: '32202',
        surplusDetail: { ownerMailingState: 'CA', ownerMailingZip: '90012' },
        foreclosureDetail: null,
      },
    });
    expect((await svc.zonesFor({ leadId: 'lead-1' })).sort()).toEqual([ET, PT].sort());
  });

  it("goes by a relative's own address and number", async () => {
    const svc = hoursFor({
      heir: { state: 'IL', zip: '60601', phone1: '3125550100', phone1Dnc: null },
    });
    expect(await svc.zonesFor({ leadId: 'lead-1', heirId: 'heir-1' })).toEqual([CT]);
  });

  it('falls back to the property for a seller', async () => {
    const svc = hoursFor({
      lead: { sellerPhone: '+19045550100', propertyState: 'FL', propertyZip: '32202', surplusDetail: null, foreclosureDetail: null },
    });
    expect(await svc.zonesFor({ leadId: 'lead-1' })).toEqual([ET]);
  });
});

describe('drip steps', () => {
  const lead = { id: 'lead-1', organizationId: 'org-1', source: 'SURPLUS', sellerPhone: '+19045550100', doNotContact: false };
  function build(now: string) {
    jest.useFakeTimers({ now: new Date(now) });
    const texts: any[] = [];
    const prisma: any = {
      surplusDetail: { findUnique: jest.fn(async () => ({ heldAt: null, holdReason: null })) },
      surplusHeir: { findUnique: jest.fn(async () => null) },
      lead: { findUnique: jest.fn(async () => ({ sendsHeldAt: null })) },
      message: { findFirst: jest.fn(async () => null) },
    };
    const messages = { sendMessage: jest.fn(async (...a: any[]) => { texts.push(a); return { id: 'm-1' }; }) };
    const sendHours = hoursFor({
      lead: { sellerPhone: '+19045550100', propertyState: 'FL', propertyZip: '32202', surplusDetail: { ownerMailingState: 'FL', ownerMailingZip: '32202' } },
    });
    const svc = new CampaignExecutionService(
      prisma, { get: () => undefined } as any, messages as any, { recordTouch: jest.fn() } as any, {} as any, sendHours,
    );
    return { svc, texts };
  }
  afterEach(() => jest.useRealTimers());
  const dispatch = (svc: any, step: any = { channel: 'TEXT' }) =>
    svc.dispatch({ id: 'enr-1', leadId: 'lead-1', heirId: null, toEmail: null, campaign: {} }, lead, step, 'Hello', undefined);

  it('holds a text due at 10 PM for the morning, keeping its step', async () => {
    const { svc, texts } = build('2026-12-03T03:00:00Z'); // 10 PM Eastern
    const out = await dispatch(svc);
    expect(out.kind).toBe('DEFERRED');
    expect(texts).toHaveLength(0);
    const minutes = (out.retryAt.getTime() - new Date('2026-12-03T14:00:00Z').getTime()) / 60_000;
    expect(minutes).toBeGreaterThanOrEqual(0); // not before 9 AM Eastern
    expect(minutes).toBeLessThan(60);
  });

  it('sends at 10 AM', async () => {
    const { svc, texts } = build('2026-12-02T15:00:00Z');
    expect((await dispatch(svc)).kind).toBe('SENT');
    expect(texts).toHaveLength(1);
  });

  it("honours a step's narrower window in the recipient's time", async () => {
    const { svc } = build('2026-12-02T15:00:00Z'); // 10 AM Eastern
    const out = await dispatch(svc, { channel: 'TEXT', sendWindowStart: '13:00', sendWindowEnd: '17:00' });
    expect(out.kind).toBe('DEFERRED');
  });

  it('plans the next step into daytime, after the hour gap', async () => {
    const { svc } = build('2026-12-02T15:00:00Z');
    const planned = await svc.planSendAt({ id: 'enr-1', leadId: 'lead-1' }, {}, new Date('2026-12-03T01:30:00Z')); // 8:30 PM
    expect(planned.getTime()).toBeGreaterThanOrEqual(new Date('2026-12-03T14:00:00Z').getTime());
    expect(planned.getTime()).toBeLessThan(new Date('2026-12-03T15:00:00Z').getTime());
  });
});

describe('the first text to a new lead', () => {
  function leads(prisma: any, messages: any) {
    const none = {} as any;
    return new LeadsService(prisma, none, messages, none, none, none, none, none, none, none, none, none, undefined, hoursFor({
      lead: { sellerPhone: '+19045550100', propertyState: 'FL', propertyZip: '32202', surplusDetail: null, foreclosureDetail: null },
    }));
  }
  afterEach(() => jest.useRealTimers());

  it('is written to the lead when it arrives at night, not put on a timer', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-03T03:00:00Z') });
    const prisma: any = {
      dripSettings: { findUnique: jest.fn(async () => ({ demoMode: false })) },
      lead: { update: jest.fn(async () => ({})) },
    };
    const messages = { sendInitialOutreach: jest.fn() };
    await (leads(prisma, messages) as any).scheduleInitialOutreach('lead-1');
    const due = prisma.lead.update.mock.calls[0][0].data.outreachDueAt as Date;
    expect(due.getTime()).toBeGreaterThanOrEqual(new Date('2026-12-03T14:00:00Z').getTime());
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(messages.sendInitialOutreach).not.toHaveBeenCalled();
  });

  it('is sent by the sweep once due, and only by the replica that claims it', async () => {
    const prisma: any = {
      lead: {
        findMany: jest.fn(async () => [
          { id: 'lead-1', outreachDueAt: new Date('2026-12-03T14:10:00Z') },
          { id: 'lead-2', outreachDueAt: new Date('2026-12-03T14:20:00Z') },
        ]),
        // The other replica already took lead-2.
        updateMany: jest.fn(async ({ where }: any) => ({ count: where.id === 'lead-1' ? 1 : 0 })),
      },
    };
    const messages = { sendInitialOutreach: jest.fn(async () => 'sent') };
    const out = await leads(prisma, messages).sendHeldOutreach(new Date('2026-12-03T14:30:00Z'));
    expect(out).toEqual({ due: 2, sent: 1 });
    expect(messages.sendInitialOutreach).toHaveBeenCalledTimes(1);
    expect(messages.sendInitialOutreach).toHaveBeenCalledWith('lead-1');
  });
});
