import { isRelativeRole } from '../surplus/surplus-disclosure.util';

/** What to send: the body and subject, before merge fields. */
export interface StepWording {
  body: string;
  subject: string | null;
}

/**
 * The wording one step sends to one recipient, before merge fields.
 *
 * The claimant, an heir and the clerk get the main body and subject. A
 * relative (relative, neighbor, friend, associate) gets the step's relative
 * version when it has one, and the main wording when it does not.
 *
 * Owner's change, 2026-12-10: from 2026-12-08 (#215) a step with no relative
 * version was skipped for relatives instead. A campaign written for relatives
 * keeps its wording in the main box, so Relative Text skipped steps 5 to 30
 * for everyone in it and sent nothing. The disclosure hold still reads every
 * text to a relative and holds one that names an amount or where the money
 * is, so the main wording cannot tell a relative those either way.
 *
 * An email step's relative subject falls back to the main subject.
 */
export function stepWordingFor(
  step: { body: string; subject?: string | null; relativeBody?: string | null; relativeSubject?: string | null },
  role: string | null,
): StepWording {
  const main = { body: step.body, subject: step.subject || null };
  if (!isRelativeRole(role)) return main;
  if (!step.relativeBody?.trim()) return main;
  const subject = step.relativeSubject?.trim() ? step.relativeSubject : step.subject || null;
  return { body: step.relativeBody, subject };
}
