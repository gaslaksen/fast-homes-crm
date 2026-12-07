import { CampaignExecutionService, ENROLLMENT_INCLUDE } from './campaign-execution.service';
import { NO_RELATIVE_VERSION, stepWordingFor } from './campaign-wording.util';
import { relativeWording, stepsDiffer } from './campaign-revisions.util';
import { isRelativeRole } from '../surplus/surplus-disclosure.util';

/**
 * A drip step can carry a second wording for relatives. A relative gets it;
 * a step without one is skipped for them (owner's call, 2026-12-07), so the
 * claimant's "you may be owed" never lands on a neighbor's phone.
 */
const step = {
  body: 'Hi {{firstName}}, you may have funds waiting.',
  subject: 'Your funds',
  relativeBody: 'Hi {{firstName}}, we are trying to reach {{claimantName}}.',
  relativeSubject: 'Trying to reach your family member',
};

describe('isRelativeRole', () => {
  it('treats relatives, neighbors, friends and associates as relatives', () => {
    for (const r of ['relative', 'neighbor', 'friend', 'associate', 'RELATIVE']) expect(isRelativeRole(r)).toBe(true);
  });
  it('treats the claimant, an heir and the clerk as not relatives', () => {
    for (const r of [null, undefined, 'heir', 'HEIR', 'clerk']) expect(isRelativeRole(r as any)).toBe(false);
  });
});

describe('stepWordingFor', () => {
  it('gives the claimant and an heir the main wording', () => {
    expect(stepWordingFor(step, null)).toEqual({ skip: null, body: step.body, subject: 'Your funds' });
    expect(stepWordingFor(step, 'heir')).toEqual({ skip: null, body: step.body, subject: 'Your funds' });
  });

  it('gives a relative the relative wording', () => {
    expect(stepWordingFor(step, 'relative')).toEqual({
      skip: null,
      body: step.relativeBody,
      subject: 'Trying to reach your family member',
    });
  });

  it('skips the step for a relative when there is no relative version', () => {
    expect(stepWordingFor({ ...step, relativeBody: null }, 'neighbor')).toMatchObject({ skip: NO_RELATIVE_VERSION });
    expect(stepWordingFor({ ...step, relativeBody: '   \n' }, 'friend')).toMatchObject({ skip: NO_RELATIVE_VERSION });
  });

  it('falls back to the main subject when the relative subject is blank', () => {
    expect(stepWordingFor({ ...step, relativeSubject: '' }, 'relative')).toMatchObject({ subject: 'Your funds' });
  });
});

describe('relativeWording (stored form)', () => {
  it('stores blanks as null and drops a subject with no body', () => {
    expect(relativeWording({ relativeBody: '  ', relativeSubject: 'x' })).toEqual({ relativeSubject: null, relativeBody: null });
    expect(relativeWording({})).toEqual({ relativeSubject: null, relativeBody: null });
    expect(relativeWording({ relativeBody: 'Hi', relativeSubject: ' ' })).toEqual({ relativeSubject: null, relativeBody: 'Hi' });
  });

  it('counts a relative wording edit as a change for the version history', () => {
    const saved = [{ id: 's1', stepOrder: 1, channel: 'TEXT', body: 'a', relativeBody: null }];
    expect(stepsDiffer(saved, [{ ...saved[0] }])).toBe(false);
    expect(stepsDiffer(saved, [{ ...saved[0], relativeBody: '' }])).toBe(false);
    expect(stepsDiffer(saved, [{ ...saved[0], relativeBody: 'For relatives' }])).toBe(true);
  });
});

describe('CampaignExecutionService.executeStep and relative wording', () => {
  it('loads the person\'s role with every enrollment, cron and Send now alike', () => {
    // Without it every relative looked like the claimant and got the main
    // wording, which the preview caught on 2026-12-07.
    expect((ENROLLMENT_INCLUDE.heir.select as any).role).toBe(true);
  });

  function build() {
    const logs: any[] = [];
    const prisma: any = {
      organization: { findUnique: jest.fn(async () => ({ name: 'D.I.G. Deeper LLC' })) },
      campaignMessageLog: { create: jest.fn(async ({ data }: any) => logs.push(data)) },
      campaignEnrollment: { update: jest.fn(async () => ({})) },
    };
    const svc = new CampaignExecutionService(
      prisma,
      { get: () => undefined } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const dispatch = jest.spyOn(svc as any, 'dispatch').mockResolvedValue({ kind: 'SENT', externalId: 'x1' });
    jest.spyOn(svc as any, 'planSendAt').mockImplementation(async (_e: any, _s: any, at: any) => at);
    return { svc, prisma, logs, dispatch };
  }

  const lead = { id: 'lead1', organizationId: 'org1', sellerName: 'Mary Jones', source: 'SURPLUS' };
  const enrollment = (heir: any, steps: any[]) => ({
    id: 'e1',
    heirId: heir?.id ?? null,
    heir,
    currentStepOrder: 0,
    enrolledAt: new Date(),
    lastContactAt: null,
    lead,
    campaign: { steps },
  });
  const steps = (s1: any) => [
    { id: 'st1', stepOrder: 1, channel: 'TEXT', isActive: true, delayDays: 0, delayHours: 0, ...s1 },
    { id: 'st2', stepOrder: 2, channel: 'TEXT', isActive: true, delayDays: 1, delayHours: 0, body: 'next' },
  ];

  it('sends the relative version to a relative, with the relative merge fields', async () => {
    const { svc, dispatch, logs } = build();
    const heir = { id: 'h1', name: 'Tom Jones', role: 'relative' };
    await svc.executeStep(enrollment(heir, steps(step)));

    expect(dispatch).toHaveBeenCalledTimes(1);
    const body = dispatch.mock.calls[0][3] as string;
    expect(body).toContain('Hi Tom');
    expect(body).toContain('trying to reach');
    expect(body).not.toContain('you may have funds');
    expect(logs[0]).toMatchObject({ status: 'SENT', stepId: 'st1' });
  });

  it('skips the step for a relative when it has no relative version, logs why, and moves on', async () => {
    const { svc, prisma, dispatch, logs } = build();
    const heir = { id: 'h1', name: 'Tom Jones', role: 'neighbor' };
    await svc.executeStep(enrollment(heir, steps({ ...step, relativeBody: null })));

    expect(dispatch).not.toHaveBeenCalled();
    expect(logs[0]).toMatchObject({ status: 'SKIPPED', stepId: 'st1', messageBody: NO_RELATIVE_VERSION });
    const update = prisma.campaignEnrollment.update.mock.calls[0][0];
    expect(update.data.currentStepOrder).toBe(1);
    expect(update.data.nextSendAt).toBeInstanceOf(Date);
  });

  it('still sends the main wording to the claimant', async () => {
    const { svc, dispatch } = build();
    await svc.executeStep(enrollment(null, steps(step)));
    expect(dispatch.mock.calls[0][3]).toContain('you may have funds');
    expect(dispatch.mock.calls[0][4]).toBe('Your funds');
  });
});
