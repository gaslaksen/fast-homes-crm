/**
 * What a campaign save would do to the people already enrolled, as returned
 * by POST /campaigns/:id/preview (CampaignEditPreview in
 * apps/api/src/campaigns/campaign-enrollment.service.ts; keep in step).
 */
export interface CampaignEditPreview {
  scheduleChanged: boolean;
  stepsAdded: number;
  stepsRemoved: number;
  removedStepSends: number;
  progressMoved: number;
  movedLater: number;
  dueNow: number;
  backlogToSpread: number;
  /** Enrolled leads the new delays leave behind. Older APIs leave it out. */
  behindSchedule?: number;
}

/** Two minutes between released sends (BACKLOG_SPACING_MS in campaigns.service.ts). */
const BACKLOG_SPACING_MINUTES = 2;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * True when the save would touch anyone already enrolled, or remove a step
 * that has sent messages. A wording-only edit is false and saves without
 * asking.
 */
export function previewNeedsConfirm(p: CampaignEditPreview): boolean {
  return (
    p.movedLater > 0 ||
    p.progressMoved > 0 ||
    p.removedStepSends > 0 ||
    p.backlogToSpread > 0 ||
    (p.behindSchedule ?? 0) > 0
  );
}

/** The preview as short sentences for the confirm step. */
export function describePreview(p: CampaignEditPreview): string[] {
  const lines: string[] = [];
  if (p.movedLater > 0) {
    lines.push(`${plural(p.movedLater, 'enrolled lead has', 'enrolled leads have')} their next message moved later to match the new timing.`);
  }
  if (p.progressMoved > 0) {
    lines.push(
      `${plural(p.progressMoved, 'enrolled lead keeps', 'enrolled leads keep')} their place: steps were added or removed around messages they already got, so nobody is sent a message twice.`,
    );
  }
  if (p.removedStepSends > 0) {
    lines.push(
      `Removing ${plural(p.stepsRemoved, 'step', 'steps')} that already sent ${plural(p.removedStepSends, 'message', 'messages')}. Those messages stay in each lead's history.`,
    );
  }
  if (p.backlogToSpread > 0) {
    const minutes = p.backlogToSpread * BACKLOG_SPACING_MINUTES;
    lines.push(
      `Turning the campaign on releases ${plural(p.backlogToSpread, 'overdue message', 'overdue messages')}, ${BACKLOG_SPACING_MINUTES} minutes apart (about ${minutes} minutes in all).`,
    );
  }
  const behind = p.behindSchedule ?? 0;
  if (behind > 0) {
    lines.push(
      `${plural(behind, 'enrolled lead is', 'enrolled leads are')} already past where the new timing would put them. They do not catch up: each of their remaining messages waits its new gap after their last one, and nobody gets more than one automated text a day.`,
    );
  }
  lines.push("Nobody's next scheduled message moves sooner because of this change.");
  return lines;
}
