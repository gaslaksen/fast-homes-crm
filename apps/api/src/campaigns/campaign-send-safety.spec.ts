import { CampaignExecutionService, RETRY_BACKOFF_MS } from './campaign-execution.service';
import { SendRefusedError } from '../messages/send-guard';

/**
 * Safety of the campaign sender after the Escoto loop (2026-12-02): a text
 * drip retried three numbers Twilio refuses, 3 attempts every 5 minutes for
 * 5 runs, and the second API replica re-claimed a row in the same run, so
 * one person got 6 copies a run.
 */

const T0 = new Date('2026-12-02T19:50:00Z');

function enrollment(over: any = {}) {
  return {
    id: 'enr1',
    leadId: 'lead1',
    heirId: null,
    currentStepOrder: 0,
    nextSendAt: T0,
    enrolledAt: new Date('2026-12-02T19:00:00Z'),
    lastContactAt: null,
    campaign: {
      steps: [
        { id: 's1', stepOrder: 1, channel: 'TEXT', body: 'Hi {{firstName}}', isActive: true, delayDays: 0, delayHours: 0 },
        { id: 's2', stepOrder: 2, channel: 'TEXT', body: 'Again', isActive: true, delayDays: 1, delayHours: 0 },
      ],
    },
    lead: { id: 'lead1', status: 'NEW', source: 'PROPERTY_LEADS', sellerFirstName: 'Alberto', organizationId: null },
    ...over,
  };
}

/** One shared row, so two services can play the two Railway replicas. */
function store(row: any) {
  const logs: any[] = [];
  const prisma: any = {
    campaignEnrollment: {
      findMany: jest.fn(async () => (row.status === 'ACTIVE' && row.nextSendAt && row.nextSendAt <= new Date() ? [{ ...row }] : [])),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const same = (where.nextSendAt?.getTime?.() ?? where.nextSendAt) === (row.nextSendAt?.getTime?.() ?? row.nextSendAt);
        if (where.id !== row.id || !same) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
    },
    campaignMessageLog: {
      count: jest.fn(async () => logs.filter((l) => l.status === 'FAILED').length),
      create: jest.fn(async ({ data }: any) => logs.push(data)),
    },
    organization: { findUnique: jest.fn() },
  };
  return { prisma, logs, row };
}

function service(prisma: any) {
  return new CampaignExecutionService(prisma, { get: () => undefined } as any, {} as any, {} as any, {} as any);
}

describe('cron query', () => {
  it('leaves out leads with automated sends stopped', async () => {
    const { prisma } = store(enrollment({ status: 'PAUSED' }));
    await service(prisma).processScheduledMessages();
    expect(prisma.campaignEnrollment.findMany.mock.calls[0][0].where.lead).toEqual({ sendsHeldAt: null });
  });
});

describe('retry race between replicas', () => {
  it('a failed send gets a new time, so the other replica cannot claim it again', async () => {
    const { prisma, row } = store({ ...enrollment(), status: 'ACTIVE' });
    const a = service(prisma);
    const b = service(prisma);
    const failing = jest.fn().mockResolvedValue({ kind: 'RETRY', reason: 'provider down' });
    (a as any).dispatch = failing;
    (b as any).dispatch = failing;

    // Both replicas read the row in the same tick, before either claims it.
    const seenByB = (await prisma.campaignEnrollment.findMany())[0];
    const before = Date.now();
    await a.processScheduledMessages();

    expect(row.nextSendAt.getTime()).toBeGreaterThanOrEqual(before + RETRY_BACKOFF_MS - 1000);
    // B's claim on the copy it read must now fail.
    const claim = await prisma.campaignEnrollment.updateMany({
      where: { id: seenByB.id, nextSendAt: seenByB.nextSendAt },
      data: { nextSendAt: null },
    });
    expect(claim.count).toBe(0);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('an unexpected error also puts the row back at a new time', async () => {
    const { prisma, row } = store({ ...enrollment(), status: 'ACTIVE' });
    const svc = service(prisma);
    (svc as any).executeStep = jest.fn().mockRejectedValue(new Error('boom'));
    await svc.processScheduledMessages();
    expect(row.nextSendAt.getTime()).toBeGreaterThan(T0.getTime() + RETRY_BACKOFF_MS);
  });
});

describe('refusals', () => {
  async function run(err: Error) {
    const { prisma, logs, row } = store({ ...enrollment(), status: 'ACTIVE' });
    const svc = service(prisma);
    const doSend = jest.fn().mockRejectedValue(err);
    const outcome = await (svc as any).sendWithRetry(row, row.campaign.steps[0], doSend);
    return { outcome, doSend, svc, prisma, logs, row };
  }

  it('does not retry a number that cannot be texted', async () => {
    const { outcome, doSend } = await run(new SendRefusedError('blocked', 'region not enabled'));
    expect(doSend).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ kind: 'STOPPED' });
  });

  it('skips a duplicate step without retrying', async () => {
    const { outcome, doSend } = await run(new SendRefusedError('duplicate', 'same text today'));
    expect(doSend).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ kind: 'SKIPPED' });
  });

  it('waits when sends were stopped a moment ago', async () => {
    const { outcome, doSend } = await run(new SendRefusedError('held', 'stopped'));
    expect(doSend).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('DEFERRED');
    expect(outcome.retryAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('pauses the enrollment at once on a blocked number, with one FAILED log row', async () => {
    const { prisma, logs, row } = store({ ...enrollment(), status: 'ACTIVE' });
    const svc = service(prisma);
    (svc as any).dispatch = jest.fn().mockResolvedValue({ kind: 'STOPPED', reason: 'region not enabled' });
    await svc.executeStep(row);
    expect(row.status).toBe('PAUSED');
    expect(row.nextSendAt).toBeNull();
    expect(logs).toEqual([expect.objectContaining({ status: 'FAILED', stepId: 's1' })]);
  });
});

describe('Stop all automated sends at dispatch', () => {
  it('defers instead of sending when the switch went on after the cron query', async () => {
    const { prisma, row } = store({ ...enrollment(), status: 'ACTIVE' });
    prisma.lead = { findUnique: jest.fn().mockResolvedValue({ sendsHeldAt: new Date() }) };
    const svc = service(prisma);
    const outcome = await (svc as any).dispatch(row, row.lead, row.campaign.steps[0], 'Hi', undefined);
    expect(outcome.kind).toBe('DEFERRED');
    expect(outcome.reason).toMatch(/stopped/);
  });
});
