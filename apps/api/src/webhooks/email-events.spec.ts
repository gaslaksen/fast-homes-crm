import { EmailEventsService, readEmailEvent } from './email-events.service';
import { CampaignsService } from '../campaigns/campaigns.service';
import { CampaignEnrollmentService } from '../campaigns/campaign-enrollment.service';
import { MailerService } from '../mailer/mailer.service';

/** Drip stats (Road to January 4A): Mailgun events, the step funnel, replies. */
const payload = (event: string, extra: any = {}) => ({
  signature: { timestamp: '1', token: 't', signature: 's' },
  'event-data': { event, timestamp: 1765300000, message: { headers: { 'message-id': '<abc@mg.example>' } }, ...extra },
});

describe('readEmailEvent', () => {
  it('reads delivered, opened, failed and complained, and strips the angle brackets', () => {
    expect(readEmailEvent(payload('delivered'))).toMatchObject({ kind: 'delivered', messageId: 'abc@mg.example', permanent: false });
    expect(readEmailEvent(payload('opened'))?.kind).toBe('opened');
    expect(readEmailEvent(payload('complained'))?.kind).toBe('complained');
    expect(
      readEmailEvent(payload('failed', { severity: 'permanent', 'delivery-status': { description: 'No such mailbox' } })),
    ).toMatchObject({ kind: 'failed', permanent: true, reason: 'No such mailbox' });
  });

  it('ignores events it has no use for, and ones with no message id', () => {
    expect(readEmailEvent(payload('clicked'))).toBeNull();
    expect(readEmailEvent({ 'event-data': { event: 'delivered', message: { headers: {} } } })).toBeNull();
    expect(readEmailEvent({})).toBeNull();
  });
});

describe('EmailEventsService.apply', () => {
  function setup(email: any = { id: 'e1', leadId: 'l1', heirId: null, toAddress: 'mary@x.com', openedAt: null, deliveredAt: null }) {
    const prisma: any = {
      email: { findUnique: jest.fn(async () => email), update: jest.fn(async () => ({})) },
      campaignMessageLog: { findFirst: jest.fn(async () => ({ enrollmentId: 'en1' })) },
      campaignEnrollment: { updateMany: jest.fn(async () => ({ count: 1 })) },
    };
    const optOut: any = { optOutLead: jest.fn(async () => ({})), optOutHeir: jest.fn(async () => ({})) };
    return { prisma, optOut, svc: new EmailEventsService(prisma, optOut) };
  }
  const ev = (body: any) => readEmailEvent(body)!;

  it('records the first delivery and the first open only', async () => {
    const { svc, prisma } = setup();
    await svc.apply(ev(payload('delivered')));
    await svc.apply(ev(payload('opened')));
    expect(prisma.email.update.mock.calls.map((c: any) => Object.keys(c[0].data)[0])).toEqual(['deliveredAt', 'openedAt']);
    const opened = setup({ id: 'e1', openedAt: new Date(), deliveredAt: new Date() });
    await opened.svc.apply(ev(payload('opened')));
    expect(opened.prisma.email.update).not.toHaveBeenCalled();
  });

  it('pauses the drip that sent a permanently bounced email, with the reason', async () => {
    const { svc, prisma } = setup();
    await svc.apply(ev(payload('failed', { severity: 'permanent', 'delivery-status': { description: 'No such mailbox' } })));
    expect(prisma.email.update.mock.calls[0][0].data).toMatchObject({ failReason: 'No such mailbox' });
    const pause = prisma.campaignEnrollment.updateMany.mock.calls[0][0];
    expect(pause.where).toEqual({ id: 'en1', status: 'ACTIVE' });
    expect(pause.data).toMatchObject({ status: 'PAUSED', nextSendAt: null });
    expect(pause.data.waitReason).toMatch(/bounced at mary@x.com: No such mailbox/);
  });

  it('changes nothing on a temporary failure, which Mailgun is still retrying', async () => {
    const { svc, prisma } = setup();
    await svc.apply(ev(payload('failed', { severity: 'temporary' })));
    expect(prisma.email.update).not.toHaveBeenCalled();
    expect(prisma.campaignEnrollment.updateMany).not.toHaveBeenCalled();
  });

  it('opts out whoever marked it as spam: the person on the case, or the claimant', async () => {
    const heir = setup({ id: 'e1', leadId: 'l1', heirId: 'h1', toAddress: 'son@x.com' });
    await heir.svc.apply(ev(payload('complained')));
    expect(heir.optOut.optOutHeir).toHaveBeenCalledWith('h1', expect.objectContaining({ source: 'email' }));
    expect(heir.optOut.optOutLead).not.toHaveBeenCalled();
    const lead = setup();
    await lead.svc.apply(ev(payload('complained')));
    expect(lead.optOut.optOutLead).toHaveBeenCalledWith('l1', expect.objectContaining({ source: 'email' }));
  });

  it('does nothing for an email it does not know, and never throws', async () => {
    const { svc } = setup(null);
    await expect(svc.apply(ev(payload('delivered')))).resolves.toMatchObject({ applied: false });
    const broken = setup();
    broken.prisma.email.update.mockRejectedValueOnce(new Error('db'));
    await expect(broken.svc.apply(ev(payload('delivered')))).resolves.toMatchObject({ applied: false });
  });
});

describe('the step funnel', () => {
  it('counts sent, delivered, opened, failed and replied per step', async () => {
    const prisma: any = {
      campaignMessageLog: {
        findMany: jest.fn(async () => [
          { stepId: 's1', channel: 'EMAIL', externalId: 'm1' },
          { stepId: 's1', channel: 'EMAIL', externalId: 'm2' },
          { stepId: 's1', channel: 'EMAIL', externalId: null },
          { stepId: 's2', channel: 'TEXT', externalId: 'msg1' },
          { stepId: 's2', channel: 'TEXT', externalId: 'msg2' },
        ]),
      },
      email: {
        findMany: jest.fn(async () => [
          { mailgunMessageId: 'm1', deliveredAt: new Date(), openedAt: new Date(), failedAt: null },
          { mailgunMessageId: 'm2', deliveredAt: null, openedAt: null, failedAt: new Date() },
        ]),
      },
      message: {
        findMany: jest.fn(async () => [
          { id: 'msg1', status: 'DELIVERED', deliveredAt: new Date() },
          { id: 'msg2', status: 'UNDELIVERED', deliveredAt: null },
        ]),
      },
      campaignEnrollment: { groupBy: jest.fn(async () => [{ currentStepOrder: 2, _count: 1 }]) },
    };
    const svc = new CampaignsService(prisma);
    const out = await svc.stepFunnel('c1', [
      { id: 's1', stepOrder: 1, channel: 'EMAIL' },
      { id: 's2', stepOrder: 2, channel: 'TEXT' },
    ]);
    expect(out.s1).toEqual({ sent: 3, tracked: 2, delivered: 1, opened: 1, failed: 1, replied: 0 });
    expect(out.s2).toEqual({ sent: 2, tracked: 2, delivered: 1, opened: null, failed: 1, replied: 1 });
  });
});

describe('a reply', () => {
  it('stops paused enrollments as well as active ones', async () => {
    const prisma: any = {
      campaignEnrollment: {
        findMany: jest.fn(async () => [{ id: 'a' }, { id: 'p' }]),
        updateMany: jest.fn(async () => ({ count: 2 })),
      },
    };
    const svc = new CampaignEnrollmentService(prisma, {} as any);
    await svc.handleReply('l1');
    const call = prisma.campaignEnrollment.updateMany.mock.calls[0][0];
    expect(call.where.status).toEqual({ in: ['ACTIVE', 'PAUSED'] });
    expect(call.data).toMatchObject({ status: 'REPLIED', nextSendAt: null });
  });
});

describe('open tracking', () => {
  it('is on for drip emails and off for everything else', async () => {
    const created: any[] = [];
    const svc: any = new MailerService({ get: () => undefined } as any, { email: { create: jest.fn(async () => ({})) } } as any);
    Object.defineProperty(svc, 'mg', { get: () => ({ messages: { create: async (_d: string, m: any) => { created.push(m); return { id: '<x>' }; } } }) });
    await svc.send({ from: 'a', fromAddress: 'a@x.com', to: 'b@x.com', subject: 's', bodyText: 't', bodyHtml: 'h', trackOpens: true });
    await svc.send({ from: 'a', fromAddress: 'a@x.com', to: 'b@x.com', subject: 's', bodyText: 't', bodyHtml: 'h' });
    expect(created.map((m) => m['o:tracking-opens'])).toEqual(['yes', 'no']);
  });
});
