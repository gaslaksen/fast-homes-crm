import { CampaignExecutionService, DAILY_TEXT_WINDOW_MS } from './campaign-execution.service';
import { MIN_STEP_GAP_MS, spacedSendAt, stepGapMs } from './campaign-spacing.util';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Thirty text steps, one a day: the delays the 2026-12-10 edit set. */
const DAILY = Array.from({ length: 30 }, (_, i) => ({
  id: `s${i + 1}`,
  stepOrder: i + 1,
  channel: 'TEXT',
  delayDays: i + 1,
  delayHours: 0,
  isActive: true,
  body: `step ${i + 1}`,
}));

describe('step gaps', () => {
  it('is the difference between two steps delays, never under an hour', () => {
    expect(stepGapMs(DAILY[8], DAILY[9])).toBe(DAY);
    expect(stepGapMs({ delayDays: 3 }, { delayDays: 3 })).toBe(MIN_STEP_GAP_MS);
    expect(stepGapMs({ delayDays: 5 }, { delayDays: 2 })).toBe(MIN_STEP_GAP_MS);
    expect(stepGapMs(null, DAILY[0])).toBe(MIN_STEP_GAP_MS);
    expect(stepGapMs({ delayDays: 1 }, { delayDays: 1, delayHours: 6 })).toBe(6 * HOUR);
  });

  it('keeps the planned time when the sequence is on schedule', () => {
    const planned = new Date(Date.now() + 2 * DAY);
    expect(spacedSendAt({ planned, lastSentAt: new Date(), from: DAILY[0], to: DAILY[1] })).toEqual(planned);
  });

  it('shifts a sequence that fell behind instead of catching up', () => {
    const now = new Date();
    const planned = new Date(now.getTime() - 17 * DAY); // long overdue
    expect(spacedSendAt({ planned, lastSentAt: now, from: DAILY[9], to: DAILY[10] }).getTime()).toBe(now.getTime() + DAY);
  });
});

function sender(opts: { lastText?: Date | null; transaction?: any } = {}) {
  const updates: any[] = [];
  const sendMessage = jest.fn(async () => ({ id: 'm1' }));
  const prisma: any = {
    lead: { findUnique: jest.fn(async () => ({ sendsHeldAt: null })) },
    message: { findFirst: jest.fn(async () => (opts.lastText ? { createdAt: opts.lastText } : null)) },
    campaignEnrollment: { update: jest.fn(async (a: any) => updates.push(a)) },
    campaignMessageLog: { create: jest.fn(async () => ({})), count: jest.fn(async () => 0) },
    organization: { findUnique: jest.fn(async () => null) },
  };
  if (opts.transaction) prisma.$transaction = opts.transaction;
  const svc = new CampaignExecutionService(
    prisma,
    { get: () => undefined } as any,
    { sendMessage } as any,
    { recordTouch: jest.fn() } as any,
    {} as any,
  );
  const lead = { id: 'l1', sellerPhone: '+16025550100', doNotContact: false, source: 'SURPLUS_TEST' };
  const enrollment = (over: any = {}) => ({
    id: 'e1',
    leadId: 'l1',
    heirId: null,
    currentStepOrder: 9,
    enrolledAt: new Date(Date.now() - 27 * DAY),
    lastContactAt: new Date(Date.now() - DAY),
    campaign: { steps: DAILY },
    lead,
    ...over,
  });
  const dispatch = () => (svc as any).dispatch(enrollment(), lead, DAILY[9], 'hello', undefined);
  return { svc, prisma, updates, sendMessage, enrollment, dispatch };
}

describe('after a send on a campaign that fell behind', () => {
  it('plans the next step a full gap later, not an hour later (11 Dec 2026)', async () => {
    const { svc, updates, enrollment } = sender();
    (svc as any).dispatch = jest.fn(async () => ({ kind: 'SENT', externalId: 'm1' }));
    const before = Date.now();
    await svc.executeStep(enrollment());

    expect(updates).toHaveLength(1);
    expect(updates[0].data.currentStepOrder).toBe(10);
    // Step 11 was due on day 11 and it is day 27: before, it went an hour after step 10.
    expect(updates[0].data.nextSendAt.getTime()).toBeGreaterThanOrEqual(before + DAY);
    expect(updates[0].data.nextSendAt.getTime()).toBeLessThan(before + DAY + 60 * 1000);
  });

  it('after a skipped step, still waits the gap after the last text that went out', async () => {
    const { svc, updates, enrollment } = sender();
    (svc as any).dispatch = jest.fn(async () => ({ kind: 'SKIPPED', reason: 'no number' }));
    const lastContactAt = new Date(Date.now() - 2 * HOUR);
    await svc.executeStep(enrollment({ lastContactAt }));
    expect(updates[0].data.nextSendAt.getTime()).toBe(lastContactAt.getTime() + DAY);
    expect(updates[0].data.lastContactAt).toEqual(lastContactAt);
  });
});

describe('one automated text per number per day', () => {
  it('holds a drip text when the number already had one, without sending or using a try', async () => {
    const lastText = new Date(Date.now() - 2 * HOUR);
    const { dispatch, sendMessage, prisma } = sender({ lastText });
    const out = await dispatch();

    expect(out.kind).toBe('DEFERRED');
    expect(out.reason).toMatch(/already had an automated text today/);
    expect(out.retryAt.getTime()).toBe(lastText.getTime() + DAILY_TEXT_WINDOW_MS);
    expect(sendMessage).not.toHaveBeenCalled();

    // Any lead or campaign on that phone, every spelling, automated only,
    // and a FAILED row counts when it reached Twilio.
    const where = prisma.message.findFirst.mock.calls[0][0].where;
    expect(where.to.in).toEqual(expect.arrayContaining(['+16025550100', '6025550100']));
    expect(where.leadId).toBeUndefined();
    expect(where.sentByUserId).toBeNull();
    expect(where.source).toEqual({ in: ['drip', 'auto'] });
    expect(where.OR).toEqual([{ status: { not: 'FAILED' } }, { twilioSid: { not: null } }]);
    expect(Date.now() - where.createdAt.gte.getTime()).toBeGreaterThanOrEqual(DAILY_TEXT_WINDOW_MS - 1000);
  });

  it('sends when nothing went to the number today', async () => {
    const { dispatch, sendMessage } = sender({ lastText: null });
    const out = await dispatch();
    expect(out.kind).toBe('SENT');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('the per-number lock', () => {
  it('runs the check and the send inside the lock', async () => {
    const queryRaw = jest.fn(async () => [{ locked: 1 }]);
    const transaction = jest.fn(async (fn: any) => fn({ $queryRaw: queryRaw }));
    const { dispatch, sendMessage } = sender({ transaction });
    const out = await dispatch();
    expect(out.kind).toBe('SENT');
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('never resends when the lock transaction fails after the text went out', async () => {
    const transaction = jest.fn(async (fn: any) => {
      await fn({ $queryRaw: jest.fn(async () => []) });
      throw new Error('Transaction already closed');
    });
    const { dispatch, sendMessage } = sender({ transaction });
    const out = await dispatch();
    expect(out.kind).toBe('SENT');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('sends without the lock when it cannot be had', async () => {
    const transaction = jest.fn(async () => {
      throw new Error('Timed out fetching a new connection from the pool');
    });
    const { dispatch, sendMessage } = sender({ transaction });
    const out = await dispatch();
    expect(out.kind).toBe('SENT');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
