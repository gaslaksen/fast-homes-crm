import { surplusDisbursement, surplusFeeSchedule, surplusFeeScheduleLabel } from '@fast-homes/shared';

/**
 * The disbursement arithmetic is what the claimant signs, so it is pinned:
 * the fee is a percent of the check, expenses come out of the company's
 * share unless the agreement passes them to the claimant, and passing them
 * counts toward the Florida cap alongside the fee.
 */
describe('surplusFeeSchedule', () => {
  it('charges a flat 30% from the $5,000 floor through $100,000 and above', () => {
    expect(surplusFeeSchedule(5000).fee).toBe(1500);
    expect(surplusFeeSchedule(10000).fee).toBe(3000);
    expect(surplusFeeSchedule(75000).fee).toBe(22500);
    expect(surplusFeeSchedule(100000).fee).toBe(30000);
    expect(surplusFeeSchedule(150000).fee).toBe(45000);
  });

  it('shows the arithmetic as one line', () => {
    const r = surplusFeeSchedule(75000);
    expect(r.label).toBe('30% of $75,000');
    expect(r.breakdown).toEqual([{ from: 0, to: 75000, pct: 30, amount: 22500 }]);
    expect(r.effectivePct).toBe(30);
    expect(r.capped).toBe(false);
  });

  it('reduces to the legal cap where one applies, per section 3(f)', () => {
    const r = surplusFeeSchedule(75000, { capPct: 12 });
    expect(r.fee).toBe(9000);
    expect(r.capped).toBe(true);
    expect(r.label).toBe('12% cap');
    expect(r.effectivePct).toBe(12);
  });

  it('is not reduced by a cap equal to the fee (escheated funds at 30)', () => {
    const r = surplusFeeSchedule(75000, { capPct: 30 });
    expect(r.fee).toBe(22500);
    expect(r.capped).toBe(false);
    expect(r.label).toBe('30% of $75,000');
  });

  it('still works out a tiered schedule if one is passed', () => {
    const tiers = [
      { upTo: 50_000, pct: 40 },
      { upTo: 100_000, pct: 35 },
      { upTo: null, pct: 30 },
    ];
    const r = surplusFeeSchedule(75000, { tiers });
    expect(r.fee).toBe(28750);
    expect(r.label).toBe('40% of $50,000 + 35% of $25,000');
    expect(surplusFeeScheduleLabel(tiers)).toBe('40% of the first $50,000, 35% of the next $50,000, and 30% above $100,000');
  });

  it('handles nothing recovered', () => {
    const r = surplusFeeSchedule(null);
    expect(r.fee).toBe(0);
    expect(r.effectivePct).toBe(0);
    expect(r.label).toBe('no recovery yet');
  });

  it('says the schedule in words', () => {
    expect(surplusFeeScheduleLabel()).toBe('30% of the recovery');
  });
});

describe('surplusDisbursement', () => {
  it('follows the agreement schedule when no percent is typed', () => {
    const r = surplusDisbursement({ checkAmount: 75000, feePercent: null, expensesTotal: 0, expensesFromClaimantShare: false, capPct: null });
    expect(r.feeScheduled).toBe(true);
    expect(r.fee).toBe(22500);
    expect(r.feePercent).toBe(30);
    expect(r.feeLabel).toBe('30% of $75,000');
    expect(r.claimantShare).toBe(52500);
    expect(r.overCap).toBe(false);
  });

  it('lets a typed percent override the schedule', () => {
    const r = surplusDisbursement({ checkAmount: 75000, feePercent: 25, expensesTotal: 0, expensesFromClaimantShare: false, capPct: null });
    expect(r.feeScheduled).toBe(false);
    expect(r.fee).toBe(18750);
    expect(r.feeLabel).toBe('25%');
  });

  it('splits the check at the fee percent with the company bearing expenses', () => {
    const r = surplusDisbursement({
      checkAmount: 27929.98,
      feePercent: 12,
      expensesTotal: 410,
      expensesFromClaimantShare: false,
      capPct: 12,
    });
    expect(r.fee).toBeCloseTo(3351.6, 2);
    expect(r.claimantShare).toBeCloseTo(24578.38, 2);
    expect(r.companyShare).toBeCloseTo(3351.6, 2);
    expect(r.companyNet).toBeCloseTo(2941.6, 2);
    expect(r.considerationPct).toBe(12);
    expect(r.overCap).toBe(false);
  });

  it('counts expenses passed to the claimant as consideration, which can breach the cap', () => {
    const r = surplusDisbursement({
      checkAmount: 20000,
      feePercent: 12,
      expensesTotal: 500,
      expensesFromClaimantShare: true,
      capPct: 12,
    });
    expect(r.claimantShare).toBeCloseTo(17100, 2);
    expect(r.companyShare).toBeCloseTo(2900, 2);
    expect(r.companyNet).toBeCloseTo(2400, 2);
    expect(r.considerationPct).toBe(14.5);
    expect(r.overCap).toBe(true);
  });

  it('handles a missing check and a missing cap without blowing up', () => {
    const r = surplusDisbursement({ checkAmount: null, feePercent: null, expensesTotal: 0, expensesFromClaimantShare: false, capPct: null });
    expect(r.gross).toBe(0);
    expect(r.claimantShare).toBe(0);
    expect(r.considerationPct).toBe(0);
    expect(r.overCap).toBe(false);
  });
});
