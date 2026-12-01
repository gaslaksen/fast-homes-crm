import { CampaignEnrollmentService } from './campaign-enrollment.service';
import { CampaignExecutionService } from './campaign-execution.service';
import { PrismaService } from '../prisma/prisma.service';

// Fixed dates well either side of any real clock, so "is this due now?"
// never depends on when the suite happens to run. FUTURE is an enrollment
// whose sends are all still ahead; PAST is one enrolled long ago, like the
// leads that all went out at once on 2026-11-27.
const FUTURE = new Date('2099-01-01T15:00:00Z');
const PAST = new Date('2020-08-05T15:17:00Z');

/**
 * Prisma stub holding a fixed set of enrollments and recording every
 * conditional update the resync attempts.
 */
function stub(opts: {
  steps: any[];
  enrollments: any[];
  /** ids the cron "claims" mid-resync, so their conditional write matches 0 rows. */
  claimedDuringResync?: string[];
}) {
  const writes: { id: string; nextSendAt: Date }[] = [];
  const queried: any[] = [];

  const prisma = {
    campaign: {
      findUnique: jest.fn(async () => ({
        id: 'camp-1',
        name: 'Probate SMS List',
        steps: opts.steps,
      })),
    },
    campaignEnrollment: {
      findMany: jest.fn(async (args: any) => {
        queried.push(args.where);
        return opts.enrollments;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (opts.claimedDuringResync?.includes(where.id)) return { count: 0 };
        writes.push({ id: where.id, nextSendAt: data.nextSendAt });
        return { count: 1 };
      }),
    },
  } as unknown as PrismaService;

  const execution = new CampaignExecutionService(
    prisma, { get: () => undefined } as any, {} as any, {} as any, {} as any,
  );
  return { service: new CampaignEnrollmentService(prisma, execution), writes, queried };
}

function enrollment(over: any = {}) {
  return {
    id: over.id || 'enr-1',
    enrolledAt: over.enrolledAt || FUTURE,
    currentStepOrder: over.currentStepOrder ?? 0,
    nextSendAt: 'nextSendAt' in over ? over.nextSendAt : new Date('2099-01-03T15:00:00Z'),
  };
}

const day = (n: number) => ({ delayDays: n, delayHours: 0 });
const STEPS = (first: number, second: number) => [
  { stepOrder: 1, ...day(first) },
  { stepOrder: 2, ...day(second) },
];

describe('CampaignEnrollmentService.resyncSchedule', () => {
  it('pushes a send later when a delay gets longer', async () => {
    const { service, writes } = stub({ steps: STEPS(5, 8), enrollments: [enrollment()] });
    const res = await service.resyncSchedule('camp-1');

    expect(writes).toHaveLength(1);
    expect(writes[0].nextSendAt.toISOString()).toBe('2099-01-06T15:00:00.000Z');
    expect(res).toMatchObject({ rescheduled: 1, dueNow: 0, unchanged: 0 });
  });

  it('never pulls a scheduled send earlier when a delay gets shorter', async () => {
    const { service, writes } = stub({ steps: STEPS(0, 4), enrollments: [enrollment()] });
    const res = await service.resyncSchedule('camp-1');

    expect(writes).toHaveLength(0);
    expect(res).toMatchObject({ rescheduled: 0, dueNow: 0, unchanged: 1 });
  });

  it('leaves a send the sender deferred where it is (the 2026-11-27 case)', async () => {
    // Enrolled long ago; the sender had pushed the next send out (email cap,
    // catch-up hour, hold). The formula lands years in the past. It used to
    // overwrite the deferred time and make the lead due on the next run.
    const deferred = new Date('2099-02-01T00:00:00Z');
    const { service, writes } = stub({
      steps: STEPS(2, 4),
      enrollments: [enrollment({ enrolledAt: PAST, nextSendAt: deferred })],
    });
    const res = await service.resyncSchedule('camp-1');

    expect(writes).toHaveLength(0);
    expect(res).toMatchObject({ rescheduled: 0, dueNow: 0 });
  });

  it('never writes a time that is already past, even when it is later', async () => {
    const { service, writes } = stub({
      steps: STEPS(9, 12),
      enrollments: [enrollment({ enrolledAt: PAST, nextSendAt: new Date('2020-08-07T15:17:00Z') })],
    });
    await service.resyncSchedule('camp-1');
    expect(writes).toHaveLength(0);
  });

  it('anchors mid-flight enrollments on their own next step, not step 1', async () => {
    const { service, writes } = stub({
      steps: STEPS(0, 6),
      enrollments: [enrollment({ currentStepOrder: 1, nextSendAt: new Date('2099-01-05T15:00:00Z') })],
    });
    await service.resyncSchedule('camp-1');
    // Step 2, now 6 days from enrollment instead of 4.
    expect(writes[0].nextSendAt.toISOString()).toBe('2099-01-07T15:00:00.000Z');
  });

  it('leaves an enrollment past its last step alone', async () => {
    const { service, writes } = stub({
      steps: STEPS(0, 4),
      enrollments: [enrollment({ currentStepOrder: 2 })],
    });
    const res = await service.resyncSchedule('camp-1');
    expect(writes).toHaveLength(0);
    expect(res).toMatchObject({ rescheduled: 0, unchanged: 1 });
  });

  it('only ever queries ACTIVE enrollments that are not mid-send', async () => {
    const { service, queried } = stub({ steps: STEPS(0, 4), enrollments: [] });
    await service.resyncSchedule('camp-1');

    // A null nextSendAt is the cron's in-flight claim. Resyncing one would
    // hand the same step to the next tick and send the message twice.
    expect(queried[0]).toEqual({
      campaignId: 'camp-1',
      status: 'ACTIVE',
      nextSendAt: { not: null },
    });
  });

  it('yields to the cron when it claims an enrollment mid-resync', async () => {
    const { service, writes } = stub({
      steps: STEPS(5, 8),
      enrollments: [enrollment({ id: 'enr-1' }), enrollment({ id: 'enr-2' })],
      claimedDuringResync: ['enr-1'],
    });
    const res = await service.resyncSchedule('camp-1');

    expect(writes.map((w) => w.id)).toEqual(['enr-2']);
    expect(res).toMatchObject({ rescheduled: 1, unchanged: 1 });
  });

  it('refuses an unknown campaign', async () => {
    const prisma = { campaign: { findUnique: jest.fn(async () => null) } } as unknown as PrismaService;
    const execution = new CampaignExecutionService(prisma, { get: () => undefined } as any, {} as any, {} as any, {} as any);
    await expect(
      new CampaignEnrollmentService(prisma, execution).resyncSchedule('nope'),
    ).rejects.toThrow(/not found/i);
  });
});
