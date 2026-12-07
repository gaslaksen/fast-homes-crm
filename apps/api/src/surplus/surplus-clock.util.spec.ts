import { NOTICE_DATE_MANUAL, clockChangeNote, clockDay, clockPatch, readerMayWriteNotice, sameDay } from './surplus-clock.util';

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

describe('surplus clock', () => {
  describe('clockPatch', () => {
    it('confirms and locks a typed notice date', () => {
      const out = clockPatch({ noticeDate: day('2026-08-04'), noticeConfirmed: false }, { noticeDate: day('2026-08-18') });
      expect(out).toEqual({ noticeConfirmed: true, noticeDateSource: NOTICE_DATE_MANUAL });
    });

    it('leaves a cleared notice date unknown and unconfirmed', () => {
      const out = clockPatch(
        { noticeDate: day('2026-08-04'), noticeConfirmed: true, noticeDateSource: NOTICE_DATE_MANUAL },
        { noticeDate: null },
      );
      expect(out).toEqual({ noticeConfirmed: false, noticeDateSource: null });
    });

    it('moves an estimated notice date with a new sale date', () => {
      const out = clockPatch(
        { saleDate: day('2026-05-01'), noticeDate: day('2026-05-01'), noticeConfirmed: false },
        { saleDate: day('2026-05-12') },
      );
      expect(out).toEqual({ noticeDate: day('2026-05-12') });
    });

    it('fills a missing notice date from a new sale date', () => {
      const out = clockPatch({ saleDate: null, noticeDate: null, noticeConfirmed: false }, { saleDate: day('2026-05-12') });
      expect(out).toEqual({ noticeDate: day('2026-05-12') });
    });

    it('never moves a confirmed notice date with the sale', () => {
      const out = clockPatch(
        { saleDate: day('2026-05-01'), noticeDate: day('2026-05-01'), noticeConfirmed: true },
        { saleDate: day('2026-05-12') },
      );
      expect(out).toEqual({});
    });

    it('never moves an unconfirmed notice date that differs from the sale', () => {
      const out = clockPatch(
        { saleDate: day('2026-05-01'), noticeDate: day('2026-06-20'), noticeConfirmed: false },
        { saleDate: day('2026-05-12') },
      );
      expect(out).toEqual({});
    });

    it('releases the lock when the confirmed box is unticked', () => {
      const out = clockPatch(
        { noticeDate: day('2026-08-18'), noticeConfirmed: true, noticeDateSource: NOTICE_DATE_MANUAL },
        { noticeConfirmed: false, noticeConfirmedGiven: true },
      );
      expect(out).toEqual({ noticeDateSource: null });
    });
  });

  describe('readerMayWriteNotice', () => {
    it('refuses only a typed date that is still confirmed', () => {
      expect(readerMayWriteNotice({ noticeConfirmed: true, noticeDateSource: NOTICE_DATE_MANUAL })).toBe(false);
      expect(readerMayWriteNotice({ noticeConfirmed: false, noticeDateSource: NOTICE_DATE_MANUAL })).toBe(true);
      expect(readerMayWriteNotice({ noticeConfirmed: true, noticeDateSource: null })).toBe(true);
      expect(readerMayWriteNotice({})).toBe(true);
    });
  });

  describe('clockChangeNote', () => {
    it('says what each date was before', () => {
      const note = clockChangeNote(
        { saleDate: day('2026-05-01'), noticeDate: day('2026-05-01') },
        { noticeDate: day('2026-08-18'), noticeConfirmed: true, noticeDateSource: NOTICE_DATE_MANUAL },
      );
      expect(note).toBe('Notice date changed from May 1, 2026 to Aug 18, 2026, entered by hand and marked confirmed.');
    });

    it('names a moved estimate as an estimate', () => {
      const note = clockChangeNote(
        { saleDate: day('2026-05-01'), noticeDate: day('2026-05-01') },
        { saleDate: day('2026-05-12'), noticeDate: day('2026-05-12') },
      );
      expect(note).toBe(
        'Sale date changed from May 1, 2026 to May 12, 2026. Estimated notice date moved with it, from May 1, 2026 to May 12, 2026.',
      );
    });

    it('is null when nothing moved', () => {
      expect(clockChangeNote({ saleDate: day('2026-05-01') }, { saleDate: day('2026-05-01') })).toBeNull();
      expect(clockChangeNote({ saleDate: day('2026-05-01') }, { noticeConfirmed: true })).toBeNull();
    });
  });

  it('reads days as stored', () => {
    expect(clockDay(day('2026-12-31'))).toBe('Dec 31, 2026');
    expect(clockDay(null)).toBe('unknown');
    expect(sameDay(null, undefined)).toBe(true);
  });
});
