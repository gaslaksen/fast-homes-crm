/**
 * How far apart drip steps go.
 *
 * Step delays are cumulative from the day a person was enrolled, so a step
 * is planned for enrolledAt + its delay. That alone breaks whenever the plan
 * falls behind: a campaign edit that shortens the delays, a pause and resume,
 * a long hold. Every later step is then already due, and the old safeguard,
 * one hour after the last send, let them go about an hour apart. On
 * 2026-12-10 an edit from "every 3 days" to "every day" did exactly that:
 * about 2,000 texts a day on 11 and 12 Dec, seven a day to some people.
 *
 * The rule now: a step never goes sooner than its own gap after the last
 * text, the gap being the difference between its delay and the delay of the
 * step before it, and never less than an hour. A schedule that falls behind
 * shifts later, keeping its spacing, instead of being squeezed into a day.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The shortest gap between two steps, whatever their delays say. */
export const MIN_STEP_GAP_MS = HOUR_MS;

export interface StepDelay {
  delayDays?: number | null;
  delayHours?: number | null;
}

/** A step's cumulative delay from enrollment, in milliseconds. */
export function stepOffsetMs(step: StepDelay | null | undefined): number {
  if (!step) return 0;
  return (step.delayDays ?? 0) * DAY_MS + (step.delayHours ?? 0) * HOUR_MS;
}

/**
 * The gap the campaign means between `from` (the step before) and `to`.
 * With no step before (the first step), only the minimum applies.
 */
export function stepGapMs(from: StepDelay | null | undefined, to: StepDelay): number {
  if (!from) return MIN_STEP_GAP_MS;
  return Math.max(MIN_STEP_GAP_MS, stepOffsetMs(to) - stepOffsetMs(from));
}

/**
 * When the next step may go, before send hours are applied: its planned
 * cumulative time, but never sooner than its gap after the last text that
 * actually went out. A time in the past means due now.
 */
export function spacedSendAt(opts: {
  planned: Date;
  lastSentAt: Date | string | null | undefined;
  from: StepDelay | null | undefined;
  to: StepDelay;
}): Date {
  const floors = [opts.planned.getTime()];
  if (opts.lastSentAt) {
    floors.push(new Date(opts.lastSentAt).getTime() + stepGapMs(opts.from, opts.to));
  }
  return new Date(Math.max(...floors));
}
