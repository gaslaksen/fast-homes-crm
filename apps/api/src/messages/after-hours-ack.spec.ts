import { MessagesService } from './messages.service';
import { SendHoursService } from '../send-hours/send-hours.service';

/**
 * The after-hours acknowledgement promises a reply in the morning, so it may
 * only go to a lead the morning auto-response will actually answer. It used to
 * go to everyone, which meant claimants (auto-respond off) got a bot text at
 * 3am and then nothing.
 */
function build(lead: any, canAutoRespond: boolean) {
  const prisma: any = {
    dripSettings: { findUnique: jest.fn().mockResolvedValue({ demoMode: false }) },
    lead: { findUnique: jest.fn().mockResolvedValue(lead) },
  };
  const config: any = {
    get: (key: string, fallback?: any) => (key === 'ALLOW_SIMULATED_SMS' ? 'true' : fallback),
  };
  const none = {} as any;
  // A Jacksonville seller: Eastern only, so 9 AM Eastern opens the window.
  const sendHours = new SendHoursService({
    lead: { findUnique: jest.fn().mockResolvedValue({ propertyState: 'FL', propertyZip: '32202', sellerPhone: '+19045550100' }) },
  } as any);
  const service = new MessagesService(
    prisma, none, config, none, none, none, none, none, none, none, none, undefined, undefined, sendHours,
  );
  jest.spyOn(service as any, 'canAutoRespond').mockResolvedValue(canAutoRespond);
  jest.spyOn(service as any, 'replyToFor').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'sendAutoResponse').mockResolvedValue(null);
  const send = jest.spyOn(service, 'sendMessage').mockResolvedValue({} as any);
  return { service, send };
}

describe('MessagesService after-hours acknowledgement', () => {
  beforeEach(() => {
    // 3am Eastern, outside send hours.
    jest.useFakeTimers({ now: new Date('2026-10-17T07:00:00Z') });
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('is not sent to a lead with auto-respond off, such as a surplus claimant', async () => {
    const { service, send } = build(
      { id: 'lead-claimant', source: 'SURPLUS', sellerFirstName: 'Ann', autoRespond: false },
      false,
    );
    await (service as any).scheduleAutoResponse('lead-claimant', {});
    expect(send).not.toHaveBeenCalled();
  });

  it('is still sent to a seller the morning reply will answer', async () => {
    const { service, send } = build(
      { id: 'lead-seller', source: 'PROPERTY_LEADS', sellerFirstName: 'Bob', autoRespond: true },
      true,
    );
    await (service as any).scheduleAutoResponse('lead-seller', {});
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('lead-seller');
  });

  it("holds the full reply until 9am in the seller's own time instead of sending it at once", async () => {
    const { service } = build(
      { id: 'lead-seller', source: 'PROPERTY_LEADS', sellerFirstName: 'Bob', autoRespond: true },
      true,
    );
    const reply = (service as any).sendAutoResponse as jest.Mock;
    await (service as any).scheduleAutoResponse('lead-seller', {});

    // 3am to 8:59am Eastern: still held (the old rule let it go at 6am).
    await jest.advanceTimersByTimeAsync(6 * 60 * 60 * 1000 - 60_000);
    expect(reply).not.toHaveBeenCalled();

    // Sent within the first hour after 9am (sends held overnight are spread).
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('sends after 8pm only the acknowledgment, and the reply next morning', async () => {
    jest.setSystemTime(new Date('2026-10-17T00:30:00Z')); // 8:30pm Eastern
    const { service, send } = build(
      { id: 'lead-seller', source: 'PROPERTY_LEADS', sellerFirstName: 'Bob', autoRespond: true },
      true,
    );
    const reply = (service as any).sendAutoResponse as jest.Mock;
    await (service as any).scheduleAutoResponse('lead-seller', {});
    expect(send).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(reply).not.toHaveBeenCalled();
  });
});
