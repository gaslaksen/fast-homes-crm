import { afterDelivery, needsLookup, textRefusal } from './text-reach.util';
import { TextReachService } from './text-reach.service';
import { CampaignExecutionService } from '../campaigns/campaign-execution.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Automated texts stop going to landlines and to numbers Twilio says texts do
 * not reach. In the Nov 27 to Dec 15 log, 3,317 of 9,887 texts went to a
 * number that had already failed for good.
 */

describe('textRefusal', () => {
  it('lets an unknown or mobile number through', () => {
    expect(textRefusal(null)).toBeNull();
    expect(textRefusal({ lineType: 'mobile' })).toBeNull();
    expect(textRefusal({ lineType: 'nonFixedVoip' })).toBeNull();
  });

  it('refuses a landline and a number blocked by a delivery error', () => {
    expect(textRefusal({ lineType: 'landline' })).toMatch(/landline/);
    expect(textRefusal({ lineType: 'mobile', textBlockedCode: 30006 })).toMatch(/30006/);
  });
});

describe('needsLookup', () => {
  const now = new Date('2026-12-15T12:00:00Z');
  it('looks up a number never checked, or checked over 180 days ago', () => {
    expect(needsLookup(null, now)).toBe(true);
    expect(needsLookup({ lookedUpAt: new Date('2026-05-01T00:00:00Z') }, now)).toBe(true);
    expect(needsLookup({ lookedUpAt: new Date('2026-12-01T00:00:00Z') }, now)).toBe(false);
  });
});

describe('afterDelivery', () => {
  const now = new Date('2026-12-15T12:00:00Z');

  it('blocks on the first hard failure', () => {
    expect(afterDelivery(null, 'undelivered', 30006, now)).toEqual({ textBlockedCode: 30006, textBlockedAt: now });
    expect(afterDelivery(null, 'failed', 30005, now)).toMatchObject({ textBlockedCode: 30005 });
  });

  it('blocks a soft failure only the second time in a row', () => {
    expect(afterDelivery(null, 'undelivered', 30007, now)).toEqual({ softFailures: 1 });
    expect(afterDelivery({ softFailures: 1 }, 'undelivered', 30007, now)).toEqual({
      textBlockedCode: 30007,
      textBlockedAt: now,
      softFailures: 2,
    });
  });

  it('keeps an existing block and its time on a later soft failure', () => {
    expect(afterDelivery({ textBlockedCode: 30006, softFailures: 0 }, 'undelivered', 30003, now)).toEqual({ softFailures: 1 });
  });

  it('clears everything once a text is delivered', () => {
    expect(afterDelivery({ textBlockedCode: 30007, softFailures: 2 }, 'delivered', null, now)).toEqual({
      textBlockedCode: null,
      textBlockedAt: null,
      softFailures: 0,
    });
    // Nothing to clear, nothing written.
    expect(afterDelivery({ softFailures: 0 }, 'delivered', null, now)).toBeNull();
  });

  it('ignores errors that are not about the number, and statuses on the way', () => {
    expect(afterDelivery(null, 'undelivered', 30001, now)).toBeNull();
    expect(afterDelivery(null, 'sent', null, now)).toBeNull();
  });
});

describe('TextReachService', () => {
  function stub(row: any, env: Record<string, string> = {}) {
    const writes: any[] = [];
    const prisma = {
      phoneLineCheck: {
        findUnique: jest.fn(async () => row),
        upsert: jest.fn(async (q: any) => { writes.push(q); return { ...row, ...q.create, ...q.update }; }),
      },
    } as unknown as PrismaService;
    const config = { get: (k: string) => ({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', ...env } as any)[k] };
    const svc = new TextReachService(prisma, config as any);
    const fetch = jest.fn(async () => ({ lineTypeIntelligence: { type: 'landline', carrier_name: 'AT&T' } }));
    (svc as any).client = { lookups: { v2: { phoneNumbers: () => ({ fetch }) } } };
    return { svc, writes, fetch };
  }

  it('looks a new number up once and refuses a landline', async () => {
    const { svc, writes, fetch } = stub(null);
    expect(await svc.refusalFor('(904) 555-1234')).toMatch(/landline/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(writes[0].where.number).toBe('+19045551234');
    expect(writes[0].create).toMatchObject({ lineType: 'landline', carrierName: 'AT&T' });
  });

  it('does not look up a number already checked', async () => {
    const { svc, fetch } = stub({ lineType: 'mobile', lookedUpAt: new Date() });
    expect(await svc.refusalFor('+19045551234')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('buys no lookup when turned off or in test mode', async () => {
    for (const env of [{ SMS_LINE_LOOKUP: 'false' }, { SMS_TEST_MODE: 'true' }]) {
      const { svc, fetch } = stub(null, env);
      expect(await svc.refusalFor('+19045551234')).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it('lets the text go when the lookup fails', async () => {
    const { svc, fetch } = stub(null);
    fetch.mockRejectedValueOnce(new Error('Twilio down'));
    expect(await svc.refusalFor('+19045551234')).toBeNull();
  });

  it('records a landline failure from the delivery webhook', async () => {
    const { svc, writes } = stub(null);
    await svc.recordDelivery('+19045551234', 'undelivered', 30006);
    expect(writes[0].create).toMatchObject({ number: '+19045551234', textBlockedCode: 30006 });
  });
});

describe('drip text steps', () => {
  function sendStub({ heir = null as any, blocked = new Set<string>() } = {}) {
    const texts: any[] = [];
    const prisma = {
      surplusHeir: { findUnique: jest.fn(async () => heir) },
      surplusDetail: { findUnique: jest.fn(async () => null) },
      lead: { findUnique: jest.fn(async () => ({ sendsHeldAt: null })) },
      message: { findFirst: jest.fn(async () => null) },
    } as unknown as PrismaService;
    const messages = {
      sendMessage: jest.fn(async (...args: any[]) => { texts.push(args); return { id: 'm-1' }; }),
    };
    const textReach = {
      refusalFor: jest.fn(async (n: string) => (blocked.has(n) ? 'This number is a landline and cannot take texts' : null)),
    };
    const svc = new CampaignExecutionService(
      prisma, { get: () => undefined } as any, messages as any, { recordTouch: jest.fn() } as any, {} as any,
      undefined, undefined, textReach as any,
    );
    return { svc, texts };
  }
  const lead = { id: 'lead-1', organizationId: 'org-1', source: 'PROBATE', sellerPhone: '+19045550000', doNotContact: false };
  const dispatch = (svc: any, heirId: string | null = null) =>
    svc.dispatch({ id: 'enr-1', heirId, campaign: {} }, lead, { channel: 'TEXT' }, 'Hello', undefined);

  it("skips the claimant's step when the primary is a landline, so emails still go", async () => {
    const { svc, texts } = sendStub({ blocked: new Set(['+19045550000']) });
    const out = await dispatch(svc);
    expect(out.kind).toBe('SKIPPED');
    expect(out.reason).toMatch(/landline.*primary/);
    expect(texts).toHaveLength(0);
  });

  it('texts the claimant as before when the primary can take texts', async () => {
    const { svc, texts } = sendStub();
    expect((await dispatch(svc)).kind).toBe('SENT');
    expect(texts).toHaveLength(1);
  });

  it("moves a person on the case to their next number past a landline", async () => {
    const heir = { id: 'heir-1', name: 'Ann Lee', phone1: '2035550001', phone2: '2035550002', surplusDetail: { leadId: 'lead-1' } };
    const { svc, texts } = sendStub({ heir, blocked: new Set(['2035550001']) });
    expect((await dispatch(svc, 'heir-1')).kind).toBe('SENT');
    expect(texts[0][4]).toBe('2035550002');
  });

  it('skips a person whose every number is unreachable, with the reason', async () => {
    const heir = { id: 'heir-1', name: 'Ann Lee', phone1: '2035550001', surplusDetail: { leadId: 'lead-1' } };
    const { svc, texts } = sendStub({ heir, blocked: new Set(['2035550001']) });
    const out = await dispatch(svc, 'heir-1');
    expect(out.kind).toBe('SKIPPED');
    expect(out.reason).toMatch(/Ann Lee has no number a text can reach/);
    expect(texts).toHaveLength(0);
  });
});
