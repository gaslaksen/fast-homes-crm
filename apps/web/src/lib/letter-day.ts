/**
 * "Wed 12/2/2026", the day a letter went out, read in Eastern where the team
 * is. Keep in step with letterDayLabel in
 * apps/api/src/surplus/surplus-letters.util.ts, which writes the same words
 * on the Activity timeline.
 */
export function letterDayLabel(at: Date | string | null | undefined): string {
  if (!at) return '';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const weekday = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' });
  const day = d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  return `${weekday} ${day}`;
}

/**
 * The Letters view's days. Keep in step with LETTERS_FROM_DAY, LETTERS_TO_DAY
 * and LETTERS_CALL_DAY in apps/api/src/surplus/surplus-letters.util.ts.
 */
export const LETTERS_FROM_DAY = 50;
export const LETTERS_TO_DAY = 330;
export const LETTERS_CALL_DAY = 100;
