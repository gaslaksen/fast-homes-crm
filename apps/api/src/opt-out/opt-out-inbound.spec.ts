import { MessagesService } from '../messages/messages.service';

/**
 * A reply that asks us to stop is honoured for whoever sent it, saved to the
 * thread so the team sees it, and never answered.
 */

function build({ heirId = null as string | null, leadIds = ['lead-1'], heirIds = [] as string[] } = {}) {
  const prisma: any = {
    lead: {
      findUnique: jest.fn(async () => ({
        id: 'lead-1',
        source: 'SURPLUS',
        sellerPhone: '+19045550000',
        messages: [],
        organization: { name: 'Org' },
      })),
      update: jest.fn(async () => ({})),
    },
    surplusHeir: { update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({})) },
    message: { create: jest.fn(async ({ data }: any) => ({ id: 'msg-1', ...data })) },
    activity: { create: jest.fn(async () => ({})) },
  };
  const leadPhones: any = {
    findLeadByPhone: jest.fn(async () => ({ leadId: 'lead-1', heirId, isPrimary: !heirId })),
    findOptOutTargets: jest.fn(async () => ({ leadIds, heirIds })),
  };
  const optOut: any = {
    optOutLead: jest.fn(async () => ({ changed: true, enrollmentsEnded: 1 })),
    optOutHeir: jest.fn(async () => ({ changed: true, enrollmentsEnded: 1, leadId: 'lead-1' })),
  };
  const push: any = { notifyNewMessage: jest.fn(async () => undefined) };
  const campaigns: any = { handleReply: jest.fn() };
  const none = {} as any;
  const config: any = { get: (k: string, f?: any) => (k === 'ALLOW_SIMULATED_SMS' ? 'true' : f) };
  const svc = new MessagesService(
    prisma, none, config, none, campaigns, none, none, push, none, none, leadPhones, undefined, optOut,
  );
  const sms = jest.fn(async () => ({ sid: 'SM1' }));
  (svc as any).smsProvider = { sendSms: sms };
  return { svc, prisma, optOut, push, campaigns, sms };
}

const inbound = (body: string, from = '+19045550000') => ({ MessageSid: 'SM-in', From: from, To: '+19045551111', Body: body });

describe('an opt-out reply', () => {
  it('"please stop texting me" opts the claimant out, is saved, and gets one confirmation', async () => {
    const { svc, prisma, optOut, push, campaigns, sms } = build();
    const out = await svc.handleInboundMessage(inbound('Please stop texting me'));

    expect(out).toMatchObject({ success: true, optOut: true, messageId: 'msg-1' });
    expect(optOut.optOutLead).toHaveBeenCalledWith('lead-1', expect.objectContaining({ source: 'text' }));
    expect(prisma.message.create.mock.calls[0][0].data).toMatchObject({ direction: 'INBOUND', body: 'Please stop texting me' });
    expect(push.notifyNewMessage).toHaveBeenCalled();
    // Not engagement: no drip pause, which would also stop the relatives.
    expect(campaigns.handleReply).not.toHaveBeenCalled();
    expect(sms).toHaveBeenCalledTimes(1);
    expect((sms.mock.calls[0] as any[])[2]).toMatch(/unsubscribed/);
  });

  it('a bare STOP is saved but not confirmed: Twilio answers that one itself', async () => {
    const { svc, prisma, sms, optOut } = build();
    // The webhook already opted the number out, so nothing changes here.
    optOut.optOutLead.mockResolvedValue({ changed: false, enrollmentsEnded: 0 });
    await svc.handleInboundMessage(inbound('STOP'));
    expect(prisma.message.create).toHaveBeenCalled();
    expect(sms).not.toHaveBeenCalled();
  });

  it("the son's stop opts out only the son", async () => {
    const { svc, optOut } = build({ heirId: 'heir-1', leadIds: [], heirIds: ['heir-1'] });
    await svc.handleInboundMessage(inbound('Take me off your list', '+12036684030'));
    expect(optOut.optOutHeir).toHaveBeenCalledWith('heir-1', expect.objectContaining({ source: 'text' }));
    expect(optOut.optOutLead).not.toHaveBeenCalled();
  });

  it('opts out the matched person when the number sweep finds nobody', async () => {
    const { svc, optOut } = build({ heirId: 'heir-1', leadIds: [], heirIds: [] });
    await svc.handleInboundMessage(inbound('remove me', '+12036684030'));
    expect(optOut.optOutHeir).toHaveBeenCalledWith('heir-1', expect.objectContaining({ source: 'text' }));
  });
});
