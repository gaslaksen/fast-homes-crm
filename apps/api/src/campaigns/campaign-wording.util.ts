import { isRelativeRole } from '../surplus/surplus-disclosure.util';

/** What the SKIPPED log row says when a relative reaches a step with no relative version. */
export const NO_RELATIVE_VERSION = 'Skipped: this step has no relative version.';

/** skip is the log text when nothing goes out; otherwise body and subject are what to send. */
export interface StepWording {
  skip: string | null;
  body: string;
  subject: string | null;
}

/**
 * The wording one step sends to one recipient, before merge fields.
 *
 * The claimant, an heir and the clerk get the main body and subject. A
 * relative (relative, neighbor, friend, associate) gets the relative version
 * when the step has one, and otherwise nothing: the step is skipped for them
 * with NO_RELATIVE_VERSION on the log. The owner chose skipping over falling
 * back to the main wording on 2026-12-07, so claimant wording never reaches a
 * relative because someone left a box empty.
 *
 * An email step's relative subject falls back to the main subject: a subject
 * line is short and the disclosure hold still reads the whole message.
 */
export function stepWordingFor(
  step: { body: string; subject?: string | null; relativeBody?: string | null; relativeSubject?: string | null },
  role: string | null,
): StepWording {
  if (!isRelativeRole(role)) {
    return { skip: null, body: step.body, subject: step.subject || null };
  }
  const body = step.relativeBody?.trim() ? step.relativeBody : null;
  if (!body) return { skip: NO_RELATIVE_VERSION, body: '', subject: null };
  const subject = step.relativeSubject?.trim() ? step.relativeSubject : step.subject || null;
  return { skip: null, body, subject };
}
