import { CampaignsService } from './campaigns.service';
import { CampaignEnrollmentService } from './campaign-enrollment.service';
import { CampaignExecutionService } from './campaign-execution.service';
import { CAMPAIGN_REVISIONS_KEPT, stepsDiffer } from './campaign-revisions.util';

const step = (id: string, stepOrder: number, over: any = {}) => ({
  id,
  stepOrder,
  channel: 'TEXT',
  delayDays: stepOrder - 1,
  delayHours: 0,
  sendWindowStart: '09:00',
  sendWindowEnd: '18:00',
  subject: null,
  body: `message ${id}`,
  isActive: true,
  ...over,
});
const SAVED = [step('a', 1), step('b', 2), step('c', 3)];

describe('stepsDiffer', () => {
  it('is false when the builder posts the steps back unchanged', () => {
    // The builder sends '' for an empty subject and the stored row has null.
    expect(stepsDiffer(SAVED, SAVED.map((s) => ({ ...s, subject: '' })))).toBe(false);
  });

  it('is true for a wording change, a timing change, a step off, an add or a remove', () => {
    expect(stepsDiffer(SAVED, [SAVED[0], { ...SAVED[1], body: 'new' }, SAVED[2]])).toBe(true);
    expect(stepsDiffer(SAVED, [SAVED[0], { ...SAVED[1], delayHours: 3 }, SAVED[2]])).toBe(true);
    expect(stepsDiffer(SAVED, [SAVED[0], { ...SAVED[1], isActive: false }, SAVED[2]])).toBe(true);
    expect(stepsDiffer(SAVED, [...SAVED, step('d', 4)])).toBe(true);
    expect(stepsDiffer(SAVED, SAVED.slice(0, 2))).toBe(true);
  });

  it('is true when a new step replaces one with identical wording', () => {
    const { id: _id, ...noId } = SAVED[2];
    expect(stepsDiffer(SAVED, [SAVED[0], SAVED[1], noId])).toBe(true);
  });
});

/** A CampaignsService over an in-memory store of steps and revisions. */
function store(opts: { steps?: any[]; revisions?: any[] } = {}) {
  const revisions: any[] = [...(opts.revisions ?? [])];
  const prisma: any = {
    campaign: {
      findFirst: jest.fn().mockResolvedValue({ id: 'camp_1', isActive: true }),
      update: jest.fn(async ({ data }: any) => ({ id: 'camp_1', ...data })),
    },
    campaignStep: {
      findMany: jest.fn().mockResolvedValue(opts.steps ?? SAVED),
      update: jest.fn(),
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
    campaignEnrollment: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
    campaignRevision: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `rev_${revisions.length + 1}`, createdAt: new Date(), ...data };
        revisions.unshift(row);
        return row;
      }),
      findMany: jest.fn(async ({ skip, take }: any) => revisions.slice(skip ?? 0, take ? (skip ?? 0) + take : undefined)),
      findFirst: jest.fn(async ({ where }: any) => revisions.find((r) => r.id === where.id && r.campaignId === where.campaignId) ?? null),
      deleteMany: jest.fn(async ({ where }: any) => {
        for (const id of where.id.in) revisions.splice(revisions.findIndex((r) => r.id === id), 1);
      }),
    },
    user: { findUnique: jest.fn().mockResolvedValue({ firstName: 'Ian', lastName: 'Lee' }) },
  };
  prisma.$transaction = (fn: any) => fn(prisma);
  const svc = new CampaignsService(prisma);
  jest.spyOn(svc, 'getCampaignDetail').mockResolvedValue({ id: 'camp_1' } as any);
  return { svc, prisma, revisions };
}

describe('version history', () => {
  it('saves the steps as they were before a save that changes one, with who saved it', async () => {
    const { svc, revisions } = store();
    await svc.updateCampaign('camp_1', { steps: [SAVED[0], { ...SAVED[1], body: 'reworded' }, SAVED[2]] as any }, 'org1', { userId: 'u1' });

    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ campaignId: 'camp_1', createdById: 'u1', createdByName: 'Ian Lee' });
    expect(revisions[0].steps.map((s: any) => [s.id, s.body])).toEqual([
      ['a', 'message a'],
      ['b', 'message b'],
      ['c', 'message c'],
    ]);
  });

  it('writes nothing when the steps come back unchanged (a rename, say)', async () => {
    const { svc, revisions } = store();
    await svc.updateCampaign('camp_1', { name: 'Renamed', steps: SAVED as any }, 'org1', { userId: 'u1' });
    expect(revisions).toHaveLength(0);
  });

  it(`keeps only the newest ${CAMPAIGN_REVISIONS_KEPT}`, async () => {
    const old = Array.from({ length: CAMPAIGN_REVISIONS_KEPT }, (_, i) => ({
      id: `old_${i}`, campaignId: 'camp_1', createdAt: new Date(2026, 0, 1), steps: [],
    }));
    const { svc, revisions } = store({ revisions: old });
    await svc.updateCampaign('camp_1', { steps: [SAVED[0], SAVED[1]] as any }, 'org1');

    expect(revisions).toHaveLength(CAMPAIGN_REVISIONS_KEPT);
    expect(revisions[0].id).toBe(`rev_${CAMPAIGN_REVISIONS_KEPT + 1}`);
    expect(revisions.find((r) => r.id === `old_${CAMPAIGN_REVISIONS_KEPT - 1}`)).toBeUndefined();
  });

  it('restores through the ordinary save, recording the steps it replaces', async () => {
    const earlier = { id: 'rev_old', campaignId: 'camp_1', createdAt: new Date(), steps: [step('a', 1), step('gone', 2)] };
    const { svc, prisma, revisions } = store({ revisions: [earlier] });
    const update = jest.spyOn(svc, 'updateCampaign');

    const res = await svc.restoreRevision('camp_1', 'rev_old', 'org1', { userId: 'u1' });

    expect(update).toHaveBeenCalledWith('camp_1', { steps: earlier.steps }, 'org1', { userId: 'u1' });
    // a matched by id; the step deleted since is recreated, not trusted by id.
    expect(prisma.campaignStep.update.mock.calls.map((c: any) => c[0].where.id)).toEqual(['a']);
    expect(prisma.campaignStep.create).toHaveBeenCalledTimes(1);
    // The current steps were recorded first, so the restore can be undone.
    expect(revisions[0].steps.map((s: any) => s.id)).toEqual(['a', 'b', 'c']);
    expect(res.scheduleChanged).toBe(true);
  });

  it('refuses a revision from another campaign', async () => {
    const other = { id: 'rev_x', campaignId: 'camp_2', createdAt: new Date(), steps: [] };
    const { svc } = store({ revisions: [other] });
    await expect(svc.restoreRevision('camp_1', 'rev_x', 'org1')).rejects.toThrow(/not found/i);
  });
});

describe('previewEdit', () => {
  const FUTURE = new Date('2099-01-01T15:00:00Z');
  const NOW = new Date('2026-12-01T15:00:00Z');
  const noWindow = (s: any) => ({ ...s, sendWindowStart: null, sendWindowEnd: null });

  function preview(opts: { steps?: any[]; enrollments?: any[]; sentOnRemoved?: number; overdue?: number }) {
    const prisma: any = {
      campaignStep: { findMany: jest.fn().mockResolvedValue((opts.steps ?? SAVED).map(noWindow)) },
      campaignEnrollment: {
        findMany: jest.fn().mockResolvedValue(opts.enrollments ?? []),
        count: jest.fn().mockResolvedValue(opts.overdue ?? 0),
        updateMany: jest.fn(),
      },
      campaignMessageLog: { count: jest.fn().mockResolvedValue(opts.sentOnRemoved ?? 0) },
    };
    const execution = new CampaignExecutionService(prisma, { get: () => undefined } as any, {} as any, {} as any, {} as any);
    return { service: new CampaignEnrollmentService(prisma, execution), prisma };
  }

  const enrolled = (over: any = {}) => ({
    status: 'ACTIVE',
    enrolledAt: FUTURE,
    currentStepOrder: 1,
    nextSendAt: new Date('2099-01-02T15:00:00Z'),
    ...over,
  });

  it('reports nothing for a wording-only edit', async () => {
    const { service, prisma } = preview({ enrollments: [enrolled()] });
    const p = await service.previewEdit('camp_1', { steps: SAVED.map((s) => noWindow({ ...s, body: 'x' })) }, true, NOW);
    expect(p).toMatchObject({ scheduleChanged: false, movedLater: 0, progressMoved: 0, dueNow: 0 });
    expect(prisma.campaignEnrollment.findMany).not.toHaveBeenCalled();
  });

  it('counts leads whose next send moves later, and none moved earlier', async () => {
    const { service } = preview({
      enrollments: [
        enrolled(), // next is b at day 1; becomes day 4: later
        enrolled({ nextSendAt: new Date('2099-03-01T00:00:00Z') }), // already later than day 4: stays
        enrolled({ status: 'PAUSED' }), // paused: not resynced
      ],
    });
    const steps = [SAVED[0], { ...SAVED[1], delayDays: 4 }, SAVED[2]].map(noWindow);
    const p = await service.previewEdit('camp_1', { steps }, true, NOW);
    expect(p).toMatchObject({ scheduleChanged: true, movedLater: 1, dueNow: 0 });
  });

  it('counts leads whose place moves and sends a removed step already made', async () => {
    const { service, prisma } = preview({
      enrollments: [enrolled({ currentStepOrder: 2 }), enrolled({ currentStepOrder: 0 })],
      sentOnRemoved: 12,
    });
    // Remove a: b and c renumber to 1 and 2.
    const steps = [{ ...SAVED[1], stepOrder: 1 }, { ...SAVED[2], stepOrder: 2 }].map(noWindow);
    const p = await service.previewEdit('camp_1', { steps }, true, NOW);

    expect(p).toMatchObject({ stepsRemoved: 1, removedStepSends: 12, progressMoved: 1 });
    expect(prisma.campaignMessageLog.count.mock.calls[0][0].where).toEqual({ stepId: { in: ['a'] }, status: 'SENT' });
  });

  it('counts leads the new, shorter delays leave behind (the 2026-12-10 edit)', async () => {
    const { service } = preview({
      steps: SAVED.map((s) => ({ ...s, delayDays: (s.stepOrder - 1) * 3 })),
      enrollments: [
        // Enrolled 5 days before NOW, waiting on b: c at day 2 is already past.
        enrolled({ enrolledAt: new Date('2026-11-26T15:00:00Z'), nextSendAt: new Date('2026-12-02T15:00:00Z') }),
        // On schedule in the future: not behind.
        enrolled(),
        // Paused: left out.
        enrolled({ status: 'PAUSED', enrolledAt: new Date('2026-11-26T15:00:00Z') }),
      ],
    });
    // Every 3 days becomes every day.
    const steps = SAVED.map(noWindow);
    const p = await service.previewEdit('camp_1', { steps }, true, NOW);
    expect(p.behindSchedule).toBe(1);
  });

  it('counts the backlog only when the save switches the campaign on', async () => {
    const off = preview({ overdue: 9 });
    expect((await off.service.previewEdit('camp_1', { isActive: true }, false, NOW)).backlogToSpread).toBe(9);
    const on = preview({ overdue: 9 });
    expect((await on.service.previewEdit('camp_1', { isActive: true }, true, NOW)).backlogToSpread).toBe(0);
  });
});
