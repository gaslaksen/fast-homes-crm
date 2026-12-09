/**
 * The drip merge fields, for the campaign builder's chips and its live
 * warning. Keep in step with apps/api/src/campaigns/campaign-merge-fields.util.ts,
 * which refuses a save that uses anything else. The web app never imports
 * shared code at runtime, so this is a copy.
 *
 * Owner's rule (2026-12-09): no field may carry the surplus amount, a share
 * of it, where the funds are held, or a deadline countdown.
 */
export const DRIP_MERGE_FIELDS: { key: string; desc: string }[] = [
  { key: 'firstName', desc: "The recipient's first name (the relative's, for a relative)" },
  { key: 'lastName', desc: "The recipient's last name" },
  { key: 'claimantName', desc: "The claimant's full name" },
  { key: 'propertyAddress', desc: 'Property address' },
  { key: 'city', desc: 'City' },
  { key: 'state', desc: 'State' },
  { key: 'offerAmount', desc: 'Offer amount (property leads)' },
  { key: 'arvEstimate', desc: 'ARV estimate (property leads)' },
  { key: 'companyName', desc: 'The company the campaign sends as' },
  { key: 'senderName', desc: 'Same as companyName' },
];

const KNOWN = new Set(DRIP_MERGE_FIELDS.map((f) => f.key));

/** Plain-words problems with the merge fields in one piece of wording. Same rules as the API. */
export function mergeFieldProblems(text: string | null | undefined): string[] {
  if (!text) return [];
  const problems: string[] = [];
  const unknown = new Set<string>();
  for (const m of Array.from(text.matchAll(/\{\{([^{}]*)\}\}/g))) {
    if (!KNOWN.has(m[1])) unknown.add(m[0]);
  }
  unknown.forEach((u) => problems.push(`${u} is not a merge field`));

  const rest = text.replace(/\{\{[^{}]*\}\}/g, '');
  if (rest.includes('{{') || rest.includes('}}')) {
    problems.push('a merge field is missing a brace (each needs {{ and }})');
  } else {
    const single = new Set<string>();
    for (const m of Array.from(rest.matchAll(/\{\s*([A-Za-z]+)\s*\}/g))) single.add(m[0]);
    single.forEach((s) => problems.push(`${s} needs double braces`));
  }
  return problems;
}
