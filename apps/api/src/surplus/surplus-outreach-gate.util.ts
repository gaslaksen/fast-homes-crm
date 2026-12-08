import { SurplusClaimStatus, SurplusStage } from '@fast-homes/shared';
import { TRACE_MAX_AGE_DAYS, TRACE_MIN_AGE_DAYS } from './surplus-skiptrace.util';
import { INTERNAL_CUTOFF_DAY } from './surplus-windows.util';
import { LETTERS_FROM_DAY, LETTERS_RATINGS } from './surplus-letters.util';
import { isSignedStage } from './surplus-progress.util';

/**
 * Whether the team may reach out to one person on a surplus case: the
 * outreach twin of traceCriteria, so every path asks the same question.
 * Asked by the board's queues, Work today, the print run, drip enrollment,
 * every drip send and the cadence tasks.
 *
 * The owner's rules (2026-12-08):
 *   - A case at Agreement Signed or later is never refused. The claim is ours.
 *   - Somebody else's pending claim stops outreach, unless the case is rated
 *     B: a B is a person who read the docket, saw the claim and chose to work
 *     it anyway. The case waits in Claim on file and comes back by itself
 *     when the clerk denies the claim.
 *   - Automated and bulk outreach (drips, letters, the cadence) is blocked
 *     on any refusal. A person sending by hand is warned, not stopped, and a
 *     reply to someone who wrote in is always allowed; callers decide that.
 *   - A drip that meets claim_on_file, on_hold or too_early waits and carries
 *     on by itself (`waits`). Every other refusal ends it.
 *
 * The county clerk on a case is written to about the case itself, so the
 * clerk is never refused.
 */

export type OutreachRefusal =
  | 'closed'
  | 'past_one_year'
  | 'past_cutoff'
  | 'too_early'
  | 'claim_on_file'
  | 'on_hold'
  | 'deceased'
  | 'do_not_contact';

/** How the person is being reached. Letters have the owner's day-50 exception. */
export type OutreachChannel = 'call' | 'text' | 'email' | 'letter' | 'drip';

export interface OutreachCaseFacts {
  claimStatus?: string | null;
  stage?: string | null;
  noticeDate?: Date | string | null;
  saleDate?: Date | string | null;
  /** The claimant is dead (vendor, county or a person said so). */
  deceased?: boolean | null;
  heirsRequired?: boolean | null;
  /** The claimant asked not to be called (surplus detail). */
  doNotCall?: boolean | null;
  /** The claimant's lead is marked do not contact. */
  doNotContact?: boolean | null;
  heldAt?: Date | string | null;
  holdReason?: string | null;
  /** 'A', 'B' or null. */
  reviewRating?: string | null;
}

/** A person on the case other than the claimant. Null or absent means the claimant. */
export interface OutreachPerson {
  name?: string | null;
  role?: string | null;
  deceased?: boolean | null;
  doNotCall?: boolean | null;
}

export interface OutreachResult {
  ok: boolean;
  reason: OutreachRefusal | null;
  /** One sentence for the card, the toast or the drip log. Null when ok. */
  detail: string | null;
  /**
   * The refusal clears by itself (a denial, a release, the calendar), so a
   * drip should wait rather than end. False when ok.
   */
  waits: boolean;
  /** For too_early: the day it opens. Null otherwise. */
  opensAt: Date | null;
}

const DAY = 86_400_000;
const OK: OutreachResult = { ok: true, reason: null, detail: null, waits: false, opensAt: null };

function refuse(reason: OutreachRefusal, detail: string, waits = false, opensAt: Date | null = null): OutreachResult {
  return { ok: false, reason, detail, waits, opensAt };
}

function dateOf(v: Date | string | null | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

/** True when somebody else's claim is pending and nothing lets the case be worked anyway. */
export function claimOnFile(d: Pick<OutreachCaseFacts, 'claimStatus' | 'stage' | 'reviewRating'>): boolean {
  if (isSignedStage(d.stage)) return false;
  if (String(d.claimStatus || '').toLowerCase() !== SurplusClaimStatus.PENDING) return false;
  return String(d.reviewRating || '').toUpperCase() !== 'B';
}

/**
 * The rules about the case alone, whoever is being reached: signed, closed,
 * the clock, a claim on file, a hold. outreachCriteria adds the person.
 */
export function caseOutreach(d: OutreachCaseFacts, opts: { channel: OutreachChannel; now?: Date }): OutreachResult {
  if (isSignedStage(d.stage)) return OK;

  const status = String(d.claimStatus || '').toLowerCase();
  if (status === SurplusClaimStatus.ASSIGNED || status === SurplusClaimStatus.DISTRIBUTED) {
    return refuse('closed', 'The county says the money is assigned or paid out.');
  }
  if (String(d.stage || '') === SurplusStage.DEAD) return refuse('closed', 'The case is marked Dead on the board.');

  const now = (opts.now || new Date()).getTime();
  const notice = dateOf(d.noticeDate);
  const sale = dateOf(d.saleDate);
  const basis = notice || sale;
  if (basis) {
    const days = (now - basis.getTime()) / DAY;
    const label = notice ? 'notice' : 'sale';
    if (days > TRACE_MAX_AGE_DAYS) {
      return refuse('past_one_year', `Past a year off the ${label}: only an attorney can ask for the money now.`);
    }
    if (days > INTERNAL_CUTOFF_DAY) {
      return refuse('past_cutoff', `Past day ${INTERNAL_CUTOFF_DAY} off the ${label}, the team's cutoff. Call by hand if it can still be filed.`);
    }
    if (days < TRACE_MIN_AGE_DAYS) {
      const rated = LETTERS_RATINGS.includes(String(d.reviewRating || '').toUpperCase());
      const sinceSale = sale ? (now - sale.getTime()) / DAY : null;
      const letterException = opts.channel === 'letter' && rated && sinceSale !== null && sinceSale >= LETTERS_FROM_DAY;
      if (!letterException) {
        const opensAt = new Date(basis.getTime() + TRACE_MIN_AGE_DAYS * DAY);
        return refuse(
          'too_early',
          `Day ${Math.max(0, Math.floor(days))} off the ${label}. Outreach opens at day ${TRACE_MIN_AGE_DAYS}.`,
          true,
          opensAt,
        );
      }
    }
  }

  if (claimOnFile(d)) {
    return refuse('claim_on_file', 'Somebody else has a claim on file that the clerk has not ruled on.', true);
  }
  if (d.heldAt) {
    return refuse('on_hold', `The file is on hold${d.holdReason ? `: ${d.holdReason}` : ''}.`, true);
  }
  return OK;
}

export function outreachCriteria(
  d: OutreachCaseFacts,
  person: OutreachPerson | null | undefined,
  opts: { channel: OutreachChannel; now?: Date },
): OutreachResult {
  if (person && String(person.role || '').toLowerCase() === 'clerk') return OK;
  if (isSignedStage(d.stage)) return OK;
  const forCase = caseOutreach(d, opts);
  if (!forCase.ok) return forCase;

  if (person) {
    const who = person.name || 'This person';
    if (person.deceased) return refuse('deceased', `${who} is marked deceased.`);
    if (person.doNotCall) return refuse('do_not_contact', `${who} asked not to be contacted.`);
    return OK;
  }
  if (d.deceased || d.heirsRequired) {
    return refuse('deceased', 'The claimant is deceased. Work the heirs instead.');
  }
  if (d.doNotContact || d.doNotCall) return refuse('do_not_contact', 'The claimant asked not to be contacted.');
  return OK;
}

/** The surplus detail columns outreachCriteria reads, for a Prisma select. */
export const OUTREACH_CASE_SELECT = {
  claimStatus: true,
  stage: true,
  noticeDate: true,
  saleDate: true,
  deceased: true,
  heirsRequired: true,
  doNotCall: true,
  heldAt: true,
  holdReason: true,
  reviewRating: true,
} as const;
