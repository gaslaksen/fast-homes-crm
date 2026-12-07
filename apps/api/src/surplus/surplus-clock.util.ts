/**
 * The case clock: the sale date and the mailed notice date, which the whole
 * claim window counts from. Helpers for editing them by hand.
 */

/** noticeDateSource for a date a person typed. The notice reader leaves it alone. */
export const NOTICE_DATE_MANUAL = 'manual';

/** The clock fields every claimant on one case shares. */
export const CASE_CLOCK_FIELDS = ['saleDate', 'noticeDate', 'noticeConfirmed', 'noticeDateSource'] as const;

type Clock = {
  saleDate?: Date | string | null;
  noticeDate?: Date | string | null;
  noticeConfirmed?: boolean | null;
  noticeDateSource?: string | null;
};

function dayOf(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/** Same calendar day, both null counting as the same. */
export function sameDay(a: Date | string | null | undefined, b: Date | string | null | undefined): boolean {
  return dayOf(a) === dayOf(b);
}

/**
 * True when the notice reader may write a notice date over what the row
 * holds: anything except a date a person typed and still has confirmed.
 */
export function readerMayWriteNotice(row: Clock): boolean {
  return !(row.noticeDateSource === NOTICE_DATE_MANUAL && row.noticeConfirmed);
}

/**
 * The clock fields a hand edit writes, given the row before and the dates
 * already parsed into the patch.
 *
 * - A typed notice date counts as confirmed and is locked against the reader.
 *   Clearing it leaves the date unknown and unconfirmed.
 * - A new sale date carries an estimated notice date with it. An estimate is
 *   the sale date itself (see estimatedNoticeDate in the ingest), so only a
 *   notice date that is unconfirmed and still equal to the old sale date, or
 *   missing, moves.
 * - Unticking the confirmed box releases the lock, so the reader may correct it.
 */
export function clockPatch(before: Clock, patch: Clock & { noticeConfirmedGiven?: boolean }): Clock {
  const out: Clock = {};
  if (patch.noticeDate !== undefined) {
    if (patch.noticeDate) {
      out.noticeConfirmed = patch.noticeConfirmedGiven && patch.noticeConfirmed === false ? false : true;
      out.noticeDateSource = out.noticeConfirmed ? NOTICE_DATE_MANUAL : null;
    } else {
      out.noticeConfirmed = false;
      out.noticeDateSource = null;
    }
    return out;
  }
  if (
    patch.saleDate !== undefined &&
    !before.noticeConfirmed &&
    (!before.noticeDate || sameDay(before.noticeDate, before.saleDate))
  ) {
    out.noticeDate = patch.saleDate ?? null;
  }
  if (patch.noticeConfirmedGiven && patch.noticeConfirmed === false && before.noticeDateSource) {
    out.noticeDateSource = null;
  }
  return out;
}

/** "Aug 4, 2026", read as the stored calendar day. */
export function clockDay(v: Date | string | null | undefined): string {
  const day = dayOf(v);
  if (!day) return 'unknown';
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * The note a date change leaves on the case, or null when no date moved. A
 * date moves the whole work window, so every change says what it was before.
 */
export function clockChangeNote(before: Clock, after: Clock): string | null {
  const lines: string[] = [];
  if (after.saleDate !== undefined && !sameDay(before.saleDate, after.saleDate)) {
    lines.push(`Sale date changed from ${clockDay(before.saleDate)} to ${clockDay(after.saleDate)}.`);
  }
  if (after.noticeDate !== undefined && !sameDay(before.noticeDate, after.noticeDate)) {
    const moved = after.noticeDateSource === undefined && after.saleDate !== undefined;
    lines.push(
      moved
        ? `Estimated notice date moved with it, from ${clockDay(before.noticeDate)} to ${clockDay(after.noticeDate)}.`
        : `Notice date changed from ${clockDay(before.noticeDate)} to ${clockDay(after.noticeDate)}${after.noticeDate && after.noticeConfirmed ? ', entered by hand and marked confirmed' : ''}.`,
    );
  }
  return lines.length ? lines.join(' ') : null;
}
