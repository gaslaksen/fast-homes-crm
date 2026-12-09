import { readFileSync } from 'fs';
import { join } from 'path';
import { planSetup } from './customer-setup.util';
import { FEED_COUNTY_NAMES, feedIsPaid, paidFeedSet, unknownFeedNames } from '../surplus/surplus-feeds.util';
import { SurplusIngestService } from '../surplus/surplus-ingest.service';

/** Customer setup and the paid county feeds (Road to January 3.5). */
const example = () => JSON.parse(readFileSync(join(__dirname, '../../scripts/customer-setup/customer.example.json'), 'utf8'));

describe('planSetup', () => {
  it('accepts the example customer file', () => {
    const plan = planSetup(example());
    expect(plan).toMatchObject({
      orgName: 'Example Recovery LLC',
      orgSlug: 'example-recovery-llc',
      brandKey: 'example-recovery',
      modules: ['SURPLUS_FUNDS'],
      counties: ['Lee', 'Polk'],
      feedVariable: 'Lee, Polk',
      seats: 3,
    });
    expect(plan.phoneNumbers).toEqual([{ number: '+15550102000', label: 'Main', isDefault: true }]);
  });

  it('lists every problem at once', () => {
    const f = example();
    f.company.legalName = '';
    f.owner.tempPassword = 'short';
    f.counties = ['Lee', 'Miami-Dade'];
    expect(() => planSetup(f)).toThrow(/legalName[\s\S]*tempPassword[\s\S]*Miami-Dade/);
  });

  it('refuses a file still naming your companies', () => {
    const f = example();
    f.company.senderIdText = 'D.I.G. Deeper LLC';
    expect(() => planSetup(f)).toThrow(/Quick Cash or D.I.G. Deeper/);
  });

  it('needs a county for a surplus customer, and says "none" for one without surplus', () => {
    const f = example();
    f.counties = [];
    expect(() => planSetup(f)).toThrow(/at least one county/);
    expect(planSetup({ ...f, modules: ['PROPERTY_LEADS'] }).feedVariable).toBe('none');
  });

  it('spells counties the way the variable reads best', () => {
    expect(planSetup({ ...example(), counties: ['santa rosa county', 'LEE'] }).feedVariable).toBe('Lee, Santa Rosa');
  });
});

describe('paid county feeds', () => {
  const lee = { key: 'realtdm_lee', county: 'Lee' };
  const santaRosa = { key: 'realtdm_santarosa', county: 'Santa Rosa' };

  it('pulls every county when the variable is unset or empty (your own copy)', () => {
    expect(paidFeedSet(undefined)).toBeNull();
    expect(paidFeedSet('  ')).toBeNull();
    expect(feedIsPaid(lee, null)).toBe(true);
  });

  it('pulls only the listed counties, matched loosely', () => {
    const paid = paidFeedSet('Santa Rosa County, polk');
    expect(feedIsPaid(santaRosa, paid)).toBe(true);
    expect(feedIsPaid(lee, paid)).toBe(false);
    expect(feedIsPaid(lee, paidFeedSet('realtdm_lee'))).toBe(true);
  });

  it('pulls nothing on "none"', () => {
    expect(feedIsPaid(lee, paidFeedSet('none'))).toBe(false);
  });

  it('names a county it cannot pull', () => {
    expect(unknownFeedNames('Lee, Miami-Dade', [lee])).toEqual(['Miami-Dade']);
  });

  it('keeps the setup list in step with the adapters the pull runs', () => {
    const fake = (county: string) => ({ key: county.toLowerCase(), county, cadence: 'weekly' });
    const ingest = new SurplusIngestService(
      {} as any,
      {} as any,
      fake('Duval') as any,
      {} as any,
      ...(['Lee', 'Polk', 'Brevard', 'Pinellas', 'Sarasota', 'Lake', 'Alachua', 'Santa Rosa', 'Flagler', 'Citrus', 'Hernando', 'Charlotte'].map(fake) as any[]),
    );
    const before = process.env.SURPLUS_FEED_COUNTIES;
    delete process.env.SURPLUS_FEED_COUNTIES;
    expect(ingest.adapters().map((a) => a.county).sort()).toEqual([...FEED_COUNTY_NAMES].sort());
    process.env.SURPLUS_FEED_COUNTIES = 'Lee, Polk';
    expect(ingest.adapters().map((a) => a.county)).toEqual(['Lee', 'Polk']);
    if (before === undefined) delete process.env.SURPLUS_FEED_COUNTIES;
    else process.env.SURPLUS_FEED_COUNTIES = before;
  });
});
