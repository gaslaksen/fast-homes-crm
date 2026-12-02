import { OptOutService } from './opt-out.service';

/**
 * The one opt-out. Whatever the route (a STOP, an email link, a call, a
 * box), the claimant ends up with both flags, no drips and a timeline line;
 * a person on the case ends up with theirs, and nobody else is touched.
 */

function leadRow(over: any = {}) {
  return {
    id: 'lead-1',
    doNotContact: false,
    optOutSource: null,
    surplusDetail: { id: 'sd-1', doNotCall: false },
    probateDetail: null,
    taxSaleDetail: null,
    foreclosureDetail: null,
    ...over,
  };
}

function harness({ lead = leadRow() as any, heir = null as any } = {}) {
  const prisma: any = {
    lead: { findUnique: jest.fn(async () => lead), update: jest.fn(async () => ({})) },
    surplusHeir: { findUnique: jest.fn(async () => heir), update: jest.fn(async () => ({})) },
    campaignEnrollment: { updateMany: jest.fn(async () => ({ count: 2 })) },
    dripSequence: { updateMany: jest.fn(async () => ({ count: 0 })) },
    activity: { create: jest.fn(async () => ({})) },
    user: { findUnique: jest.fn(async () => ({ firstName: 'Ian', lastName: 'Lee' })) },
  };
  return { svc: new OptOutService(prisma), prisma };
}

describe('OptOutService.optOutLead', () => {
  it('sets both flags, ends only the claimant drips, and says how on the timeline', async () => {
    const { svc, prisma } = harness();
    const out = await svc.optOutLead('lead-1', { source: 'text', reason: 'Twilio STOP reply' });

    expect(out).toEqual({ changed: true, enrollmentsEnded: 2 });
    const data = prisma.lead.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      doNotContact: true,
      autoRespond: false,
      optOutSource: 'text',
      status: 'DNC',
      surplusDetail: { update: { doNotCall: true } },
    });
    expect(data.unsubscribedAt).toBeInstanceOf(Date);
    // Claimant only: the relatives' enrollments (heirId set) are left alone.
    expect(prisma.campaignEnrollment.updateMany).toHaveBeenCalledWith({
      where: { leadId: 'lead-1', heirId: null, status: { notIn: ['REMOVED', 'COMPLETED', 'OPTED_OUT'] } },
      data: { status: 'OPTED_OUT', nextSendAt: null },
    });
    expect(prisma.dripSequence.updateMany.mock.calls[0][0].where).toEqual({ leadId: 'lead-1', status: 'ACTIVE' });
    expect(prisma.activity.create.mock.calls[0][0].data).toMatchObject({
      leadId: 'lead-1',
      type: 'OPTED_OUT',
      description: 'Claimant opted out by text',
    });
  });

  it('keeps the status a person chose when a person ticked the box', async () => {
    const { svc, prisma } = harness();
    await svc.optOutLead('lead-1', { source: 'team', userId: 'u1' });
    const data = prisma.lead.update.mock.calls[0][0].data;
    expect(data.status).toBeUndefined();
    expect(data.optOutSource).toBe('team');
    expect(prisma.activity.create.mock.calls[0][0].data.description).toBe('Claimant marked do not contact by Ian Lee');
    expect(prisma.activity.create.mock.calls[0][0].data.userId).toBe('u1');
  });

  it('marks whichever file the lead has', async () => {
    const { svc, prisma } = harness({
      lead: leadRow({ surplusDetail: null, probateDetail: { id: 'pd-1', doNotCall: false } }),
    });
    await svc.optOutLead('lead-1', { source: 'email' });
    const data = prisma.lead.update.mock.calls[0][0].data;
    expect(data.probateDetail).toEqual({ update: { doNotCall: true } });
    expect(data.surplusDetail).toBeUndefined();
  });

  it('a second STOP still sweeps drips but logs nothing new and keeps the first stamp', async () => {
    const { svc, prisma } = harness({
      lead: leadRow({ doNotContact: true, optOutSource: 'team', surplusDetail: { id: 'sd-1', doNotCall: true } }),
    });
    const out = await svc.optOutLead('lead-1', { source: 'text' });
    expect(out.changed).toBe(false);
    const data = prisma.lead.update.mock.calls[0][0].data;
    expect(data.unsubscribedAt).toBeUndefined();
    // A person's opt-out stays a person's: a later START must not undo it.
    expect(data.optOutSource).toBe('team');
    expect(prisma.campaignEnrollment.updateMany).toHaveBeenCalled();
    expect(prisma.activity.create).not.toHaveBeenCalled();
  });

  it('heals a lead whose file was never marked', async () => {
    const { svc, prisma } = harness({ lead: leadRow({ doNotContact: true, optOutSource: 'text' }) });
    const out = await svc.optOutLead('lead-1', { source: 'text' });
    expect(out.changed).toBe(true);
    expect(prisma.lead.update.mock.calls[0][0].data.surplusDetail).toEqual({ update: { doNotCall: true } });
  });
});

describe('OptOutService.optOutHeir', () => {
  const son = { id: 'heir-1', name: 'Robert Kessler', doNotCall: false, optOutSource: null, surplusDetail: { leadId: 'lead-1' } };

  it('marks only that person and ends only their drips', async () => {
    const { svc, prisma } = harness({ heir: son });
    const out = await svc.optOutHeir('heir-1', { source: 'email' });
    expect(out).toMatchObject({ changed: true, leadId: 'lead-1' });
    expect(prisma.surplusHeir.update.mock.calls[0][0].data).toMatchObject({ doNotCall: true, optOutSource: 'email' });
    expect(prisma.campaignEnrollment.updateMany.mock.calls[0][0].where).toMatchObject({ heirId: 'heir-1' });
    expect(prisma.lead.update).not.toHaveBeenCalled();
    expect(prisma.activity.create.mock.calls[0][0].data.description).toBe('Robert Kessler unsubscribed by email');
  });
});

describe('OptOutService opt back in', () => {
  it('a START clears a text opt-out on the lead and its file', async () => {
    const { svc, prisma } = harness({
      lead: leadRow({ doNotContact: true, optOutSource: 'text', surplusDetail: { id: 'sd-1', doNotCall: true } }),
    });
    const out = await svc.optInLead('lead-1', { viaText: true });
    expect(out.changed).toBe(true);
    expect(prisma.lead.update.mock.calls[0][0].data).toEqual({
      doNotContact: false,
      optOutSource: null,
      surplusDetail: { update: { doNotCall: false } },
    });
    // Nobody is put back on a drip by a START.
    expect(prisma.campaignEnrollment.updateMany).not.toHaveBeenCalled();
  });

  it('a START leaves an opt-out a person, a call or an email link set', async () => {
    for (const source of ['team', 'call', 'email', null]) {
      const { svc, prisma } = harness({
        lead: leadRow({ doNotContact: true, optOutSource: source, surplusDetail: { id: 'sd-1', doNotCall: true } }),
      });
      const out = await svc.optInLead('lead-1', { viaText: true });
      expect(out).toEqual({ changed: false, kept: true });
      expect(prisma.lead.update).not.toHaveBeenCalled();
    }
  });

  it('a person unticking the box clears any source', async () => {
    const { svc, prisma } = harness({
      lead: leadRow({ doNotContact: true, optOutSource: 'email', surplusDetail: { id: 'sd-1', doNotCall: true } }),
    });
    expect((await svc.setLeadByTeam('lead-1', false, 'u1')).changed).toBe(true);
    expect(prisma.lead.update.mock.calls[0][0].data.doNotContact).toBe(false);
  });

  it("a relative's START undoes only their own text opt-out", async () => {
    const { svc, prisma } = harness({
      heir: { id: 'heir-1', name: 'Robert', doNotCall: true, optOutSource: 'team', surplusDetail: { leadId: 'lead-1' } },
    });
    expect(await svc.optInHeir('heir-1', { viaText: true })).toEqual({ changed: false, kept: true });
    expect(prisma.surplusHeir.update).not.toHaveBeenCalled();
  });
});
