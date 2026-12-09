/**
 * Which county feeds this copy of Dealcore pulls.
 *
 * Customers pay per county feed (owner, 2026-12-09), and a customer runs in
 * its own copy, so the counties it bought are a Railway variable on that
 * copy: SURPLUS_FEED_COUNTIES="Lee, Polk, Pinellas". Only whoever runs the
 * copy's Railway project can change it, so nobody inside the account can
 * switch on a county they did not buy. Unset or empty means every county,
 * which is your own copy. "none" turns every feed off.
 *
 * Matched on the county name or the adapter key, ignoring case, spaces and
 * the word "County", so "Santa Rosa", "santa-rosa" and "Santa Rosa County"
 * are the same county.
 */
export const FEED_COUNTIES_ENV = 'SURPLUS_FEED_COUNTIES';

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\bcounty\b/g, '')
    .replace(/[^a-z]/g, '');

/** The paid counties, normalized, or null for "every county". */
export function paidFeedSet(raw: string | null | undefined): Set<string> | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (/^none$/i.test(text)) return new Set();
  return new Set(text.split(',').map(norm).filter(Boolean));
}

/** Whether one adapter's county is a paid feed on this copy. */
export function feedIsPaid(adapter: { key: string; county: string }, paid: Set<string> | null): boolean {
  if (!paid) return true;
  return paid.has(norm(adapter.county)) || paid.has(norm(adapter.key));
}

/**
 * The names in SURPLUS_FEED_COUNTIES that match no county Dealcore can pull,
 * so a typo is said out loud on boot instead of silently pulling nothing.
 */
export function unknownFeedNames(raw: string | null | undefined, adapters: { key: string; county: string }[]): string[] {
  const text = String(raw ?? '').trim();
  if (!text || /^none$/i.test(text)) return [];
  const known = new Set(adapters.flatMap((a) => [norm(a.county), norm(a.key)]));
  return text
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !known.has(norm(s)));
}

/**
 * Every county Dealcore can pull, by name, for the customer setup script and
 * its checks (which run without Nest). Keep in step with
 * SurplusIngestService.adapters(); a spec compares the two.
 */
export const FEED_COUNTY_NAMES = [
  'Duval',
  'Lee',
  'Polk',
  'Brevard',
  'Pinellas',
  'Sarasota',
  'Lake',
  'Alachua',
  'Santa Rosa',
  'Flagler',
  'Citrus',
  'Hernando',
  'Charlotte',
] as const;
