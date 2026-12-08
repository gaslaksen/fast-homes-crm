/**
 * Pure helpers for the Surplus Funds pipeline: the two clocks, the lien
 * waterfall, tier banding, and the compliance gate that decides whether a fee
 * agreement can be sent.
 *
 * Dependency-free on purpose so the importer, the service, and the specs share
 * one implementation of the math that the money depends on.
 */

import {
  SurplusClaimantType,
  SurplusClaimStatus,
  SurplusStage,
  SurplusTier,
  SurplusQueue,
  SURPLUS_QUEUE_LABEL,
  SurplusDocumentKind,
  SurplusDocumentStatus,
  SURPLUS_DOCUMENT_LABEL,
  surplusDocumentAtLeast,
  SurplusDeadReason,
  SurplusTraceChannel,
  surplusFeeSchedule,
} from '@fast-homes/shared';
import { CLAIM_STATUS_LABEL, CLAIM_STATUS_RANK, isWorkable } from './surplus-classify.util';
import {
  ComplianceRule,
  ruleFor,
  RULE_MAX_AGE_DAYS,
  DEFAULT_CLAIM_WINDOW_DAYS,
  ASSIGNMENT_FILING_DAYS,
} from './surplus-compliance';

export interface SurplusLien {
  type: string;
  holder: string;
  amount: number;
  /** Recording order. Only used to break ties inside a governmental class. */
  priority: number;
  /**
   * Governmental units other than federal or ad valorem are paid before
   * nongovernmental claimants, so these come off the top of the waterfall
   * whatever their recording order.
   */
  governmental?: boolean;
}

export interface SurplusFacts {
  saleDate?: Date | string | null;
  surplusType?: string | null;
  fundLocation?: string | null;
  claimantType?: string | null;
  deceased?: boolean | null;
  heirsRequired?: boolean | null;
  competingLien?: boolean | null;
  grossSurplus?: number | null;
  liens?: SurplusLien[] | null;
  noticeDate?: Date | string | null;
  noticeConfirmed?: boolean | null;
  certOfDisbursements?: Date | string | null;
  totalConsideration?: number | null;
  licensedRepId?: string | null;
  disclosures?: Record<string, boolean> | null;
  entitlementVerified?: boolean | null;
  titleSearchComplete?: boolean | null;
  stage?: string | null;
}

// ─── Dates ──────────────────────────────────────────────────────────────────

function startOfToday(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function asDate(v?: Date | string | null): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(`${v}T00:00:00`);
  return isNaN(d.getTime()) ? null : d;
}

function dayDiff(a: Date, b: Date): number {
  return Math.round((a.getTime() - b.getTime()) / 86400000);
}

export function addDays(v?: Date | string | null, n = 0): Date | null {
  const d = asDate(v);
  if (!d) return null;
  const out = new Date(d.getTime());
  out.setDate(out.getDate() + n);
  return out;
}

/**
 * Days since the property sold at auction.
 *
 * A separate clock from the notice, and the one the team counts in practice:
 * the sale is a hard, published date on every case, whereas the notice date has
 * to be read off a scanned letter and is an estimate wherever that read failed.
 * Older sales are colder, and a case that sold two years ago has usually been
 * worked by somebody else already.
 */
export function daysSinceSale(lead: SurplusFacts & { saleDate?: Date | string | null }, now = new Date()): number | null {
  const d = asDate(lead.saleDate);
  return d ? dayDiff(startOfToday(now), d) : null;
}

/** Days since the notice was mailed. null when there is no notice date. */
export function noticeAge(lead: SurplusFacts, now = new Date()): number | null {
  const d = asDate(lead.noticeDate);
  return d ? dayDiff(startOfToday(now), d) : null;
}

/**
 * The claim window runs from the MAILED NOTICE of surplus, not from the sale.
 * When the notice date is unconfirmed this is a guess, and every surface that
 * shows it says so rather than presenting a confident number.
 */
export function claimDeadline(lead: SurplusFacts): Date | null {
  const rule = ruleFor(lead.surplusType, lead.fundLocation);
  const win = rule?.claimWindowDays ?? DEFAULT_CLAIM_WINDOW_DAYS;
  return lead.noticeDate ? addDays(lead.noticeDate, win) : null;
}

export function daysRemaining(lead: SurplusFacts, now = new Date()): number | null {
  const dl = claimDeadline(lead);
  return dl ? dayDiff(dl, startOfToday(now)) : null;
}

export function windowElapsedPct(lead: SurplusFacts, now = new Date()): number {
  const rem = daysRemaining(lead, now);
  if (rem === null) return 0;
  const rule = ruleFor(lead.surplusType, lead.fundLocation);
  const win = rule?.claimWindowDays ?? DEFAULT_CLAIM_WINDOW_DAYS;
  return Math.max(0, Math.min(100, ((win - rem) / win) * 100));
}

/**
 * A separate clock from the claim window: the assignment has to be filed within
 * 60 days of the certificate of disbursements. Missing this does not lose the
 * claim, it loses our right to be paid out of it.
 */
export function assignmentDeadline(lead: SurplusFacts): Date | null {
  return lead.certOfDisbursements
    ? addDays(lead.certOfDisbursements, ASSIGNMENT_FILING_DAYS)
    : null;
}

export function assignmentDaysLeft(lead: SurplusFacts, now = new Date()): number | null {
  const dl = assignmentDeadline(lead);
  return dl ? dayDiff(dl, startOfToday(now)) : null;
}

/**
 * Context on whether the surplus figure can still move, NOT our deadline. A
 * previous owner is exempt from the 120 day bar under FS 197.582, so this never
 * gates outreach timing; it only says whether another lienholder can still
 * appear and shrink the payout.
 */
export function lienWindowOpen(lead: SurplusFacts, now = new Date()): boolean {
  const age = noticeAge(lead, now);
  return age !== null && age <= 120;
}

// ─── The waterfall ──────────────────────────────────────────────────────────

/** Governmental liens first, then recording order inside each class. */
export function sortedLiens(lead: SurplusFacts): SurplusLien[] {
  return (lead.liens || [])
    .slice()
    .sort(
      (a, b) =>
        (b.governmental ? 1 : 0) - (a.governmental ? 1 : 0) ||
        (a.priority || 0) - (b.priority || 0),
    );
}

export function totalLiens(lead: SurplusFacts): number {
  return (lead.liens || []).reduce((s, l) => s + (l.amount || 0), 0);
}

export function netToClaimant(lead: SurplusFacts): number {
  return Math.max(0, (lead.grossSurplus || 0) - totalLiens(lead));
}

/**
 * The fee the agreement's schedule would earn on what reaches the claimant
 * (the clerk pays valid liens before releasing the surplus), reduced to the
 * legal cap where one applies to these funds. Null only when no rule
 * matches at all.
 */
export function estFee(lead: SurplusFacts): number | null {
  const rule = ruleFor(lead.surplusType, lead.fundLocation);
  if (!rule) return null;
  return Math.round(surplusFeeSchedule(netToClaimant(lead), { capPct: rule.feeCap }).fee);
}

/**
 * The cap is measured against TOTAL consideration, not the line item labelled
 * "fee", because 45.033(3)(d) reaches anything paid or payable, earned or
 * expected. Both percentages are computed and the STRICTER one governs, so a
 * deal cannot be structured under the cap on gross while breaching it on net.
 */
export function consideration(lead: SurplusFacts): number {
  return lead.totalConsideration || 0;
}

export function pctOfGross(lead: SurplusFacts): number {
  return lead.grossSurplus ? (consideration(lead) / lead.grossSurplus) * 100 : 0;
}

export function pctOfNet(lead: SurplusFacts): number {
  const n = netToClaimant(lead);
  return n ? (consideration(lead) / n) * 100 : 0;
}

export function governingPct(lead: SurplusFacts): number {
  return Math.max(pctOfGross(lead), pctOfNet(lead));
}

// ─── Banding and routing ────────────────────────────────────────────────────

/** Either flag means the claim needs letters and a death certificate to file. */
export function isDeceased(lead: SurplusFacts): boolean {
  return !!(lead.deceased || lead.heirsRequired);
}

export function tierOf(lead: SurplusFacts): SurplusTier {
  const surplus = lead.grossSurplus || 0;
  const dead = isDeceased(lead);
  if (surplus >= 25000 && !dead && !lead.competingLien) return SurplusTier.A;
  if (surplus >= 10000 && surplus < 25000 && !dead) return SurplusTier.B;
  if (surplus >= 25000 && dead) return SurplusTier.C;
  return SurplusTier.UNBANDED;
}

/**
 * Which work queue a claimant belongs in.
 *
 * ── Why this replaced the tier ──────────────────────────────────────────────
 *
 * `tierOf` bands the DOLLARS, and the dollars are the one fact that never
 * decides what happens next. Across the live Duval board Tier A held 31 of 75
 * claimants and mixed nine callable leads in with denied claims and entities
 * nobody can phone, which is why the labels went unused.
 *
 * These name an ACTION instead, and each is a different person's job: dialling,
 * a Sunbiz lookup, a paid submission, or a people-search. Money survives as a
 * sort and a band filter, which is what it is good for: ordering inside a
 * queue, not choosing between them.
 *
 * ── The order is the logic ──────────────────────────────────────────────────
 *
 * Read top to bottom and stop at the first hit. Two orderings here are load
 * bearing:
 *
 * CLOSED is tested first, so a denied or already-assigned claim never appears
 * as callable however good its phone number is. That is the trap: those rows
 * carry the best contact data on the board precisely because somebody already
 * worked them.
 *
 * CALL is tested before ENTITY. An entity with a number on it got that number
 * from a person, since the skip trace refuses entities outright, so it is the
 * one thing on the row worth acting on.
 */
export interface QueueFacts {
  claimStatus?: string | null;
  cleanPhoneCount?: number | null;
  doNotCall?: boolean | null;
  isEntity?: boolean | null;
  /** Null or 'never' means nothing has been submitted for this claimant. */
  traceState?: string | null;
  mailVerdict?: string | null;
  ownerMailingStreet?: string | null;
  /** The claimant is dead: an estate, a decedent, or heirs required. */
  isDeceased?: boolean | null;
  /** Living heirs recorded from a probate filing. */
  livingHeirCount?: number | null;
  /** Living heirs who have a number that can be dialled. */
  callableHeirCount?: number | null;
  /**
   * Relatives and other associates with a number. Not signers, so they never
   * move a dead claimant out of Find the heirs; they are who to ring to learn
   * who is handling the estate.
   */
  callableAssociateCount?: number | null;
  /** One of us has mailed a letter to the address on file. */
  letterMailed?: boolean | null;
  /**
   * Somebody else's claim is pending and the case is not rated B or signed
   * (claimOnFile in surplus-outreach-gate.util.ts).
   */
  claimOnFile?: boolean | null;
  /** A person put the file on hold, and why. */
  onHold?: boolean | null;
  holdReason?: string | null;
  /** A pause: the day the file comes back on its own. */
  holdUntil?: Date | string | null;
  /** The IDI batch this claimant is in, waiting on the results: "B014". */
  idiPendingBatch?: string | null;
  /** IDI's last answer on this claimant was no match. */
  idiMissed?: boolean | null;
  /** Untried addresses IDI could still be sent: the next retry round. */
  idiAddressesLeft?: number | null;
  /** IDI has searched this claimant at least once. False is a claimant only an older vendor ever looked for. */
  idiSearched?: boolean | null;
  /**
   * Why the IDI export would skip this claimant: no US address left, a name
   * it cannot search. Null when it can be sent; unset by a caller that does
   * not know, which leaves the queue as it was.
   */
  idiBlockReason?: string | null;
  /** The day the claimant reaches day 110 off the notice, when that is still ahead. */
  idiFrom?: Date | string | null;
  /** Addresses IDI has already answered for: the next send is address idiTried + 1. */
  idiTried?: number | null;
}

export function queueOf(f: QueueFacts): SurplusQueue {
  const status = (f.claimStatus || SurplusClaimStatus.UNKNOWN) as SurplusClaimStatus;

  if (!isWorkable(status) || f.doNotCall) return SurplusQueue.CLOSED;

  // A person said not to work it. Tested after CLOSED, which is final, and
  // before everything else, so a held file never reads as callable however
  // good its numbers are.
  if (f.onHold) return SurplusQueue.HOLD;

  // Somebody else's claim is pending: not worked until the clerk rules. Back
  // in a working queue by itself when the next pull reads the denial.
  if (f.claimOnFile) return SurplusQueue.CLAIM_ON_FILE;

  // A dead claimant is tested before contactability, and that ordering is the
  // point of this queue. Their own phone number is worthless: they cannot sign,
  // and dialling it reaches a grieving relative who was never told why we have
  // it. Only a living heir makes the claim workable.
  if (f.isDeceased) {
    if ((f.callableHeirCount || 0) > 0) return SurplusQueue.CALL;
    if (!(f.livingHeirCount || 0)) return SurplusQueue.HEIRS;
    // Heirs are on file but none is reachable yet, so this is ordinary contact
    // work again: trace them, then search by name.
  }

  // A number from a likely but unconfirmed match is still a number, and gets
  // its own queue so the caller knows to confirm identity before the claim.
  if ((f.cleanPhoneCount || 0) > 0) return f.traceState === 'likely' ? SurplusQueue.LIKELY : SurplusQueue.CALL;

  // A letter is out and nobody can be phoned, so the lead is waiting on the
  // post, not on us. Tested AFTER the call check on purpose: a number that
  // turns up later is a different channel and the letter does not make it
  // less worth dialling. Tested BEFORE trace and name search because both of
  // those exist to find an address, and this one has already been written to.
  if (f.letterMailed) return SurplusQueue.MAILED;

  if (f.isEntity) return SurplusQueue.ENTITY;

  // Nothing submitted yet. Worth a credit only if there is a live address to
  // submit: the clerk's own mail coming back is that address being declared
  // dead by the only party who tested it.
  // Out on a batch: waiting on IDI whatever its list now says.
  if (f.idiPendingBatch) return SurplusQueue.TRACE;

  // Nothing IDI can be sent (only foreign addresses, no address, a name that
  // is a placeholder or an estate): name search, with the reason on the card.
  if (f.idiBlockReason) return SurplusQueue.NAME_SEARCH;

  const untried = !f.traceState || f.traceState === 'never';
  if (untried && f.mailVerdict !== 'undeliverable') return SurplusQueue.TRACE;

  // IDI missed them at one address and the list holds another nobody has
  // sent, so the next batch is a retry round. Kept here while a retry is out
  // too, so the file does not drop to name search before IDI answers.
  if (f.idiMissed && ((f.idiAddressesLeft || 0) > 0 || f.idiPendingBatch)) return SurplusQueue.TRACE;

  // Never searched at IDI, which is now the only trace, with an address to
  // send. An old Endato or BatchData miss parked 90 A Tier claimants in name
  // search on 2026-11-03, and a returned clerk letter kept 17 more out though
  // their other addresses were never tried.
  if (f.idiSearched === false && ((f.idiAddressesLeft || 0) > 0 || f.idiPendingBatch)) return SurplusQueue.TRACE;

  return SurplusQueue.NAME_SEARCH;
}

const ORDINAL = ['', '1st', '2nd', '3rd'];
const ordinal = (n: number) => ORDINAL[n] || `${n}th`;

/**
 * The button on the board for a Send to IDI claimant, saying which kind of
 * send it is. "Send to IDI" on a claimant IDI had already searched twice read
 * as a bug (2026-11-05): it was the third address, and nothing said so.
 */
export function queueLabelOf(f: QueueFacts, queue: SurplusQueue): string {
  if (queue !== SurplusQueue.TRACE) return SURPLUS_QUEUE_LABEL[queue];
  if (f.idiPendingBatch) return `At IDI, ${f.idiPendingBatch}`;
  if (f.idiFrom) {
    const day = new Date(f.idiFrom).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
    return `IDI from ${day}`;
  }
  if ((f.idiTried || 0) > 0) return `IDI retry, ${ordinal((f.idiTried || 0) + 1)} address`;
  return SURPLUS_QUEUE_LABEL[queue];
}

/** The export's skip reason as a card line: what is wrong, then what to do. */
function idiBlockLine(reason: string): string {
  const abroad = /^Address is outside the US \((.+)\)\.?$/.exec(reason);
  if (abroad) {
    const where = abroad[1].charAt(0) + abroad[1].slice(1).toLowerCase();
    return `Only addresses outside the US (${where}), and IDI searches the US only. Research by name`;
  }
  if (/^No street, city and state on file/.test(reason)) return 'No address IDI can use. Research by name';
  return reason.replace(/\.$/, '');
}

/** One line saying what to do, shown beside the queue on the card. */
export function queueReason(f: QueueFacts): string {
  switch (queueOf(f)) {
    case SurplusQueue.CLOSED:
      return f.doNotCall
        ? 'Marked do not call'
        : CLAIM_STATUS_LABEL[(f.claimStatus || SurplusClaimStatus.UNKNOWN) as SurplusClaimStatus];
    case SurplusQueue.CALL:
      if (f.isDeceased && (f.callableHeirCount || 0) > 0) {
        return `${f.callableHeirCount} callable heir${f.callableHeirCount === 1 ? '' : 's'}`;
      }
      return `${f.cleanPhoneCount} callable number${f.cleanPhoneCount === 1 ? '' : 's'}`;
    case SurplusQueue.LIKELY:
      return `${f.cleanPhoneCount} number${f.cleanPhoneCount === 1 ? '' : 's'} from a likely match. Confirm who you are speaking to before the claim`;
    case SurplusQueue.MAILED:
      return 'Letter mailed, waiting on a reply';
    case SurplusQueue.HOLD:
      if (f.holdUntil) {
        const day = new Date(f.holdUntil).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
        return `Paused until ${day}${f.holdReason ? `: ${f.holdReason}` : ''}`;
      }
      return f.holdReason ? `On hold: ${f.holdReason}` : 'On hold';
    case SurplusQueue.CLAIM_ON_FILE:
      return "Somebody else's claim is pending. Back by itself if the clerk denies it";
    case SurplusQueue.ENTITY:
      return 'Entity claimant, the registered agent on Sunbiz is who can sign';
    case SurplusQueue.HEIRS:
      return (f.callableAssociateCount || 0) > 0
        ? `Claimant is deceased and no heir is on file. ${f.callableAssociateCount} relative${f.callableAssociateCount === 1 ? ' has a number' : 's have numbers'}: ask who is handling the estate`
        : 'Claimant is deceased and no heirs are on file, so nobody can sign yet';
    case SurplusQueue.TRACE:
      if (f.idiPendingBatch) return `Sent to IDI in ${f.idiPendingBatch}, waiting on the results`;
      if (f.idiFrom) {
        const day = new Date(f.idiFrom).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
        return `Joins the IDI batch on ${day}, day 110 off the notice`;
      }
      if (f.idiMissed) {
        const n = f.idiAddressesLeft || 0;
        return `IDI missed them, ${n} more address${n === 1 ? '' : 'es'} to try in the next batch`;
      }
      if (f.idiSearched === false && f.traceState && f.traceState !== 'never') {
        const n = f.idiAddressesLeft || 0;
        return `An older search missed them and IDI never has: ${n} address${n === 1 ? '' : 'es'} to try`;
      }
      if (f.idiSearched === false && f.mailVerdict === 'undeliverable') {
        const n = f.idiAddressesLeft || 0;
        return `The clerk's letter came back, but IDI has never been sent: ${n} address${n === 1 ? '' : 'es'} to try`;
      }
      return f.ownerMailingStreet
        ? 'Not sent to IDI yet, and the notice address is live'
        : 'Not sent to IDI yet, though only the property address is known';
    default:
      if (f.idiBlockReason) return idiBlockLine(f.idiBlockReason);
      return f.mailVerdict === 'undeliverable'
        ? "The clerk's mail came back, so no address we hold is live. Research by name"
        : 'The address route is spent. Research by name: obituary, social, county records';
  }
}

/**
 * Who to call now, as one number, highest first.
 *
 * This exists because "Tier A" does not answer the question. Tier bands the
 * DOLLARS, and a $40k case whose owner already signed with a competitor is
 * worth nothing while a $16k case with a denied heir and a live mobile is worth
 * calling this morning. The board sorts on this and shows workReason() beside
 * it, so the order is auditable rather than a mystery ranking.
 *
 * Weights are deliberately coarse and separated by an order of magnitude, so
 * claim status dominates contactability, contactability dominates money, and
 * money only breaks ties. Anything the team cannot act on scores zero.
 */
export interface WorkFacts {
  claimStatus?: string | null;
  netToClaimant?: number | null;
  cleanPhoneCount?: number | null;
  mailVerdict?: string | null;
  daysRemaining?: number | null;
  contactMismatch?: boolean | null;
  doNotCall?: boolean | null;
}

export function workScore(f: WorkFacts): number {
  const status = (f.claimStatus || SurplusClaimStatus.UNKNOWN) as SurplusClaimStatus;

  // Nothing to do here. A paid-out or already-assigned case is not a lead, and
  // a do-not-call lead is not one either whatever the docket says.
  if (!isWorkable(status) || f.doNotCall) return 0;

  let score = (CLAIM_STATUS_RANK[status] ?? 0) * 100;

  // Can we actually reach them. On a surplus file this is most of the triage:
  // the owner moved years ago and the record address is usually dead.
  if ((f.cleanPhoneCount || 0) > 0) score += 40;
  if (f.contactMismatch) score -= 20;
  if (f.mailVerdict === 'delivered') score += 10;
  else if (f.mailVerdict === 'mixed') score += 5;

  // The clock. A previous owner is exempt from the 120 day bar, so this is
  // urgency, not a cliff.
  //
  // The bonus applies only to a window still OPEN. A window that closed months
  // ago is not urgent, it is settled: no new lienholder can appear, so the
  // surplus figure is final. Without the `d > 0` guard every long-closed case
  // scored as if it were about to expire, which put the stalest leads on the
  // board at the top of the call list.
  const d = f.daysRemaining;
  if (d != null && d > 0 && d <= 30) score += 15;
  else if (d != null && d > 0 && d <= 60) score += 8;

  // Money breaks ties and never leads. Capped so one huge case cannot outrank
  // a whole band of workable ones.
  score += Math.min(10, Math.max(0, (f.netToClaimant || 0) / 10000));

  return Math.round(score * 10) / 10;
}

/** One line saying why this lead sits where it does. Shown on the card. */
export function workReason(f: WorkFacts): string {
  const status = (f.claimStatus || SurplusClaimStatus.UNKNOWN) as SurplusClaimStatus;
  if (!isWorkable(status)) return CLAIM_STATUS_LABEL[status];
  if (f.doNotCall) return 'Marked do not call';

  const bits: string[] = [CLAIM_STATUS_LABEL[status]];
  if ((f.cleanPhoneCount || 0) > 0) {
    bits.push(`${f.cleanPhoneCount} callable number${f.cleanPhoneCount === 1 ? '' : 's'}`);
  } else if (f.contactMismatch) {
    bits.push('skip trace returned somebody else');
  } else {
    bits.push('no callable number yet');
  }
  if (f.mailVerdict === 'undeliverable') bits.push('clerk mail all returned');
  const d = f.daysRemaining;
  if (d != null && d > 0 && d <= 30) bits.push(`${d} days left on the lien window`);
  else if (d != null && d <= 0) bits.push('lien window closed, so the surplus figure is final');
  return bits.join(', ');
}

export type DripTrack = 'Heir/Estate' | 'Urgent' | 'Compressed' | 'Standard';

/** Which drip a lead belongs on, driven by the clock and by who the claimant is. */
export function dripTrack(lead: SurplusFacts, now = new Date()): DripTrack {
  if (isDeceased(lead)) return 'Heir/Estate';
  const d = daysRemaining(lead, now);
  if (d === null) return 'Standard';
  if (d < 30) return 'Urgent';
  if (d <= 60) return 'Compressed';
  return 'Standard';
}

/**
 * A hard manual gate on advancing to Agreement Signed, so a stage change cannot
 * skip past entitlement, the notice date, or the title search.
 */
export function canQualify(lead: SurplusFacts): boolean {
  return !!(lead.entitlementVerified && lead.noticeConfirmed && lead.titleSearchComplete);
}

/**
 * Why a stage change is refused, or null when it is allowed.
 *
 * One function for the single-card edit and the bulk restage, because the
 * bulk path used to write the stage straight through and the gate only held
 * on the card. A gate that one of two buttons skips is not a gate. Names the
 * missing items rather than the whole list, so the message says what to do.
 */
export interface StageGateContext {
  /** Document kind to its status, off the claim's document set. */
  docs?: Record<string, string | null | undefined>;
  /** What the compliance gate blocks on, from complianceGate(). */
  complianceBlocks?: string[];
  /** Required document kinds not yet in hand, from the checklist. */
  docsMissing?: string[];
  /**
   * The county's five clerk answers. `countyOnList` false means the case's
   * county is not on the county table at all; `countyUnknowns` lists what
   * the clerk has not been asked yet. Either holds Agreement Signed: a
   * claimant signed in a county we cannot file in is a promise we cannot
   * keep inside the window.
   */
  countyOnList?: boolean;
  countyName?: string | null;
  countyUnknowns?: string[];
  /** This county (or this case) needs an attorney to file. */
  attorneyRequired?: boolean;
  /** One is engaged on the case. */
  attorneyEngaged?: boolean;
  /** How the package went out, and the carrier's tracking number when one applies. */
  submissionMethod?: string | null;
  submissionTrackingNumber?: string | null;
  /** The county confirmed it has the package. */
  countyAcknowledgedAt?: Date | string | null;
  /** The county's check is in hand. */
  checkReceivedAt?: Date | string | null;
  /** The claimant signed the disbursement report. */
  disbursementReportSignedAt?: Date | string | null;
  /** Thirty days from the check, and whether that has passed. */
  clearingDueAt?: Date | string | null;
  /** The claimant's check went out. */
  checkSentAt?: Date | string | null;
}

/** Submission methods that hand back a tracking number. The rest hand back a receipt or a confirmation. */
export const TRACKED_SUBMISSION_METHODS = ['usps', 'fedex', 'ups'];

/** The three forward stages the gate guards, in order. Later ones inherit earlier requirements. */
const GATED_STAGES: SurplusStage[] = [
  SurplusStage.AGREEMENT_SIGNED,
  SurplusStage.PACKAGE_NOTARIZED,
  SurplusStage.CLAIM_FILED,
  SurplusStage.AWAITING_DISBURSEMENT,
  SurplusStage.CHECK_RECEIVED,
  SurplusStage.PAID,
];

/**
 * What a stage needs before a claim can enter it. This is the course's
 * signing order made mechanical: the claimant is retained (the fee
 * agreement) before the fund source is disclosed in the direction to pay,
 * the notary package is signed and notarized as a set, and nothing is filed
 * until every required document is in hand.
 *
 * Cumulative: Claim Filed needs everything Package Notarized needs, which
 * needs everything Agreement Signed needs, so a jump from New straight to
 * Claim Filed is checked against the whole list.
 */
export function stageRequirementsMissing(
  facts: Pick<SurplusFacts, 'entitlementVerified' | 'noticeConfirmed' | 'titleSearchComplete'>,
  next: SurplusStage,
  ctx: StageGateContext = {},
): string[] {
  const idx = GATED_STAGES.indexOf(next);
  if (idx < 0) return [];
  const docs = ctx.docs || {};
  const at = (kind: SurplusDocumentKind, min: SurplusDocumentStatus) => surplusDocumentAtLeast(docs[kind], min);
  const label = (kind: SurplusDocumentKind) => SURPLUS_DOCUMENT_LABEL[kind].toLowerCase();
  const missing: string[] = [];

  // Agreement Signed: the qualification gate, the compliance gate, and the
  // fee agreement itself marked signed. A signed agreement over the cap is
  // void, so the compliance blocks stop the stage as well as the send.
  if (!facts.entitlementVerified) missing.push('right person confirmed');
  if (!facts.noticeConfirmed) missing.push('notice date confirmed');
  if (!facts.titleSearchComplete) missing.push('title search complete');
  for (const b of ctx.complianceBlocks || []) missing.push(`compliance: ${b}`);
  // The county has to be ready to file in before anyone signs: the course
  // puts the clerk's five answers before the first signature.
  if (ctx.countyOnList === false) {
    missing.push(`${ctx.countyName || 'the county'} added to the county list, with the clerk's answers`);
  } else if (ctx.countyUnknowns?.length) {
    missing.push(`the ${ctx.countyName || 'county'} clerk's answers on ${ctx.countyUnknowns.join(', ')}`);
  }
  if (!at(SurplusDocumentKind.FEE_AGREEMENT, SurplusDocumentStatus.SIGNED)) {
    missing.push(`${label(SurplusDocumentKind.FEE_AGREEMENT)} marked signed`);
  }

  // Package Notarized: the notary package signed as a set. The POA at least
  // signed, the direction to pay notarized (it names the fund source, so it
  // comes after retention), and the county's own form signed at the table.
  if (idx >= 1) {
    if (!at(SurplusDocumentKind.LIMITED_POA, SurplusDocumentStatus.SIGNED)) {
      missing.push(`${label(SurplusDocumentKind.LIMITED_POA)} marked signed`);
    }
    if (!at(SurplusDocumentKind.LETTER_OF_DIRECTION, SurplusDocumentStatus.NOTARIZED)) {
      missing.push(`${label(SurplusDocumentKind.LETTER_OF_DIRECTION)} marked notarized`);
    }
    if (!at(SurplusDocumentKind.COUNTY_CLAIM_FORM, SurplusDocumentStatus.SIGNED)) {
      missing.push(`${label(SurplusDocumentKind.COUNTY_CLAIM_FORM)} marked signed`);
    }
  }

  // Claim Filed: provably complete, not assumed complete, and where the
  // county requires an attorney, one engaged to do the filing.
  if (idx >= 2) {
    for (const kind of ctx.docsMissing || []) {
      const l = SURPLUS_DOCUMENT_LABEL[kind as SurplusDocumentKind] || kind;
      if (!missing.some((m) => m.startsWith(l.toLowerCase()))) missing.push(`${l.toLowerCase()} in hand`);
    }
    if (ctx.attorneyRequired && !ctx.attorneyEngaged) {
      missing.push('an attorney engaged, this county requires one to file');
    }
    // And a record of how it went: "we mailed it" with no tracking number
    // is the expensive mistake the course names.
    if (!ctx.submissionMethod) {
      missing.push('how the package was submitted');
    } else if (TRACKED_SUBMISSION_METHODS.includes(ctx.submissionMethod) && !ctx.submissionTrackingNumber) {
      missing.push(`the ${ctx.submissionMethod.toUpperCase()} tracking number`);
    }
  }

  // Awaiting Disbursement: the county has said it has the package.
  if (idx >= 3 && !ctx.countyAcknowledgedAt) {
    missing.push('the county acknowledging receipt');
  }

  // Check Received: the county's check is in hand, dated.
  if (idx >= 4 && !ctx.checkReceivedAt) {
    missing.push('the check received date');
  }

  // Paid: the course's three conditions before money moves. The claimant
  // has signed the report, the check has cleared, and theirs has gone out.
  if (idx >= 5) {
    if (!ctx.disbursementReportSignedAt) missing.push('the claimant signing the disbursement report');
    if (ctx.clearingDueAt && new Date(ctx.clearingDueAt).getTime() > Date.now()) {
      missing.push('the thirty-day clearing period to pass');
    }
    if (!ctx.checkSentAt) missing.push("the claimant's check sent");
  }

  return Array.from(new Set(missing));
}

/**
 * Why a stage change is refused, or null when it is allowed.
 *
 * One function for the single-card edit and the bulk restage, because the
 * bulk path used to write the stage straight through and the gate only held
 * on the card. A gate that one of two buttons skips is not a gate. Names the
 * missing items rather than the whole list, so the message says what to do.
 */
export function stageGateError(
  facts: Pick<SurplusFacts, 'entitlementVerified' | 'noticeConfirmed' | 'titleSearchComplete'>,
  next: SurplusStage,
  ctx: StageGateContext = {},
): string | null {
  const missing = stageRequirementsMissing(facts, next, ctx);
  if (!missing.length) return null;
  return `${next} needs ${missing.join(', ')}.`;
}

/** The blocks for every gated stage at once, for the panel to show before a move is tried. */
export function stageBlocks(
  facts: Pick<SurplusFacts, 'entitlementVerified' | 'noticeConfirmed' | 'titleSearchComplete'>,
  ctx: StageGateContext = {},
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const s of GATED_STAGES) out[s] = stageRequirementsMissing(facts, s, ctx);
  return out;
}

// ─── The effort gate before Dead ────────────────────────────────────────────

/** Calls that must have been placed before "unresponsive" is a reason. */
export const DEAD_MIN_CALLS = 3;

/** What has been tried on a claimant, as the dead gate reads it. */
export interface DeadEffort {
  /** Channels with at least one real attempt logged for the claimant (not skipped). */
  channelsTried: string[];
  /** Letters mailed to the claimant. */
  letterCount: number;
  /** Calls placed from the dialer or the AI caller. */
  callCount: number;
}

/**
 * What "unresponsive" still needs before it is a reason to retire a claim.
 *
 * The course's rule: nobody is unresponsive until the free searches, the
 * social search, the mail and a run of calls have all been tried. Before
 * this, a claim could be marked dead after two voicemails, and the money
 * sat with the county until somebody else claimed it. Every other reason
 * is a fact about the claim, not about the effort, so it passes as is.
 */
export function deadGateMissing(reason: string | null | undefined, effort: DeadEffort): string[] {
  if (reason !== SurplusDeadReason.UNRESPONSIVE) return [];
  const tried = new Set(effort.channelsTried || []);
  const missing: string[] = [];
  if (!tried.has(SurplusTraceChannel.FREE_SEARCH) && !tried.has(SurplusTraceChannel.GOV_RECORDS)) {
    missing.push('a free search or a records check logged');
  }
  if (!tried.has(SurplusTraceChannel.SOCIAL)) missing.push('a social search logged');
  if (!(effort.letterCount > 0) && !tried.has(SurplusTraceChannel.MAIL)) missing.push('a letter mailed');
  const calls = effort.callCount || 0;
  if (calls < DEAD_MIN_CALLS) {
    const more = DEAD_MIN_CALLS - calls;
    missing.push(calls ? `${more} more call${more === 1 ? '' : 's'}` : `${DEAD_MIN_CALLS} calls`);
  }
  return missing;
}

/**
 * Why marking a claim Dead is refused, or null when it is allowed. An
 * override needs a note saying why, so the file records what was skipped.
 */
export function deadGateError(
  reason: string | null | undefined,
  effort: DeadEffort,
  override?: { on?: boolean | null; note?: string | null },
): string | null {
  const missing = deadGateMissing(reason, effort);
  if (!missing.length) return null;
  if (override?.on) {
    if (!String(override.note || '').trim()) return 'Overriding the effort gate needs a note saying why.';
    return null;
  }
  return `Unresponsive needs ${missing.join(', ')}. Override with a note if the file is really done.`;
}

// ─── The gate ───────────────────────────────────────────────────────────────

export interface ComplianceVerdict {
  rule: ComplianceRule | null;
  /** Each of these stops a contract from being sent. */
  blocks: string[];
  /** Worth showing on the card, but does not stop a send. */
  warns: string[];
  clear: boolean;
}

export function complianceGate(lead: SurplusFacts, now = new Date()): ComplianceVerdict {
  const rule = ruleFor(lead.surplusType, lead.fundLocation);
  const blocks: string[] = [];
  const warns: string[] = [];

  if (!rule) {
    blocks.push('No compliance rule on file for this surplus type and fund location.');
    return { rule: null, blocks, warns, clear: false };
  }

  // A stale table fails closed. Statutes move and this one is already known to
  // have unsettled corners, so an un-rechecked rule is not a rule.
  const verified = asDate(rule.lastVerified);
  const age = verified ? dayDiff(startOfToday(now), verified) : null;
  if (age === null || age > RULE_MAX_AGE_DAYS) {
    blocks.push(
      `Compliance rules were last verified ${age === null ? 'never' : `${age} days ago`}, over the ${RULE_MAX_AGE_DAYS} day limit.`,
    );
  }

  // No cap with the statute read and found silent is a finding and passes;
  // no cap because nobody has checked is a gap and blocks.
  if (rule.feeCap == null) {
    if (rule.capConfidence !== 'none') {
      blocks.push('No confirmed fee cap for this regime, so a contract cannot be sent.');
    }
  } else if (consideration(lead) > 0 && governingPct(lead) > rule.feeCap) {
    blocks.push(
      `Total consideration is ${governingPct(lead).toFixed(1)}% against the ${rule.feeCap}% cap.`,
    );
  }

  if (rule.licenseRequired && !lead.licensedRepId) {
    blocks.push(
      "Funds have escheated to the state. A registered claimant's representative is required and none is assigned.",
    );
  }

  const missing = (rule.requiredDisclosures || []).filter((d) => !(lead.disclosures || {})[d]);
  if (missing.length) {
    blocks.push(
      `Contract is missing ${missing.length} required disclosure${missing.length === 1 ? '' : 's'}.`,
    );
  }

  if (rule.capConfidence === 'ambiguous') {
    warns.push(
      `Fee cap for this regime is unsettled. ${rule.feeCap}% is our conservative default, not a confirmed number.`,
    );
  }
  if (rule.capConfidence === 'unverified') {
    warns.push('Fee cap for this regime is unverified.');
  }

  const ad = assignmentDaysLeft(lead, now);
  if (ad !== null && ad <= 14) {
    warns.push(
      ad < 0
        ? `Assignment filing deadline passed ${Math.abs(ad)} days ago.`
        : `Assignment must be filed within ${ad} days of today.`,
    );
  }

  if (!lead.noticeConfirmed) {
    warns.push('Notice date is not confirmed, so the claim clock is an estimate.');
  }

  return { rule, blocks, warns, clear: blocks.length === 0 };
}

// ─── Ingestion helpers ──────────────────────────────────────────────────────

/**
 * Dedupe key: county | case-or-parcel | claimant. A single sale can produce
 * several claimants against one surplus (an owner and two lienholders) and each
 * is its own lead, so the case alone would collapse them.
 *
 * The parcel stands in when a list ships no case number, which clerk exports
 * often do not. Without that fallback one owner holding two properties in the
 * same county collapses into a single lead and the second surplus disappears.
 */
export function surplusUidOf(o: {
  county?: string | null;
  caseNumber?: string | null;
  parcelId?: string | null;
  claimant?: string | null;
}): string {
  const norm = (v?: string | null) =>
    String(v || '').toUpperCase().replace(/\s+/g, '_').trim();
  const property = norm(o.caseNumber) || norm(o.parcelId);
  const base = `${norm(o.county)}|${property}|${norm(o.claimant)}`;
  return base === '||' ? '' : base.slice(0, 160);
}

/**
 * Does a skip trace's returned name actually belong to the claimant?
 *
 * This is a gate, not a nicety. Vendor lists come back with `matched: true` on
 * rows where the returned person is a complete stranger: a Marion County export
 * sampled 2026-08-19 had 3 of 11 matched rows return a different name entirely,
 * carrying 14 phone numbers between them. Attaching those to the claimant means
 * calling an uninvolved person about someone else's money, which is a wrong
 * party TCPA problem and a privacy problem in one.
 *
 * Surnames are compared, not full names. A trace routinely returns a spouse,
 * an adult child, or a maiden name at the same household, and those are the
 * right household to reach; a different surname is not. Any shared surname
 * token counts, so "Smith-Jones" still matches "Jones".
 *
 * Returns true when nothing was returned to check: an empty trace attaches no
 * contacts anyway, and calling that a mismatch would be misleading.
 */
export function nameMatchesClaimant(
  claimantLast?: string | null,
  tracedLast?: string | null,
): boolean {
  const tokens = (v?: string | null) =>
    String(v || '')
      .toLowerCase()
      // Apostrophes and periods are dropped rather than split on, so O'Brien
      // still matches a vendor that returned OBrien. Spaces and hyphens do
      // split, so Smith-Jones matches Jones.
      .replace(/['\u2019.]/g, '')
      .split(/[^a-z]+/i)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);

  const traced = tokens(tracedLast);
  if (!traced.length) return true; // nothing came back, nothing to reject

  const claimant = tokens(claimantLast);
  if (!claimant.length) return false; // cannot vouch for it, so do not

  return traced.some((t) => claimant.includes(t));
}

/** Surname out of "HILL TAMMIE LEE" or "Tammie Hill". Best effort. */
export function surnameOf(first?: string | null, last?: string | null): string {
  const l = String(last || '').trim();
  if (l) return l;
  const parts = String(first || '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : parts[0] || '';
}

export function claimantTypeFromText(raw?: string | null): SurplusClaimantType {
  const s = String(raw || '');
  if (/lien|mortgagee|judgment\s*creditor/i.test(s)) return SurplusClaimantType.LIENHOLDER;
  if (/heir|estate|deceas|personal\s*rep/i.test(s)) return SurplusClaimantType.HEIR_ESTATE;
  return SurplusClaimantType.PREVIOUS_OWNER;
}

export function stageFromText(raw?: string | null): SurplusStage {
  const s = String(raw || '').toLowerCase();
  if (s.includes('paid')) return SurplusStage.PAID;
  // The two back-half stages, matched before "filed" because a clerk's own
  // wording for either can mention the filing.
  if (s.includes('awaiting') || s.includes('disburse')) return SurplusStage.AWAITING_DISBURSEMENT;
  if (s.includes('check')) return SurplusStage.CHECK_RECEIVED;
  if (s.includes('filed')) return SurplusStage.CLAIM_FILED;
  if (s.includes('notariz') || s.includes('package')) return SurplusStage.PACKAGE_NOTARIZED;
  if (s.includes('signed') || s.includes('agreement')) return SurplusStage.AGREEMENT_SIGNED;
  if (s.includes('dead')) return SurplusStage.DEAD;
  if (s.includes('contact')) return SurplusStage.CONTACTED;
  return SurplusStage.NEW;
}

/**
 * A calendar day picked in the browser ("2026-09-17") as the timestamp we
 * store. Noon UTC, not midnight: midnight UTC is 8pm the evening before in
 * Eastern time, so a letter mailed today read as mailed yesterday on every
 * screen. Noon UTC lands on the same calendar day from Hawaii to Maine. Null
 * when the value is not a date.
 */
export function calendarDayToDate(raw?: string | null): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw || '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return d.getUTCDate() === Number(m[3]) ? d : null;
}

/**
 * A search box that holds a phone number, as the digits to look for, or null.
 * Seven digits or more and nothing but phone punctuation around them, so
 * "(352) 555-0141" and "3525550141" both qualify and a case number like
 * "2026-0135TD" does not. A leading country code 1 is dropped, since every
 * number is held without it or as +1 and ten digits.
 */
export function surplusSearchDigits(raw?: string | null): string | null {
  const text = String(raw || '').trim();
  if (!/^[\d\s().+-]+$/.test(text)) return null;
  let digits = text.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits.length >= 7 && digits.length <= 10 ? digits : null;
}

function searchWords(raw?: string | null): string[] {
  return String(raw || '')
    .split(/[\s,]+/)
    .map((w) => w.trim())
    .filter(Boolean)
    .slice(0, 8);
}

/**
 * The board's search box as a Prisma where clause, or null for an empty box.
 *
 * Every word has to match somewhere, but each word can match a different
 * field. The claimant's name is two columns, so matching the whole phrase
 * against one column meant "John Smith" found nobody: neither the first name
 * nor the last name contains both words. The same goes for a middle name
 * typed after the first. An address or a case number is still found, because
 * each of its words is inside the one column that holds it.
 *
 * The people around a claim count as well as the claimant: a relative's or
 * heir's name or email, the owner's mailing address and the claimant's own
 * emails. A phone number is looked for on the claimant and on every person on
 * the case, so "is this number already in Dealcore" is one search.
 */
export function surplusSearchWhere(raw?: string | null): any | null {
  const digits = surplusSearchDigits(raw);
  if (digits) {
    const has = { contains: digits };
    // Some counties number their cases in digits alone (Lee: 2025001379), so
    // a run of digits is still looked for as a case or parcel number too.
    const typed = { contains: String(raw || '').trim(), mode: 'insensitive' };
    return {
      OR: [
        { surplusDetail: { is: { caseNumber: typed } } },
        { surplusDetail: { is: { parcelId: typed } } },
        { sellerPhone: has },
        { surplusDetail: { is: { phone2: has } } },
        { surplusDetail: { is: { phone3: has } } },
        { surplusDetail: { is: { phone4: has } } },
        {
          surplusDetail: {
            is: {
              heirs: {
                some: { OR: [{ phone1: has }, { phone2: has }, { phone3: has }, { phone4: has }] },
              },
            },
          },
        },
      ],
    };
  }
  const words = searchWords(raw);
  if (!words.length) return null;
  const anyField = (w: string) => {
    const has = { contains: w, mode: 'insensitive' };
    return {
      OR: [
        { propertyAddress: has },
        { propertyCity: has },
        { sellerFirstName: has },
        { sellerLastName: has },
        { sellerEmail: has },
        { surplusDetail: { is: { county: has } } },
        { surplusDetail: { is: { caseNumber: has } } },
        { surplusDetail: { is: { parcelId: has } } },
        { surplusDetail: { is: { email2: has } } },
        { surplusDetail: { is: { ownerMailingStreet: has } } },
        { surplusDetail: { is: { ownerMailingCity: has } } },
        { surplusDetail: { is: { heirs: { some: { OR: [{ name: has }, { email1: has }, { email2: has }] } } } } },
      ],
    };
  };
  return words.length === 1 ? anyField(words[0]) : { AND: words.map(anyField) };
}

/**
 * The people on a case the search box found, named for the board, so a claim
 * that came up because of a daughter says so instead of showing only the
 * claimant. A person counts when the number is one of theirs, or when every
 * word is in their name or email. Empty when the search matched the claim
 * itself rather than anybody around it.
 */
export function surplusSearchPeopleHits(
  raw: string | null | undefined,
  people: {
    name?: string | null;
    relationship?: string | null;
    role?: string | null;
    phone1?: string | null;
    phone2?: string | null;
    phone3?: string | null;
    phone4?: string | null;
    email1?: string | null;
    email2?: string | null;
  }[],
): string[] {
  const digits = surplusSearchDigits(raw);
  const words = digits ? [] : searchWords(raw).map((w) => w.toLowerCase());
  if (!digits && !words.length) return [];
  return people
    .filter((p) => {
      if (digits) return [p.phone1, p.phone2, p.phone3, p.phone4].some((n) => String(n || '').includes(digits));
      const hay = [p.name, p.email1, p.email2].filter(Boolean).join(' ').toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .map((p) => {
      const what = p.relationship || p.role || '';
      return `${p.name || 'Unnamed'}${what ? ` (${what.toLowerCase()})` : ''}`;
    });
}

/** The claimant part of a dedupe key, readable again: "JOHN_A_SMITH" to "JOHN A SMITH". */
export function uidClaimant(uid: string): string {
  return uid.split('|').slice(2).join('|').replace(/_/g, ' ').trim();
}
