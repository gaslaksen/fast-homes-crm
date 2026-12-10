/**
 * The Letters view: A and B Tier cases between day 50 and day 330 after the
 * SALE, the stretch where the team writes to the claimant. It ran to day 110,
 * before the case is workable by phone; the owner widened it to day 150 on
 * 2026-12-08 so letters keep going out to cases already in A/B calling, and
 * to day 330 on 2026-12-09 for files the team found verified addresses for
 * later on. The outreach gate still stops letters past day 340 off the notice.
 *
 * An owner's exception to the day-110 workable window (SURPLUS_EARLY_DAYS),
 * which counts from the notice: letters may go out from day 50 after the sale.
 * Calling still waits for the workable window. Day 100 is where Dax moves a
 * file over to A/B calling, so the view can narrow to the ones past it.
 */
import { SurplusStage } from '@fast-homes/shared';

/** First day after the sale a case shows in the Letters view. */
export const LETTERS_FROM_DAY = 50;
/** Last day after the sale a case shows in the Letters view. */
export const LETTERS_TO_DAY = 330;
/** From this day the file is ready to move into A/B calling. */
export const LETTERS_CALL_DAY = 100;
/** The review ratings the Letters view takes. */
export const LETTERS_RATINGS = ['A', 'B'];

/** Whether a case this many days past its sale belongs in the Letters view. */
export function inLettersWindow(daysSinceSale: number | null | undefined): boolean {
  return daysSinceSale != null && daysSinceSale >= LETTERS_FROM_DAY && daysSinceSale <= LETTERS_TO_DAY;
}

/**
 * Our own claim is on file: the stage has reached Claim Filed or any stage
 * after it. Somebody else's claim on the docket is claimStatus, not this.
 */
const FILED_STAGES = new Set<string>([
  SurplusStage.CLAIM_FILED,
  SurplusStage.AWAITING_DISBURSEMENT,
  SurplusStage.CHECK_RECEIVED,
  SurplusStage.PAID,
]);
export function isClaimFiledStage(stage: string | null | undefined): boolean {
  return !!stage && FILED_STAGES.has(stage);
}

/** Today's calendar day where the team is, as YYYY-MM-DD. */
export function easternToday(now = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

/** "Wed 12/2/2026", the day a letter went out, read in Eastern. */
export function letterDayLabel(at: Date | string): string {
  const d = new Date(at);
  const weekday = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' });
  const day = d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  return `${weekday} ${day}`;
}
