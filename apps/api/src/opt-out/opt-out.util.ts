/**
 * Pure helpers for the one opt-out. OptOutService does the writes.
 */

/**
 * How somebody opted out.
 *  - text:  their own reply (STOP, or "please stop texting me")
 *  - email: the unsubscribe link or one-click header
 *  - call:  said so on a call, logged as the Do not call outcome
 *  - team:  a person ticked a do not call / Do Not Contact box
 */
export type OptOutSource = 'text' | 'email' | 'call' | 'team';

export const OPT_OUT_SOURCES: OptOutSource[] = ['text', 'email', 'call', 'team'];

/** Enrollment statuses that are already over. Everything else is live. */
export const ENDED_ENROLLMENT_STATUSES = ['REMOVED', 'COMPLETED', 'OPTED_OUT'] as const;

/**
 * The source to keep when somebody who has already opted out opts out again.
 * A START text undoes only a 'text' opt-out, so a text never overwrites any
 * other source: a person ticking the box and then the claimant texting STOP
 * and START must leave the box ticked. Any other source replaces the old one.
 */
export function mergeOptOutSource(existing: string | null | undefined, incoming: OptOutSource): OptOutSource {
  if (incoming === 'text' && existing && existing !== 'text') return existing as OptOutSource;
  return incoming;
}

/** Whether a START text may undo an opt-out recorded with this source. */
export function startUndoes(source: string | null | undefined): boolean {
  return source === 'text';
}

/** The timeline line for an opt-out. `who` is null for the claimant. */
export function describeOptOut(source: OptOutSource, who: string | null, by?: string | null): string {
  const subject = who || 'Claimant';
  switch (source) {
    case 'text':
      return `${subject} opted out by text`;
    case 'email':
      return `${subject} unsubscribed by email`;
    case 'call':
      return `${subject} asked not to be contacted on a call${by ? ` (logged by ${by})` : ''}`;
    default:
      return `${subject} marked do not contact${by ? ` by ${by}` : ''}`;
  }
}

/** The timeline line for an opt-in. */
export function describeOptIn(viaText: boolean, who: string | null, by?: string | null): string {
  const subject = who || 'Claimant';
  return viaText ? `${subject} opted back in by text (START)` : `${subject} do not contact cleared${by ? ` by ${by}` : ''}`;
}

/**
 * The carrier keywords. Twilio's own opt-out handling acts on exactly these
 * as the whole message, so a number that sends one is blocked at the carrier
 * whatever we do; matching them first keeps the CRM in step with that.
 */
export const CARRIER_STOP_WORDS = ['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit'];
export const CARRIER_START_WORDS = ['start', 'unstop'];

function normalize(body: string): string {
  return String(body || '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A carrier STOP keyword sent as the whole message. */
export function isCarrierStop(body: string): boolean {
  return CARRIER_STOP_WORDS.includes(normalize(body).replace(/ /g, ''));
}

/** A carrier START keyword sent as the whole message. */
export function isCarrierStart(body: string): boolean {
  return CARRIER_START_WORDS.includes(normalize(body).replace(/ /g, ''));
}

// Words that may sit around a bare keyword without changing what it means:
// "STOP please", "stop now", "Stop. Thanks".
const COURTESY = new Set(['please', 'pls', 'plz', 'now', 'thanks', 'thank', 'you', 'thx', 'ty', 'all', 'it', 'this']);
const BARE_WORDS = new Set([...CARRIER_STOP_WORDS, 'revoke', 'optout', 'remove']);

// Phrases that ask us to stop wherever they appear in the reply. Each one is
// about contact, so an ordinary sentence that happens to contain "stop" or
// "end" ("stop by anytime", "at the end of the month") does not match.
const PHRASES = [
  'stop texting',
  'stop text',
  'stop messaging',
  'stop contacting',
  'stop calling',
  'stop sending',
  'stop emailing',
  'stop reaching out',
  'remove me',
  'remove my number',
  'remove my name',
  'remove this number',
  'take me off',
  'take my number off',
  'take my name off',
  'unsubscribe',
  'opt out',
  'opt me out',
  'optout',
  'do not text me',
  "don't text me",
  'dont text me',
  'do not contact me',
  "don't contact me",
  'dont contact me',
  'do not call me',
  "don't call me",
  'dont call me',
  'do not message me',
  "don't message me",
  'dont message me',
  'lose my number',
  'leave me alone',
  'no more texts',
  'no more messages',
  'no more calls',
];

/**
 * Whether a reply asks us to stop contacting the sender.
 *
 * Wider than the carrier keywords on purpose. The FCC's revocation rule
 * (in force since April 2025) counts an opt-out made "by any reasonable
 * means", and "Stop texting me" or "please remove me" is plainly one. A false
 * match costs a person unticking the box; a missed one texts somebody who
 * asked us not to.
 */
export function isOptOutReply(body: string): boolean {
  const text = normalize(body);
  if (!text) return false;
  const words = text.split(' ');
  // A bare keyword, alone or with courtesy words around it.
  const core = words.filter((w) => !COURTESY.has(w));
  if (core.length === 1 && BARE_WORDS.has(core[0])) return true;
  if (core.length === 2 && core[0] === 'opt' && core[1] === 'out') return true;
  if (core.length === 2 && core[0] === 'stop' && core[1] === 'stop') return true;
  const padded = ` ${text} `;
  return PHRASES.some((p) => padded.includes(` ${p} `));
}
