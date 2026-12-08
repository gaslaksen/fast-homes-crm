import { claimOnFile, outreachCriteria } from './surplus-outreach-gate.util';

/** The owner's outreach rules (2026-12-08), one case at a time. */
const NOW = new Date('2026-12-08T15:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const open = { claimStatus: 'open', stage: 'Contacted', noticeDate: daysAgo(150), saleDate: daysAgo(170) };
const ask = (d: any, person: any = null, channel: any = 'drip') => outreachCriteria(d, person, { channel, now: NOW });

describe('outreachCriteria', () => {
  it('lets an open case inside the window through', () => {
    expect(ask(open)).toMatchObject({ ok: true, reason: null });
  });

  it('never refuses a signed case, whatever else is true', () => {
    expect(ask({ ...open, stage: 'Agreement Signed', claimStatus: 'pending', noticeDate: daysAgo(400), heldAt: NOW }).ok).toBe(true);
  });

  it('never refuses the county clerk', () => {
    expect(ask({ ...open, claimStatus: 'pending' }, { role: 'clerk' }).ok).toBe(true);
  });

  it('closes assigned, paid out and Dead cases', () => {
    expect(ask({ ...open, claimStatus: 'assigned' }).reason).toBe('closed');
    expect(ask({ ...open, claimStatus: 'distributed' }).reason).toBe('closed');
    expect(ask({ ...open, stage: 'Dead' }).reason).toBe('closed');
  });

  it('refuses past a year and past day 340, neither of which waits', () => {
    expect(ask({ ...open, noticeDate: daysAgo(370) })).toMatchObject({ reason: 'past_one_year', waits: false });
    expect(ask({ ...open, noticeDate: daysAgo(345) })).toMatchObject({ reason: 'past_cutoff', waits: false });
  });

  it('counts from the sale when no notice was read', () => {
    expect(ask({ ...open, noticeDate: null, saleDate: daysAgo(370) }).detail).toContain('off the sale');
  });

  it('waits for day 110, and says when it opens', () => {
    const r = ask({ ...open, noticeDate: daysAgo(60), saleDate: daysAgo(80) });
    expect(r).toMatchObject({ reason: 'too_early', waits: true });
    expect(r.opensAt?.toISOString().slice(0, 10)).toBe(daysAgo(60 - 110).toISOString().slice(0, 10));
  });

  it('lets a letter to an A or B case go from day 50 after the sale', () => {
    const early = { ...open, noticeDate: daysAgo(40), saleDate: daysAgo(60) };
    expect(ask({ ...early, reviewRating: 'A' }, null, 'letter').ok).toBe(true);
    expect(ask({ ...early, reviewRating: 'B' }, null, 'letter').ok).toBe(true);
    expect(ask({ ...early, reviewRating: null }, null, 'letter').reason).toBe('too_early');
    expect(ask({ ...early, reviewRating: 'A' }, null, 'call').reason).toBe('too_early');
    expect(ask({ ...early, saleDate: daysAgo(45), reviewRating: 'A' }, null, 'letter').reason).toBe('too_early');
  });

  it('refuses a pending competing claim and waits for the denial, unless rated B', () => {
    expect(ask({ ...open, claimStatus: 'pending' })).toMatchObject({ reason: 'claim_on_file', waits: true });
    expect(ask({ ...open, claimStatus: 'pending', reviewRating: 'A' }).reason).toBe('claim_on_file');
    expect(ask({ ...open, claimStatus: 'pending', reviewRating: 'B' }).ok).toBe(true);
  });

  it('waits on a hold, with the reason', () => {
    const r = ask({ ...open, heldAt: NOW, holdReason: 'legal question' });
    expect(r).toMatchObject({ reason: 'on_hold', waits: true });
    expect(r.detail).toContain('legal question');
  });

  it('refuses the dead claimant but not their heirs', () => {
    expect(ask({ ...open, deceased: true }).reason).toBe('deceased');
    expect(ask({ ...open, heirsRequired: true }).reason).toBe('deceased');
    expect(ask({ ...open, deceased: true }, { name: 'Tom', role: 'heir' }).ok).toBe(true);
  });

  it('refuses a person who is dead or opted out, and a claimant who opted out', () => {
    expect(ask(open, { name: 'Tom', role: 'relative', deceased: true }).reason).toBe('deceased');
    expect(ask(open, { name: 'Tom', role: 'relative', doNotCall: true }).reason).toBe('do_not_contact');
    expect(ask({ ...open, doNotContact: true }).reason).toBe('do_not_contact');
    expect(ask({ ...open, doNotCall: true }).reason).toBe('do_not_contact');
    // The claimant's opt-out is theirs alone.
    expect(ask({ ...open, doNotContact: true }, { name: 'Tom', role: 'relative' }).ok).toBe(true);
  });

  it('lets an undated case through: the clock has not started', () => {
    expect(ask({ ...open, noticeDate: null, saleDate: null }).ok).toBe(true);
  });
});

describe('claimOnFile', () => {
  it('is a pending claim on an unsigned case not rated B', () => {
    expect(claimOnFile({ claimStatus: 'pending' })).toBe(true);
    expect(claimOnFile({ claimStatus: 'pending', reviewRating: 'b' })).toBe(false);
    expect(claimOnFile({ claimStatus: 'pending', stage: 'Claim Filed' })).toBe(false);
    expect(claimOnFile({ claimStatus: 'denied' })).toBe(false);
  });
});
