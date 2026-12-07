import { CampaignEnrollmentService } from './campaign-enrollment.service';
import { CampaignExecutionService } from './campaign-execution.service';

/**
 * The email drip backlog (2026-12-02): 465 Relative Email rows showed a Next
 * Send in the past with no word on why. They were waiting on the 90-a-day
 * email limit, but nothing on the row said so, the sender picked rows in no
 * order, every waiting row came due in the same minute, and the only per-row
 * controls were Pause and Remove.
 */

const NOW = new Date('2026-12-02T19:00:00Z');

function enrollment(over: any = {}) {
  return {
    id: 'enr1',
    leadId: 'lead1',
    heirId: null,
    status: 'ACTIVE',
    currentStepOrder: 0,
    nextSendAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    enrolledAt: new Date('2026-12-01T15:00:00Z'),
    lastContactAt: null,
    attemptsFrom: null,
    campaign: {
      name: 'Relative Email',
      isActive: true,
      steps: [
        { id: 's1', stepOrder: 1, channel: 'EMAIL', subject: 'Hi', body: 'Hi', isActive: true, delayDays: 0, delayHours: 0 },
        { id: 's2', stepOrder: 2, channel: 'EMAIL', subject: 'Hi', body: 'Again', isActive: true, delayDays: 3, delayHours: 0 },
      ],
    },
    lead: { id: 'lead1', status: 'NEW', source: 'SURPLUS', organizationId: 'org1', sendsHeldAt: null },
    heir: null,
    ...over,
  };
}

function rowStore(row: any) {
  const logs: any[] = [];
  const prisma: any = {
    campaignEnrollment: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => ({ ...row })),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const a = where.nextSendAt?.getTime?.() ?? where.nextSendAt;
        const b = row.nextSendAt?.getTime?.() ?? row.nextSendAt;
        if (a !== b) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
    },
    campaignMessageLog: {
      count: jest.fn(async () => logs.filter((l) => l.status === 'FAILED').length),
      create: jest.fn(async ({ data }: any) => logs.push(data)),
    },
    organization: { findUnique: jest.fn(async () => null) },
    activity: { create: jest.fn(async () => ({})) },
  };
  return { prisma, row, logs };
}

const exec = (prisma: any, config: any = { get: () => undefined }) =>
  new CampaignExecutionService(prisma, config, {} as any, {} as any, {} as any);

afterEach(() => jest.useRealTimers());

describe('which rows the sender takes', () => {
  it('takes the longest overdue first', async () => {
    const { prisma } = rowStore(enrollment());
    await exec(prisma).processScheduledMessages();
    expect(prisma.campaignEnrollment.findMany.mock.calls[0][0].orderBy).toEqual([{ nextSendAt: 'asc' }, { id: 'asc' }]);
  });
});

describe('why a row is waiting', () => {
  it('says so when the email limit holds it back', async () => {
    const { prisma, row } = rowStore(enrollment());
    const svc = exec(prisma);
    (svc as any).dispatch = jest.fn().mockResolvedValue({
      kind: 'DEFERRED', reason: 'email daily limit reached (90/90 in the last day)', retryAt: new Date(Date.now() + 3600e3),
    });
    await svc.executeStep(row);
    expect(row.waitReason).toBe('Waiting: email daily limit reached (90/90 in the last day)');
  });

  it('says which try failed, and why it paused after the fifth', async () => {
    const { prisma, row } = rowStore(enrollment());
    const svc = exec(prisma);
    (svc as any).dispatch = jest.fn().mockResolvedValue({ kind: 'RETRY', reason: 'Mailgun 500' });
    await svc.executeStep(row);
    expect(row.waitReason).toBe('Last try failed (1 of 5): Mailgun 500');
    for (let i = 0; i < 4; i++) await svc.executeStep(row);
    expect(row.status).toBe('PAUSED');
    expect(row.waitReason).toBe('Paused after 5 failed tries: Mailgun 500');
  });

  it('clears the reason once the step goes out', async () => {
    const { prisma, row } = rowStore(enrollment({ waitReason: 'Waiting: email daily limit reached' }));
    const svc = exec(prisma);
    (svc as any).dispatch = jest.fn().mockResolvedValue({ kind: 'SENT', externalId: 'mg1' });
    await svc.executeStep(row);
    expect(row.waitReason).toBeNull();
    expect(row.currentStepOrder).toBe(1);
  });

  it('counts only failures since the row was brought back', async () => {
    const { prisma, row } = rowStore(enrollment({ attemptsFrom: NOW }));
    const svc = exec(prisma);
    (svc as any).dispatch = jest.fn().mockResolvedValue({ kind: 'RETRY', reason: 'x' });
    await svc.executeStep(row);
    expect(prisma.campaignMessageLog.count.mock.calls[0][0].where.sentAt).toEqual({ gte: NOW });
  });
});

describe('email limit in a full run', () => {
  function throttled() {
    const prisma: any = {
      email: {
        count: jest.fn(async () => 90),
        findFirst: jest.fn(async () => ({ sentAt: new Date(Date.now() - 20 * 3600e3) })),
      },
    };
    const config = { get: (k: string) => (k === 'EMAIL_DAILY_LIMIT' ? '90' : undefined) };
    return { prisma, svc: exec(prisma, config) };
  }

  it('looks the limit up once per run, not twice for every row', async () => {
    const { prisma, svc } = throttled();
    await (svc as any).emailThrottle();
    await (svc as any).emailThrottle();
    await (svc as any).emailThrottle();
    expect(prisma.email.count).toHaveBeenCalledTimes(1);
  });

  it('spreads waiting rows out instead of all due in one minute', async () => {
    const { svc } = throttled();
    const times = new Set<number>();
    for (const id of ['cmx3ng0yz1alp', 'cmx3ngma01ame', 'cmx3ngr8h1amq', 'cmx3ngv9l1amy', 'cmx3nhhfb1anv']) {
      const e = enrollment({ id, heir: null });
      // Straight to the email branch: lead with an address, nothing held.
      (svc as any).prisma.surplusDetail = { findUnique: jest.fn(async () => null) };
      (svc as any).prisma.lead = {
        findUnique: jest.fn(async () => ({ sendsHeldAt: null, doNotContact: false, sellerEmail: 'a@b.co', emails: [] })),
      };
      const out = await (svc as any).dispatch(e, e.lead, e.campaign.steps[0], 'Hi', 'Hi');
      expect(out.kind).toBe('DEFERRED');
      times.add(out.retryAt.getTime());
    }
    expect(times.size).toBeGreaterThan(1);
  });
});

describe('Send now and Retry', () => {
  function svcFor(row: any) {
    const store = rowStore(row);
    const execution = exec(store.prisma);
    const runNow = jest.spyOn(execution, 'runNow').mockImplementation(async () => {
      // Pretend the step went out.
      store.row.currentStepOrder += 1;
    });
    return { ...store, service: new CampaignEnrollmentService(store.prisma, execution), runNow };
  }

  it('retries a paused row with five fresh tries and runs it at once', async () => {
    const { service, row, runNow } = svcFor(enrollment({ status: 'PAUSED', nextSendAt: null, waitReason: 'Paused after 5 failed tries: x' }));
    const res = await service.sendNow('enr1');
    expect(runNow).toHaveBeenCalledWith('enr1');
    expect(row.status).toBe('ACTIVE');
    expect(row.attemptsFrom).toBeInstanceOf(Date);
    expect(res.sent).toBe(true);
  });

  it('says when the step moved on without sending, e.g. no relative version', async () => {
    const { service, prisma } = svcFor(enrollment());
    prisma.campaignMessageLog = {
      ...(prisma.campaignMessageLog || {}),
      findFirst: jest.fn(async () => ({ status: 'SKIPPED', messageBody: 'Skipped: this step has no relative version.' })),
    };
    const res = await service.sendNow('enr1');
    expect(res.sent).toBe(false);
    expect(res.skipped).toBe('Skipped: this step has no relative version.');
  });

  it('reports back when the row could not go yet', async () => {
    const { service, row, runNow } = svcFor(enrollment());
    runNow.mockImplementation(async () => {
      row.waitReason = 'Waiting: email daily limit reached (90/90 in the last day)';
    });
    const res = await service.sendNow('enr1');
    expect(res.sent).toBe(false);
    expect(res.waitReason).toMatch(/daily limit/);
  });

  it.each([
    ['a finished row', { status: 'COMPLETED' }, /nothing to send/],
    ['a switched-off campaign', { campaign: { ...enrollment().campaign, isActive: false } }, /switched off/],
    ['a lead with sends stopped', { lead: { ...enrollment().lead, sendsHeldAt: NOW } }, /stopped/],
    ['a Dead lead', { lead: { ...enrollment().lead, status: 'DEAD' } }, /Dead/],
  ])('refuses %s', async (_label, over, message) => {
    const { service, runNow } = svcFor(enrollment(over));
    await expect(service.sendNow('enr1')).rejects.toThrow(message as RegExp);
    expect(runNow).not.toHaveBeenCalled();
  });

  it('keeps an hour between sends, so two clicks cannot send two steps', async () => {
    const { service, runNow } = svcFor(enrollment({ lastContactAt: new Date(Date.now() - 10 * 60 * 1000) }));
    await expect(service.sendNow('enr1')).rejects.toThrow(/under an hour ago\. The next can go in 50 minutes/);
    expect(runNow).not.toHaveBeenCalled();
  });

  it('allows it once the hour has passed', async () => {
    const { service, runNow } = svcFor(enrollment({ lastContactAt: new Date(Date.now() - 61 * 60 * 1000) }));
    await service.sendNow('enr1');
    expect(runNow).toHaveBeenCalled();
  });

  it('gives a resumed row fresh tries too', async () => {
    const { service, row } = svcFor(enrollment({ status: 'PAUSED', nextSendAt: null }));
    await service.resumeEnrollment('enr1');
    expect(row.attemptsFrom).toBeInstanceOf(Date);
    expect(row.waitReason).toBeNull();
  });
});
