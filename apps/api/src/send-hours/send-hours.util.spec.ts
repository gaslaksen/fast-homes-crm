import {
  CT,
  ET,
  HT,
  MAINLAND_ZONES,
  MT,
  PT,
  effectiveWindow,
  isAllowed,
  localMinutes,
  nextAllowed,
  recipientZones,
  sendTimeFor,
  spreadMinutes,
  zonesForAddress,
  zonesForNumber,
} from './send-hours.util';

const at = (iso: string) => new Date(iso);

describe('where the recipient may be', () => {
  it('reads the area code', () => {
    expect(zonesForNumber('+19045550100')).toEqual([ET]); // Jacksonville
    expect(zonesForNumber('(312) 555-0100')).toEqual([CT]); // Chicago
    expect(zonesForNumber('2135550100')).toEqual([PT]); // Los Angeles
    expect(zonesForNumber('16025550100')).toEqual(['America/Phoenix']);
    expect(zonesForNumber('8085550100')).toEqual([HT]);
    expect(zonesForNumber('9155550100')).toEqual([MT]); // El Paso
    expect(zonesForNumber('8505550100')).toEqual([ET, CT]); // the panhandle
    expect(zonesForNumber('5555550100')).toEqual([]); // not a real area code
    expect(zonesForNumber('')).toEqual([]);
  });

  it('reads the address, narrowing Florida by ZIP', () => {
    expect(zonesForAddress('FL', '32202')).toEqual([ET]); // Jacksonville
    expect(zonesForAddress('FL', '32501')).toEqual([CT]); // Pensacola
    expect(zonesForAddress('fl', null)).toEqual([ET, CT]);
    expect(zonesForAddress('CT')).toEqual([ET]);
    expect(zonesForAddress('TX')).toEqual([CT, MT]);
    expect(zonesForAddress('ONTARIO')).toEqual([]);
  });

  it('counts every zone an address and a number point to', () => {
    expect(recipientZones({ state: 'FL', zip: '32202', phone: '3125550100' }).sort()).toEqual([CT, ET].sort());
    expect(recipientZones({ state: 'FL', zip: '32202', phone: '9045550100' })).toEqual([ET]);
  });

  it('assumes every mainland zone when nothing is known', () => {
    expect(recipientZones({})).toEqual(MAINLAND_ZONES);
    expect(recipientZones({ state: 'ONTARIO', phone: '5555550100' })).toEqual(MAINLAND_ZONES);
  });
});

describe('9 AM to 8 PM where they are', () => {
  it('reads the local clock, daylight saving included', () => {
    expect(localMinutes(at('2026-07-01T13:00:00Z'), ET)).toBe(9 * 60); // EDT
    expect(localMinutes(at('2026-12-01T14:00:00Z'), ET)).toBe(9 * 60); // EST
  });

  it('allows 9:00 and 7:59 PM, not 8:59 AM or 8:00 PM', () => {
    expect(isAllowed(at('2026-12-02T14:00:00Z'), [ET])).toBe(true); // 9:00 AM EST
    expect(isAllowed(at('2026-12-02T13:59:00Z'), [ET])).toBe(false);
    expect(isAllowed(at('2026-12-03T00:59:00Z'), [ET])).toBe(true); // 7:59 PM
    expect(isAllowed(at('2026-12-03T01:00:00Z'), [ET])).toBe(false); // 8:00 PM
  });

  it('must hold in every zone', () => {
    // 9:30 AM Eastern is 8:30 AM Central.
    expect(isAllowed(at('2026-12-02T14:30:00Z'), [ET, CT])).toBe(false);
    expect(isAllowed(at('2026-12-02T15:00:00Z'), [ET, CT])).toBe(true);
  });

  it('a text due at 11 PM Eastern goes at 9 AM Eastern the next day', () => {
    expect(nextAllowed(at('2026-12-03T04:00:00Z'), [ET]).toISOString()).toBe('2026-12-03T14:00:00.000Z');
  });

  it('with nothing known, waits for 9 AM Pacific and stops at 8 PM Eastern', () => {
    expect(nextAllowed(at('2026-12-02T14:00:00Z'), MAINLAND_ZONES).toISOString()).toBe('2026-12-02T17:00:00.000Z');
    expect(nextAllowed(at('2026-12-03T01:00:00Z'), MAINLAND_ZONES).toISOString()).toBe('2026-12-03T17:00:00.000Z');
  });

  it('finds the overlap for Hawaii and Eastern together', () => {
    const t = nextAllowed(at('2026-12-02T12:00:00Z'), [ET, HT]);
    expect(isAllowed(t, [ET, HT])).toBe(true);
    expect(t.toISOString()).toBe('2026-12-02T19:00:00.000Z'); // 9 AM Hawaii, 2 PM Eastern
  });

  it('crosses the spring-forward night correctly', () => {
    // 10 PM EST on Saturday 7 March 2026; clocks jump at 2 AM.
    expect(nextAllowed(at('2026-03-08T03:00:00Z'), [ET]).toISOString()).toBe('2026-03-08T13:00:00.000Z'); // 9 AM EDT
  });
});

describe('a step window', () => {
  it('can narrow the house hours', () => {
    expect(effectiveWindow('10:00', '17:00')).toEqual({ start: 600, end: 1020 });
  });

  it('can never widen them', () => {
    expect(effectiveWindow('06:00', '22:00')).toEqual({ start: 540, end: 1200 });
  });

  it('is ignored when blank, backwards or wholly at night', () => {
    expect(effectiveWindow('', '')).toEqual({ start: 540, end: 1200 });
    expect(effectiveWindow('18:00', '09:00')).toEqual({ start: 540, end: 1200 });
    expect(effectiveWindow('21:00', '23:00')).toEqual({ start: 540, end: 1200 });
  });
});

describe('sends held overnight', () => {
  it('are spread across the first hour, the same slot every time', () => {
    const t = sendTimeFor(at('2026-12-03T04:00:00Z'), [ET], undefined, 'enr-1');
    const minutesAfterNine = (t.getTime() - at('2026-12-03T14:00:00Z').getTime()) / 60_000;
    expect(minutesAfterNine).toBe(spreadMinutes('enr-1'));
    expect(minutesAfterNine).toBeGreaterThanOrEqual(0);
    expect(minutesAfterNine).toBeLessThan(60);
    expect(sendTimeFor(at('2026-12-03T04:00:00Z'), [ET], undefined, 'enr-1')).toEqual(t);
  });

  it('a time already inside the hours is left exactly as it was', () => {
    const noon = at('2026-12-02T17:00:00Z');
    expect(sendTimeFor(noon, [ET], undefined, 'enr-1')).toBe(noon);
  });
});
