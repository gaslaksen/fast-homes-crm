import { CampaignExecutionService } from './campaign-execution.service';
import { CampaignEnrollmentService } from './campaign-enrollment.service';

/**
 * The surplus outreach rules on drips: checked at enrollment and again at
 * every send, so a claim filed or a year passing mid-drip stops it.
 */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const open = { claimStatus: 'open', stage: 'Contacted', noticeDate: daysAgo(150), saleDate: daysAgo(170) };
const claimant = { id: 'lead1', source: 'SURPLUS', sellerPhone: '+13525550100', doNotContact: false, organizationId: null };

function sender(detail: any, heir: any = null) {
  const send = jest.fn(async () => ({ success: true }));
  const prisma: any = {
    surplusDetail: { findUnique: jest.fn(async () => detail) },
    surplusHeir: { findUnique: jest.fn(async () => heir) },
    lead: { findUnique: jest.fn(async () => ({ sendsHeldAt: null })) },
    message: { findFirst: jest.fn(async () => null) },
  };
  const svc = new CampaignExecutionService(prisma, { get: () => undefined } as any, { sendMessage: send } as any, {} as any, {} as any);
  const dispatch = (heirId: string | null = null) =>
    (svc as any).dispatch({ id: 'e1', heirId, campaign: {} }, claimant, { channel: 'TEXT', stepOrder: 1 }, 'hello', undefined);
  return { dispatch, send };
}

describe('drip sends and the outreach rules', () => {
  it('waits a day on a claim filed mid-drip, and resumes by itself after a denial', async () => {
    const { dispatch, send } = sender({ ...open, claimStatus: 'pending' });
    const out = await dispatch();
    expect(out.kind).toBe('DEFERRED');
    expect(out.reason).toMatch(/claim on file/);
    expect(out.retryAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps sending on a B Tier case with a claim on file', async () => {
    const { dispatch } = sender({ ...open, claimStatus: 'pending', reviewRating: 'B' });
    const out = await dispatch();
    expect(out.kind).not.toBe('DEFERRED');
    expect(out.kind).not.toBe('RULED_OUT');
  });

  it('waits for day 110 rather than a day, when the case is early', async () => {
    const { dispatch } = sender({ ...open, noticeDate: daysAgo(30), saleDate: daysAgo(50) });
    const out = await dispatch();
    expect(out.kind).toBe('DEFERRED');
    expect(out.retryAt.getTime()).toBeGreaterThan(Date.now() + 70 * 86_400_000);
  });

  it('ends the drip past a year off the notice', async () => {
    const { dispatch, send } = sender({ ...open, noticeDate: daysAgo(370) });
    const out = await dispatch();
    expect(out.kind).toBe('RULED_OUT');
    expect(send).not.toHaveBeenCalled();
  });

  it("ends a dead claimant's own drip but not an heir's", async () => {
    expect((await sender({ ...open, deceased: true }).dispatch()).kind).toBe('RULED_OUT');
    const heir = { name: 'Tom', role: 'heir', deceased: false, doNotCall: false };
    expect((await sender({ ...open, deceased: true }, heir).dispatch('h1')).kind).not.toBe('RULED_OUT');
  });
});

describe('drip enrollment and the outreach rules', () => {
  function enroller(detail: any) {
    const prisma: any = {
      campaign: { findUnique: jest.fn(async () => ({ id: 'c1', name: 'Claimant texts', brandId: null, steps: [{ channel: 'TEXT', stepOrder: 1, delayDays: 0, delayHours: 0 }] })) },
      lead: { findUnique: jest.fn(async () => claimant) },
      surplusDetail: { findUnique: jest.fn(async () => detail) },
      campaignEnrollment: { findUnique: jest.fn(async () => null), create: jest.fn(async ({ data }: any) => ({ id: 'enr1', ...data })) },
      activity: { create: jest.fn(async () => ({})) },
    };
    return new CampaignEnrollmentService(prisma, { planSendAt: async (_e: any, _s: any, at: Date) => at } as any);
  }

  it('refuses a claimant whose case has somebody else\'s claim on file, saying why', async () => {
    await expect(enroller({ ...open, claimStatus: 'pending' }).enrollLead('lead1', 'c1')).rejects.toThrow(/Not enrolled: .*claim on file/);
  });

  it('refuses a case on hold or before day 110', async () => {
    await expect(enroller({ ...open, heldAt: new Date() }).enrollLead('lead1', 'c1')).rejects.toThrow(/on hold/);
    await expect(enroller({ ...open, noticeDate: daysAgo(20) }).enrollLead('lead1', 'c1')).rejects.toThrow(/opens at day 110/);
  });

  it('enrolls an open case inside the window', async () => {
    await expect(enroller(open).enrollLead('lead1', 'c1')).resolves.toBeTruthy();
  });
});
