/**
 * Snapshots of a campaign's steps for its version history.
 *
 * The builder posts every step on every save, so "the steps were posted" is
 * not the same as "a step changed". A revision is written only when the saved
 * steps would actually differ, or the history would fill with identical rows
 * from saves that only renamed the campaign.
 */

/** How many revisions are kept per campaign, newest first. */
export const CAMPAIGN_REVISIONS_KEPT = 25;

export interface StepSnapshot {
  id: string | null;
  stepOrder: number;
  channel: string;
  delayDays: number;
  delayHours: number;
  sendWindowStart: string | null;
  sendWindowEnd: string | null;
  subject: string | null;
  body: string;
  relativeSubject: string | null;
  relativeBody: string | null;
  isActive: boolean;
}

/** One step in the shape stored in campaign_revisions.steps. */
export function snapshotStep(s: any): StepSnapshot {
  return {
    id: s.id ?? null,
    stepOrder: s.stepOrder,
    channel: s.channel,
    delayDays: s.delayDays ?? 0,
    delayHours: s.delayHours ?? 0,
    sendWindowStart: s.sendWindowStart || null,
    sendWindowEnd: s.sendWindowEnd || null,
    subject: s.subject || null,
    body: s.body ?? '',
    ...relativeWording(s),
    isActive: s.isActive ?? true,
  };
}

/**
 * A step's relative wording as stored: whitespace-only counts as none, so a
 * box someone cleared with the space bar still means "relatives get the main wording".
 * The subject is only kept alongside a body; a subject alone sends nothing.
 */
export function relativeWording(s: any): { relativeSubject: string | null; relativeBody: string | null } {
  const body = typeof s.relativeBody === 'string' && s.relativeBody.trim() ? s.relativeBody : null;
  const subject = body && typeof s.relativeSubject === 'string' && s.relativeSubject.trim() ? s.relativeSubject : null;
  return { relativeSubject: subject, relativeBody: body };
}

function key(s: StepSnapshot): string {
  // The id is compared separately in stepsDiffer.
  const { id: _id, ...rest } = s;
  return JSON.stringify(rest);
}

/**
 * True when saving `incoming` over `saved` would change any step: one added
 * or removed, or any field of any step different, including wording.
 */
export function stepsDiffer(saved: any[], incoming: any[]): boolean {
  if (saved.length !== incoming.length) return true;
  const byOrder = (a: StepSnapshot, b: StepSnapshot) => a.stepOrder - b.stepOrder;
  const a = saved.map(snapshotStep).sort(byOrder);
  const b = incoming.map(snapshotStep).sort(byOrder);
  for (let i = 0; i < a.length; i++) {
    if (key(a[i]) !== key(b[i])) return true;
    // Same content in the same slot but a different step behind it (a new
    // step, posted without an id, replacing a deleted one with the same
    // wording) still changes which step enrolled leads are on.
    if (a[i].id !== b[i].id) return true;
  }
  return false;
}
