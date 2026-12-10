import { SurplusStage } from '@fast-homes/shared';
import { easternToday, inLettersWindow, isClaimFiledStage, letterDayLabel } from './surplus-letters.util';

describe('surplus letters view helpers', () => {
  it('takes day 50 through day 330 after the sale, both ends included', () => {
    expect(inLettersWindow(49)).toBe(false);
    expect(inLettersWindow(50)).toBe(true);
    expect(inLettersWindow(100)).toBe(true);
    expect(inLettersWindow(111)).toBe(true);
    expect(inLettersWindow(151)).toBe(true);
    expect(inLettersWindow(330)).toBe(true);
    expect(inLettersWindow(331)).toBe(false);
    expect(inLettersWindow(null)).toBe(false);
  });

  it('counts our claim as filed from Claim Filed onward, never before or when dead', () => {
    expect(isClaimFiledStage(SurplusStage.PACKAGE_NOTARIZED)).toBe(false);
    expect(isClaimFiledStage(SurplusStage.CLAIM_FILED)).toBe(true);
    expect(isClaimFiledStage(SurplusStage.AWAITING_DISBURSEMENT)).toBe(true);
    expect(isClaimFiledStage(SurplusStage.PAID)).toBe(true);
    expect(isClaimFiledStage(SurplusStage.DEAD)).toBe(false);
    expect(isClaimFiledStage(null)).toBe(false);
  });

  it('labels the day in Eastern, so a 9pm tick is still that day', () => {
    // 02:30 UTC on Dec 3 is 9:30pm Dec 2 in New York.
    expect(letterDayLabel(new Date('2026-12-03T02:30:00Z'))).toBe('Wed 12/2/2026');
    expect(easternToday(new Date('2026-12-03T02:30:00Z'))).toBe('2026-12-02');
    // Noon UTC storage reads as the same day.
    expect(letterDayLabel(new Date('2026-12-02T12:00:00Z'))).toBe('Wed 12/2/2026');
  });
});
