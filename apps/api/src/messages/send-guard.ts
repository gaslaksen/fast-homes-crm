/**
 * Guards on automated texts: the lead-level "Stop all automated sends"
 * switch, the 24-hour duplicate guard, and the provider refusals that will
 * fail the same way however often they are retried.
 *
 * Why these exist (2026-12-02): a text drip retried three Puerto Rico numbers
 * Twilio refuses, 15 times each, and the thread showed all 45 as sent by the
 * AI agent under an "AI paused" banner nobody could act on.
 */

/**
 * held: the lead's automated sends are stopped.
 * duplicate: the same words already went to this number in the last day.
 * blocked: the number cannot be texted at all (opted out, flagged, refused
 * by the carrier or the provider), so retrying only adds failed rows.
 */
export type SendRefusalKind = 'held' | 'duplicate' | 'blocked';

export class SendRefusedError extends Error {
  constructor(
    public readonly kind: SendRefusalKind,
    message: string,
  ) {
    super(message);
    this.name = 'SendRefusedError';
  }
}

/** How far back the duplicate guard looks. */
export const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Every spelling a number has in the messages table, for matching an earlier
 * send to the same phone however it was written then.
 */
export function numberSpellings(to: string): string[] {
  const digits = String(to || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length !== 10) return [to];
  return Array.from(new Set([to, ten, `1${ten}`, `+1${ten}`]));
}

/** Whitespace-insensitive, so a re-render with a stray space still matches. */
export function sameWords(a: string, b: string): boolean {
  const norm = (s: string) => String(s || '').replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}

/**
 * Twilio error codes that are about the number itself, so every retry fails
 * the same way:
 *   21211 invalid To number
 *   21265 To is a short code
 *   21408 texting that region is not enabled on the account
 *   21610 the recipient replied STOP to this sender
 *   21612 the number cannot be reached by SMS
 *   21614 not a mobile number
 */
export const PERMANENT_TWILIO_CODES = new Set([21211, 21265, 21408, 21610, 21612, 21614]);

/** The Twilio code on a provider error, when it is one of the permanent ones. */
export function permanentProviderCode(err: unknown): number | null {
  const code = Number((err as any)?.code);
  return Number.isFinite(code) && PERMANENT_TWILIO_CODES.has(code) ? code : null;
}
