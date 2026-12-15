import { CampaignEnrollmentService } from '../campaigns/campaign-enrollment.service';
import { CampaignExecutionService } from '../campaigns/campaign-execution.service';
import { MessagesService } from '../messages/messages.service';

/**
 * Every send respects the opt-out of whoever it reaches, and only theirs.
 * The claimant's opt-out is the claimant's alone (Geoff, 2026-12-02): a
 * relative on the case who never said stop stays reachable.
 */

const son = (over: any = {}) => ({
  id: 'heir-1',
  name: 'Ricardo Berrios',
  deceased: false,
  doNotCall: false,
  phone1: '2036684030',
  phone1Dnc: null,
  email1: 'ricardo@example.com',
  email2: null,
  surplusDetail: { leadId: 'lead-1' },
  ...over,
});

describe('drip steps', () => {
  function sendStub({ heir = null as any, freshDnc = false } = {}) {
    const texts: any[] = [];
    const emails: any[] = [];
    const prisma: any = {
      surplusHeir: { findUnique: jest.fn(async () => heir) },
      surplusDetail: { findUnique: jest.fn(async () => ({ heldAt: null, holdReason: null })) },
      lead: {
        findUnique: jest.fn(async ({ select }: any) =>
          select?.doNotContact ? { doNotContact: freshDnc } : { sellerEmail: 'teodoro@example.com' },
        ),
      },
      email: { count: jest.fn(async () => 0), findFirst: jest.fn(async () => null) },
      message: { findFirst: jest.fn(async () => null) },
    };
    const messages = { sendMessage: jest.fn(async (...a: any[]) => { texts.push(a); return { id: 'm-1' }; }) };
    const mailer = {
      buildUnsubscribeUrl: jest.fn(() => 'https://unsub'),
      sendAsDeals: jest.fn(async (o: any) => { emails.push(o); return { mailgunId: 'mg-1' }; }),
    };
    const svc = new CampaignExecutionService(
      prisma, { get: () => undefined } as any, messages as any, { recordTouch: jest.fn() } as any, mailer as any,
    );
    return { svc, texts, emails };
  }
  const claimant = (doNotContact: boolean) => ({
    id: 'lead-1', organizationId: 'org-1', source: 'SURPLUS', sellerPhone: '+19045550000', doNotContact,
  });
  const dispatch = (svc: any, lead: any, channel: string, heirId: string | null = null) =>
    (svc as any).dispatch({ id: 'enr-1', heirId, toEmail: null, campaign: {} }, lead, { channel }, 'Hello', 'Subject');

  it('skips an email to a claimant who opted out (this branch never checked)', async () => {
    const { svc, emails } = sendStub();
    const out = await dispatch(svc, claimant(true), 'EMAIL');
    // A surplus claimant's opt-out ends the drip under the outreach rules.
    expect(out.kind).toBe('RULED_OUT');
    expect(emails).toHaveLength(0);
  });

  it('re-reads the claimant, so an opt-out since the run started still stops the email', async () => {
    const { svc, emails } = sendStub({ freshDnc: true });
    const out = await dispatch(svc, claimant(false), 'EMAIL');
    expect(out.kind).toBe('SKIPPED');
    expect(emails).toHaveLength(0);
  });

  it('still emails a claimant who has not opted out', async () => {
    const { svc, emails } = sendStub();
    const out = await dispatch(svc, claimant(false), 'EMAIL');
    expect(out.kind).toBe('SENT');
    expect(emails[0].to).toBe('teodoro@example.com');
  });

  it("texts the son even though the claimant opted out", async () => {
    const { svc, texts } = sendStub({ heir: son() });
    const out = await dispatch(svc, claimant(true), 'TEXT', 'heir-1');
    expect(out.kind).toBe('SENT');
    expect(texts[0][4]).toBe('2036684030');
  });

  it("emails the son even though the claimant opted out", async () => {
    const { svc, emails } = sendStub({ heir: son() });
    const out = await dispatch(svc, claimant(true), 'EMAIL', 'heir-1');
    expect(out.kind).toBe('SENT');
    expect(emails[0].to).toBe('ricardo@example.com');
  });

  it('stops the son\'s drip once he opted out himself', async () => {
    const { svc, texts } = sendStub({ heir: son({ doNotCall: true }) });
    expect((await dispatch(svc, claimant(false), 'TEXT', 'heir-1')).kind).toBe('RULED_OUT');
    expect(texts).toHaveLength(0);
  });
});

describe('enrolling', () => {
  function enrollStub({ channel = 'TEXT', claimantDnc = true, existing = null as any } = {}) {
    const created: any[] = [];
    const updated: any[] = [];
    const prisma: any = {
      campaign: {
        findUnique: jest.fn(async () => ({
          id: 'camp-1',
          name: 'Surplus',
          steps: [{ stepOrder: 1, channel, delayDays: 0, delayHours: 0 }],
        })),
      },
      lead: {
        findUnique: jest.fn(async () => ({
          id: 'lead-1',
          sellerPhone: '+19045550000',
          doNotContact: claimantDnc,
          sellerEmail: 'teodoro@example.com',
        })),
      },
      surplusHeir: { findUnique: jest.fn(async () => son()) },
      campaignEnrollment: {
        findUnique: jest.fn(async () => existing),
        create: jest.fn(async ({ data }: any) => { created.push(data); return data; }),
        update: jest.fn(async ({ data }: any) => { updated.push(data); return data; }),
      },
      activity: { create: jest.fn(async () => ({})) },
    };
    return { service: new CampaignEnrollmentService(prisma, { planSendAt: async (_e: any, _s: any, at: Date) => at } as any), created, updated };
  }

  it('refuses an opted-out claimant on an email campaign too, not only text', async () => {
    const { service, created } = enrollStub({ channel: 'EMAIL' });
    await expect(service.enrollLead('lead-1', 'camp-1')).rejects.toThrow(/Do Not Contact/);
    expect(created).toHaveLength(0);
  });

  it('enrolls the son when only the claimant opted out', async () => {
    const { service, created } = enrollStub();
    await service.enrollLead('lead-1', 'camp-1', { heirId: 'heir-1' });
    expect(created[0]).toMatchObject({ heirId: 'heir-1' });
  });

  it('restarts an enrollment that ended in an opt-out once the person is clear again', async () => {
    const { service, updated } = enrollStub({ claimantDnc: false, existing: { id: 'enr-1', status: 'OPTED_OUT' } });
    await service.enrollLead('lead-1', 'camp-1');
    expect(updated[0]).toMatchObject({ status: 'ACTIVE', currentStepOrder: 0 });
  });
});

describe('texts and emails a person sends from the composer', () => {
  const CLAIMANT = '+19045550000';
  const SON = '+12036684030';
  function build({ claimantDnc = false, sonDnc = false } = {}) {
    const prisma: any = {
      lead: {
        findUnique: jest.fn(async () => ({
          id: 'lead-1',
          organizationId: 'org-1',
          source: 'SURPLUS',
          sellerPhone: CLAIMANT,
          sellerEmail: 'teodoro@example.com',
          surplusDetail: { email2: null },
          doNotContact: claimantDnc,
        })),
      },
      surplusHeir: {
        findUnique: jest.fn(async () => ({ name: 'Ricardo Berrios', doNotCall: sonDnc })),
        findFirst: jest.fn(async ({ where }: any) =>
          JSON.stringify(where).includes('ricardo@example.com') ? { id: 'heir-1', name: 'Ricardo Berrios', doNotCall: sonDnc } : null,
        ),
      },
      // Stops the send right after the opt-out check, so the test sees
      // whether the check let it through without stubbing the whole send.
      user: { findUnique: jest.fn(async () => { throw new Error('PAST_THE_CHECK'); }) },
    };
    const leadPhones: any = {
      resolveTo: jest.fn(async (_l: string, n: string) => n),
      heirIdForNumber: jest.fn(async (_l: string, n: string) => (n === SON ? 'heir-1' : null)),
      // The per-number flag is the next check after the opt-out, so a flag
      // here proves the opt-out let the text through.
      dncFor: jest.fn(async () => 'PAST_THE_CHECK'),
    };
    const none = {} as any;
    const config: any = { get: (k: string, f?: any) => (k === 'ALLOW_SIMULATED_SMS' ? 'true' : f) };
    const svc = new MessagesService(prisma, none, config, none, none, none, none, none, none, none, leadPhones);
    return svc;
  }

  it('texts the son on a case whose claimant opted out', async () => {
    await expect(build({ claimantDnc: true }).sendMessage('lead-1', 'Hi', 'u1', undefined, SON)).rejects.toThrow('PAST_THE_CHECK');
  });

  it('refuses a text to the claimant who opted out', async () => {
    await expect(build({ claimantDnc: true }).sendMessage('lead-1', 'Hi', 'u1', undefined, CLAIMANT)).rejects.toThrow(/Do Not Contact/);
  });

  it('refuses a text to the son once he opted out, even when the claimant has not', async () => {
    await expect(build({ sonDnc: true }).sendMessage('lead-1', 'Hi', 'u1', undefined, SON)).rejects.toThrow(/Ricardo Berrios is marked do not contact/);
  });

  it('refuses an email to an opted-out claimant (manual email never checked)', async () => {
    await expect(build({ claimantDnc: true }).sendEmailReply('lead-1', 'u1', { body: 'Hi' })).rejects.toThrow(/Do Not Contact/);
  });

  it("emails the son on that case, and refuses him once he opted out", async () => {
    await expect(build({ claimantDnc: true }).sendEmailReply('lead-1', 'u1', { body: 'Hi', to: 'ricardo@example.com' })).rejects.toThrow('PAST_THE_CHECK');
    await expect(build({ sonDnc: true }).sendEmailReply('lead-1', 'u1', { body: 'Hi', to: 'ricardo@example.com' })).rejects.toThrow(/cannot be emailed/);
  });

  it('forwards to somebody who is neither, such as a title company', async () => {
    await expect(build({ claimantDnc: true }).sendEmailReply('lead-1', 'u1', { body: 'Hi', to: 'closer@title.example' })).rejects.toThrow('PAST_THE_CHECK');
  });
});
