import { CampaignsService, BACKLOG_SPACING_MS } from './campaigns.service';
import { CampaignExecutionService } from './campaign-execution.service';

/**
 * What a campaign edit does to the people already enrolled: a wording-only
 * save moves nobody, an insert moves progress so nothing repeats, deleted
 * steps keep their send history, and switching a campaign back on spreads the
 * overdue sends out.
 */
function setup(opts: { isActive?: boolean; steps?: any[]; enrollments?: any[]; overdue?: any[] } = {}) {
  const stepUpdates: any[] = [];
  const stepCreates: any[] = [];
  const stepDeletes: any[] = [];
  const enrollmentUpdates: any[] = [];
  const spreads: any[] = [];
  const prisma: any = {
    campaign: {
      findFirst: jest.fn().mockResolvedValue({ id: 'camp_1', isActive: opts.isActive ?? true }),
      update: jest.fn(async ({ data }: any) => ({ id: 'camp_1', ...data })),
    },
    campaignStep: {
      findMany: jest.fn().mockResolvedValue(opts.steps ?? []),
      update: jest.fn(async (a: any) => stepUpdates.push(a)),
      create: jest.fn(async (a: any) => stepCreates.push(a)),
      deleteMany: jest.fn(async (a: any) => stepDeletes.push(a)),
    },
    campaignMessageLog: { deleteMany: jest.fn() },
    campaignRevision: {
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn(),
    },
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    campaignEnrollment: {
      findMany: jest.fn(async (args: any) => (args.where.nextSendAt ? opts.overdue ?? [] : opts.enrollments ?? [])),
      update: jest.fn(async (a: any) => enrollmentUpdates.push(a)),
      updateMany: jest.fn(async (a: any) => {
        spreads.push(a);
        return { count: 1 };
      }),
    },
  };
  prisma.$transaction = (fn: any) => fn(prisma);
  const svc = new CampaignsService(prisma);
  jest.spyOn(svc, 'getCampaignDetail').mockResolvedValue({ id: 'camp_1' } as any);
  return { svc, prisma, stepUpdates, stepCreates, stepDeletes, enrollmentUpdates, spreads };
}

const step = (id: string, stepOrder: number) => ({
  id,
  stepOrder,
  channel: 'TEXT',
  delayDays: stepOrder - 1,
  delayHours: 0,
  sendWindowStart: '09:00',
  sendWindowEnd: '18:00',
  body: `message ${id}`,
  isActive: true,
});
const SAVED = [step('a', 1), step('b', 2), step('c', 3)];

describe('campaign edit and the enrolled leads', () => {
  it('reports no schedule change for a wording-only save, so nobody is resynced', async () => {
    const { svc, enrollmentUpdates } = setup({ steps: SAVED });
    const res = await svc.updateCampaign('camp_1', { steps: SAVED.map((s) => ({ ...s, body: 'reworded' })) as any }, 'org1');

    expect(res.scheduleChanged).toBe(false);
    expect(enrollmentUpdates).toHaveLength(0);
  });

  it('moves enrolled leads past an inserted step instead of resending', async () => {
    const { svc, enrollmentUpdates, stepCreates } = setup({
      steps: SAVED,
      enrollments: [
        { id: 'e2', currentStepOrder: 2 },
        { id: 'e1', currentStepOrder: 1 },
      ],
    });
    const incoming = [SAVED[0], { stepOrder: 2, channel: 'TEXT', body: 'new' }, { ...SAVED[1], stepOrder: 3 }, { ...SAVED[2], stepOrder: 4 }];
    const res = await svc.updateCampaign('camp_1', { steps: incoming as any }, 'org1');

    expect(res.scheduleChanged).toBe(true);
    expect(stepCreates).toHaveLength(1);
    // e2 had a and b; b is now step 3. e1 had only a, which did not move.
    expect(enrollmentUpdates).toEqual([{ where: { id: 'e2' }, data: { currentStepOrder: 3 } }]);
  });

  it('deletes a removed step without deleting what it sent', async () => {
    const { svc, prisma, stepDeletes } = setup({ steps: SAVED });
    await svc.updateCampaign('camp_1', { steps: [SAVED[0], { ...SAVED[2], stepOrder: 2 }] as any }, 'org1');

    expect(stepDeletes).toEqual([{ where: { id: { in: ['b'] } } }]);
    expect(prisma.campaignMessageLog.deleteMany).not.toHaveBeenCalled();
  });

  it('only remaps enrollments that are still running', async () => {
    const { svc, prisma } = setup({ steps: SAVED });
    await svc.updateCampaign('camp_1', { steps: [SAVED[1], SAVED[2]].map((s, i) => ({ ...s, stepOrder: i + 1 })) as any }, 'org1');
    expect(prisma.campaignEnrollment.findMany.mock.calls[0][0].where).toEqual({
      campaignId: 'camp_1',
      status: { in: ['ACTIVE', 'PAUSED'] },
      currentStepOrder: { gt: 0 },
    });
  });
});

describe('switching a campaign back on', () => {
  const NOW = new Date('2026-12-01T15:00:00Z');

  it('spreads the overdue sends out, oldest first, instead of releasing them together', async () => {
    const overdue = [
      { id: 'old', nextSendAt: new Date('2026-11-20T15:00:00Z') },
      { id: 'mid', nextSendAt: new Date('2026-11-25T15:00:00Z') },
      { id: 'new', nextSendAt: new Date('2026-11-30T15:00:00Z') },
    ];
    const { svc, spreads, prisma } = setup({ overdue });
    const n = await svc.spreadBacklog('camp_1', NOW);

    expect(n).toBe(3);
    expect(prisma.campaignEnrollment.findMany.mock.calls[0][0].orderBy).toEqual([{ nextSendAt: 'asc' }, { id: 'asc' }]);
    expect(spreads.map((s) => [s.where.id, s.data.nextSendAt.getTime() - NOW.getTime()])).toEqual([
      ['old', BACKLOG_SPACING_MS],
      ['mid', 2 * BACKLOG_SPACING_MS],
      ['new', 3 * BACKLOG_SPACING_MS],
    ]);
    // Conditional on the time read, so a send the cron already claimed is left alone.
    expect(spreads[0].where.nextSendAt).toEqual(overdue[0].nextSendAt);
  });

  it('spreads when toggled from off to on, and not when it was already on', async () => {
    const off = setup({ isActive: false, overdue: [{ id: 'x', nextSendAt: new Date('2020-01-01') }] });
    await off.svc.toggleCampaign('camp_1', true, 'org1');
    expect(off.spreads).toHaveLength(1);

    const on = setup({ isActive: true, overdue: [{ id: 'x', nextSendAt: new Date('2020-01-01') }] });
    await on.svc.toggleCampaign('camp_1', true, 'org1');
    expect(on.spreads).toHaveLength(0);
  });

  it('spreads when a save turns the campaign back on', async () => {
    const { svc, spreads } = setup({ isActive: false, overdue: [{ id: 'x', nextSendAt: new Date('2020-01-01') }] });
    await svc.updateCampaign('camp_1', { isActive: true }, 'org1');
    expect(spreads).toHaveLength(1);
  });
});

describe('a step switched off in the builder', () => {
  function exec() {
    const updates: any[] = [];
    const prisma: any = {
      campaignEnrollment: { update: jest.fn(async (a: any) => updates.push(a)) },
    };
    const service = new CampaignExecutionService(prisma, { get: () => undefined } as any, {} as any, {} as any, {} as any);
    return { service, updates };
  }

  const steps = [
    { id: 's1', stepOrder: 1, delayDays: 0, delayHours: 0, isActive: true },
    { id: 's2', stepOrder: 2, delayDays: 1, delayHours: 0, isActive: false },
    { id: 's3', stepOrder: 3, delayDays: 2, delayHours: 0, isActive: true },
  ];

  it('is passed over and the campaign carries on, instead of completing', async () => {
    const { service, updates } = exec();
    const enrolledAt = new Date(Date.now() - 10 * 86400000);
    await service.executeStep({
      id: 'e1', currentStepOrder: 1, enrolledAt, lastContactAt: null,
      campaign: { steps }, lead: { id: 'l1' },
    });

    expect(updates).toHaveLength(1);
    expect(updates[0].data.currentStepOrder).toBe(2);
    expect(updates[0].data.status).toBeUndefined();
    // Step 3's planned time is long past, so it is due now, not in the past.
    expect(updates[0].data.nextSendAt.getTime()).toBeGreaterThanOrEqual(Date.now() - 1000);
  });

  it("waits the next step's gap after the last real send, not just an hour", async () => {
    const { service, updates } = exec();
    const lastContactAt = new Date(Date.now() - 10 * 60 * 1000);
    await service.executeStep({
      id: 'e1', currentStepOrder: 1, enrolledAt: new Date(Date.now() - 10 * 86400000), lastContactAt,
      campaign: { steps }, lead: { id: 'l1' },
    });
    // Step 3 is a day after step 2, so a day after the last text, even
    // though its cumulative time is long past.
    expect(updates[0].data.nextSendAt.getTime()).toBe(lastContactAt.getTime() + 86400000);
  });

  it('completes the enrollment when the switched-off step is the last one', async () => {
    const { service, updates } = exec();
    await service.executeStep({
      id: 'e1', currentStepOrder: 1, enrolledAt: new Date(), lastContactAt: null,
      campaign: { steps: [steps[0], { ...steps[1] }] }, lead: { id: 'l1' },
    });
    expect(updates[0].data).toMatchObject({ currentStepOrder: 2, status: 'COMPLETED', nextSendAt: null });
  });
});
