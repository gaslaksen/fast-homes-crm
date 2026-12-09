import { BadRequestException } from '@nestjs/common';

/**
 * The merge fields a drip step can use, and the only ones
 * `CampaignExecutionService.renderTemplate` fills. Anything else in double
 * braces is wiped at send, so a typo such as {{fristName}} used to go out as
 * "Hi ," with nothing to show for it. A save now refuses it instead.
 *
 * Keep in step with apps/web/src/lib/merge-fields.ts (the builder's chips and
 * live warning) and with renderTemplate. campaign-merge-fields.spec.ts checks
 * renderTemplate fills every key here.
 *
 * Owner's rule (2026-12-09): no field here may carry the surplus amount, a
 * share of it, where the funds are held, or a countdown to a deadline. A drip
 * never promises funds or says where they are.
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

/** Plain-words problems with the merge fields in one piece of wording. Empty means fine. */
export function mergeFieldProblems(text: string | null | undefined): string[] {
  if (!text) return [];
  const problems: string[] = [];
  const unknown = new Set<string>();
  for (const m of text.matchAll(/\{\{([^{}]*)\}\}/g)) {
    if (!KNOWN.has(m[1])) unknown.add(m[0]);
  }
  for (const u of unknown) problems.push(`${u} is not a merge field`);

  const rest = text.replace(/\{\{[^{}]*\}\}/g, '');
  if (rest.includes('{{') || rest.includes('}}')) {
    problems.push('a merge field is missing a brace (each needs {{ and }})');
  } else {
    const single = new Set<string>();
    for (const m of rest.matchAll(/\{\s*([A-Za-z]+)\s*\}/g)) single.add(m[0]);
    for (const s of single) problems.push(`${s} needs double braces`);
  }
  return problems;
}

interface StepWording {
  stepOrder?: number;
  subject?: string | null;
  body?: string | null;
  relativeSubject?: string | null;
  relativeBody?: string | null;
}

/** Every problem across a campaign's steps, each naming the step and which wording. */
export function stepMergeProblems(steps: StepWording[] | null | undefined): string[] {
  const out: string[] = [];
  (steps || []).forEach((s, i) => {
    const n = s.stepOrder ?? i + 1;
    const parts: [string, string | null | undefined][] = [
      ['subject', s.subject],
      ['message', s.body],
      ['relative subject', s.relativeSubject],
      ['relative version', s.relativeBody],
    ];
    for (const [label, text] of parts) {
      for (const p of mergeFieldProblems(text)) out.push(`Step ${n} ${label}: ${p}`);
    }
  });
  return out;
}

/** Refuses a save whose wording has a merge field the send would not fill. */
export function assertMergeFields(steps: StepWording[] | null | undefined): void {
  const problems = stepMergeProblems(steps);
  if (!problems.length) return;
  const fields = DRIP_MERGE_FIELDS.map((f) => `{{${f.key}}}`).join(', ');
  throw new BadRequestException(`${problems.join('. ')}. The merge fields are ${fields}.`);
}
