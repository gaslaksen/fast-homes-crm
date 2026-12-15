/**
 * Can a number take a text? The rules, kept apart from the database so they
 * can be tested on their own.
 *
 * Why this exists (2026-12-15): in the Twilio log from Nov 27 to Dec 15, 54%
 * of 9,887 texts did not deliver, and 3,317 of them went to a number that had
 * already failed for good. Nothing acted on Twilio's delivery errors, so a
 * landline stayed in every drip step.
 */

/**
 * Delivery errors that mean the number itself cannot take a text. One is
 * enough.
 *   30005 unknown or inactive number
 *   30006 landline, or a carrier that cannot deliver texts
 *   21211 invalid number
 *   21612 the number cannot be reached by SMS
 *   21614 not a mobile number
 */
export const HARD_TEXT_FAILURES = new Set([30005, 30006, 21211, 21612, 21614]);

/**
 * Errors that can pass (a phone switched off, a carrier filter that lifts),
 * so the number is blocked only after SOFT_FAILURE_LIMIT in a row with no
 * delivered text between them. In the log, a number filtered once (30007)
 * was filtered again on 95% of the next texts.
 *   30003 handset unreachable
 *   30007 filtered by the carrier as spam
 */
export const SOFT_TEXT_FAILURES = new Set([30003, 30007]);
export const SOFT_FAILURE_LIMIT = 2;

/**
 * Twilio Lookup line types a text cannot reach. Mobile and both kinds of VoIP
 * can take texts; a toll-free line or a landline cannot be a person's cell.
 */
export const UNTEXTABLE_LINE_TYPES = new Set([
  'landline',
  'tollFree',
  'premium',
  'sharedCost',
  'uan',
  'voicemail',
  'pager',
]);

/** A Lookup answer older than this is asked again: numbers get ported. */
export const LOOKUP_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

export type LineCheck = {
  lineType?: string | null;
  lookedUpAt?: Date | null;
  textBlockedCode?: number | null;
  softFailures?: number | null;
};

const CODE_WORDS: Record<number, string> = {
  30003: 'unreachable',
  30005: 'unknown or inactive number',
  30006: 'landline or a carrier that cannot take texts',
  30007: 'texts filtered by the carrier',
  21211: 'invalid number',
  21612: 'cannot be reached by text',
  21614: 'not a mobile number',
};

const LINE_WORDS: Record<string, string> = {
  landline: 'a landline',
  tollFree: 'a toll-free line',
  voicemail: 'a voicemail line',
  pager: 'a pager',
};

/** Plain words for the block on a number, or null when texts may go. */
export function textRefusal(check: LineCheck | null | undefined): string | null {
  if (!check) return null;
  if (check.textBlockedCode) {
    const words = CODE_WORDS[check.textBlockedCode] || 'texts do not deliver';
    return `Texts do not reach this number (Twilio ${check.textBlockedCode}: ${words})`;
  }
  if (check.lineType && UNTEXTABLE_LINE_TYPES.has(check.lineType)) {
    return `This number is ${LINE_WORDS[check.lineType] || `a ${check.lineType} line`} and cannot take texts`;
  }
  return null;
}

/** Whether the line type should be (re)looked up before a text. */
export function needsLookup(check: LineCheck | null | undefined, now = new Date()): boolean {
  if (!check?.lookedUpAt) return true;
  return now.getTime() - new Date(check.lookedUpAt).getTime() > LOOKUP_MAX_AGE_MS;
}

export type DeliveryChange = {
  textBlockedCode?: number | null;
  textBlockedAt?: Date | null;
  softFailures?: number;
};

/**
 * The change a delivery status makes to a number's row, or null for none.
 * A delivered text clears everything: the number works, whatever it did
 * before. A text a person sends by hand is never blocked, so that is also
 * how a team member lifts a block they know is wrong.
 */
export function afterDelivery(
  check: LineCheck | null | undefined,
  status: string,
  errorCode: number | null,
  now = new Date(),
): DeliveryChange | null {
  const s = String(status || '').toLowerCase();
  if (s === 'delivered') {
    if (!check || (!check.textBlockedCode && !check.softFailures)) return null;
    return { textBlockedCode: null, textBlockedAt: null, softFailures: 0 };
  }
  if (s !== 'undelivered' && s !== 'failed') return null;
  if (!errorCode) return null;
  const already = check?.textBlockedCode ?? null;
  if (HARD_TEXT_FAILURES.has(errorCode)) {
    if (already === errorCode) return null;
    return { textBlockedCode: errorCode, textBlockedAt: now };
  }
  if (SOFT_TEXT_FAILURES.has(errorCode)) {
    const soft = (check?.softFailures ?? 0) + 1;
    if (already || soft < SOFT_FAILURE_LIMIT) return { softFailures: soft };
    return { textBlockedCode: errorCode, textBlockedAt: now, softFailures: soft };
  }
  return null;
}
