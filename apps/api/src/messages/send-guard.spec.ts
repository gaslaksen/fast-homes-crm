import { MessagesService } from './messages.service';
import { SendRefusedError, numberSpellings, permanentProviderCode, sameWords } from './send-guard';

/**
 * The guards on automated texts in sendMessage. Written after a text drip
 * retried three Puerto Rico numbers Twilio refuses 15 times each, and the
 * thread showed all 45 as the AI agent sending under "AI paused".
 */
function build(opts: { held?: boolean; recent?: { body: string }[]; providerError?: any } = {}) {
  const created: any[] = [];
  const prisma: any = {
    lead: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'lead1',
        source: 'PROPERTY_LEADS',
        sellerPhone: '+17875550101',
        doNotContact: false,
        complianceFooterSentAt: new Date(),
        sendsHeldAt: opts.held ? new Date() : null,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    message: {
      findMany: jest.fn().mockResolvedValue(opts.recent ?? []),
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return { id: `m${created.length}`, ...data };
      }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  const leadPhones: any = {
    resolveTo: jest.fn(async (_l: string, n: string) => n),
    heirIdForNumber: jest.fn().mockResolvedValue(null),
    dncFor: jest.fn().mockResolvedValue(null),
  };
  const phoneNumbers: any = { resolveForLead: jest.fn().mockResolvedValue('+19045550000') };
  const leadsService: any = { recordTouch: jest.fn().mockResolvedValue(undefined) };
  const dripService: any = { cancelByLeadId: jest.fn().mockResolvedValue(undefined) };
  const config: any = { get: (k: string, fallback?: any) => (k === 'ALLOW_SIMULATED_SMS' ? 'true' : fallback) };
  const none = {} as any;
  const service = new MessagesService(
    prisma, none, config, dripService, none, leadsService, none, none, none, phoneNumbers, leadPhones,
  );
  const sendSms = jest.fn(async () => {
    if (opts.providerError) throw opts.providerError;
    return { sid: 'SM1' };
  });
  (service as any).smsProvider = { sendSms };
  return { service, prisma, created, sendSms };
}

describe('Stop all automated sends', () => {
  it('refuses an automated text before anything is written or sent', async () => {
    const { service, created, sendSms } = build({ held: true });
    await expect(service.sendMessage('lead1', 'Hello', undefined, undefined, undefined, 'drip')).rejects.toMatchObject({
      kind: 'held',
    });
    expect(created).toHaveLength(0);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it('still lets a person text by hand', async () => {
    const { service, sendSms } = build({ held: true });
    await service.sendMessage('lead1', 'Hello from Ian', 'user1');
    expect(sendSms).toHaveBeenCalledTimes(1);
  });
});

describe('duplicate guard', () => {
  it('refuses the same words to the same phone within the day', async () => {
    const { service, prisma, sendSms } = build({ recent: [{ body: 'Hi Alberto,  are you there?' }] });
    await expect(service.sendMessage('lead1', 'Hi Alberto, are you there?', undefined, undefined, undefined, 'drip'))
      .rejects.toMatchObject({ kind: 'duplicate' });
    expect(sendSms).not.toHaveBeenCalled();
    // Looks across every spelling of the number, a day back, and ignores
    // FAILED rows that never reached Twilio. One with a sid (undelivered,
    // filtered by the carrier) still counts.
    const where = prisma.message.findMany.mock.calls[0][0].where;
    expect(where.to.in).toEqual(expect.arrayContaining(['+17875550101', '7875550101']));
    expect(where.OR).toEqual([{ status: { not: 'FAILED' } }, { twilioSid: { not: null } }]);
    expect(Date.now() - where.createdAt.gte.getTime()).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1000);
  });

  it('lets different words through', async () => {
    const { service, sendSms } = build({ recent: [{ body: 'Something else' }] });
    await service.sendMessage('lead1', 'Hi Alberto', undefined, undefined, undefined, 'drip');
    expect(sendSms).toHaveBeenCalledTimes(1);
  });

  it('does not stop a person resending by hand', async () => {
    const { service, prisma, sendSms } = build({ recent: [{ body: 'Hi Alberto' }] });
    await service.sendMessage('lead1', 'Hi Alberto', 'user1');
    expect(prisma.message.findMany).not.toHaveBeenCalled();
    expect(sendSms).toHaveBeenCalledTimes(1);
  });
});

describe('provider refusals', () => {
  it('marks a region refusal as permanent, so senders stop instead of retrying', async () => {
    const err = Object.assign(new Error('Permission to send an SMS has not been enabled for the region'), { code: 21408 });
    const { service, prisma } = build({ providerError: err });
    const p = service.sendMessage('lead1', 'Hi', undefined, undefined, undefined, 'drip');
    await expect(p).rejects.toBeInstanceOf(SendRefusedError);
    await expect(p).rejects.toMatchObject({ kind: 'blocked' });
    expect(prisma.message.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'FAILED' } }));
  });

  it('leaves a passing failure as an ordinary error to retry', async () => {
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const { service } = build({ providerError: err });
    const p = service.sendMessage('lead1', 'Hi', undefined, undefined, undefined, 'drip');
    await expect(p).rejects.not.toBeInstanceOf(SendRefusedError);
  });
});

describe('message source', () => {
  it('records what sent a text nobody typed', async () => {
    const { service, created } = build();
    await service.sendMessage('lead1', 'Drip words', undefined, undefined, undefined, 'drip');
    await service.sendMessage('lead1', 'Other words', undefined);
    await service.sendMessage('lead1', 'Typed words', 'user1');
    expect(created.map((c) => c.source)).toEqual(['drip', 'auto', null]);
  });
});

describe('helpers', () => {
  it('spells a number every way the table holds it', () => {
    expect(numberSpellings('+17875550101').sort()).toEqual(['+17875550101', '17875550101', '7875550101'].sort());
  });
  it('compares words ignoring spacing only', () => {
    expect(sameWords(' a  b ', 'a b')).toBe(true);
    expect(sameWords('a b', 'a c')).toBe(false);
  });
  it('knows the permanent Twilio codes and nothing else', () => {
    expect(permanentProviderCode({ code: 21408 })).toBe(21408);
    expect(permanentProviderCode({ code: 21610 })).toBe(21610);
    expect(permanentProviderCode({ code: 20429 })).toBeNull();
    expect(permanentProviderCode(new Error('x'))).toBeNull();
  });
});
