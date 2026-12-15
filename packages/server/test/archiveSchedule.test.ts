import { describe, expect, it } from 'vitest';
import { archiveRunDue, parseArchiveRunTime } from '../src/archive.js';

const daily = { enabled: 1, schedule: 'daily', weekday: 0, timezone: 'Asia/Bangkok' };

describe('archive scheduler reads lastRunAt in both stored formats', () => {
  it('reads the SQLite CURRENT_TIMESTAMP form (written before 1.4.5) as UTC', () => {
    expect(parseArchiveRunTime('2026-12-15 01:30:00')?.toISOString()).toBe('2026-12-15T01:30:00.000Z');
  });

  it('reads the ISO-8601 form written from 1.4.5 on', () => {
    expect(parseArchiveRunTime('2026-12-15T01:30:00.000Z')?.toISOString()).toBe('2026-12-15T01:30:00.000Z');
  });

  it('treats a missing or unreadable value as never run', () => {
    expect(parseArchiveRunTime(null)).toBeNull();
    expect(parseArchiveRunTime('')).toBeNull();
    expect(parseArchiveRunTime('not a time')).toBeNull();
  });

  it('runs a daily policy once per local day, whichever format lastRunAt has', () => {
    for (const lastRunAt of ['2026-12-15 01:00:00', '2026-12-15T01:00:00.000Z']) {
      // 01:00 UTC is 08:00 in Bangkok on 15 Dec: a check at 17:00 that day is not due, a check at 00:30 on 16 Dec is.
      expect(archiveRunDue({ ...daily, lastRunAt }, new Date('2026-12-15T10:00:00Z'))).toBe(false);
      expect(archiveRunDue({ ...daily, lastRunAt }, new Date('2026-12-15T17:30:00Z'))).toBe(true);
    }
  });

  it('compares old-format values in UTC, not in the server timezone', () => {
    // 17:30 UTC on 15 Dec is 00:30 on 16 Dec in Bangkok. At 02:00 Bangkok on 16 Dec it is the same local day: not due.
    expect(archiveRunDue({ ...daily, lastRunAt: '2026-12-15 17:30:00' }, new Date('2026-12-15T19:00:00Z'))).toBe(false);
  });

  it('runs a weekly policy only on its weekday', () => {
    const tuesday = new Date('2026-12-15T05:00:00Z'); const monday = new Date('2026-12-14T05:00:00Z');
    expect(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Bangkok', weekday: 'short' }).format(tuesday)).toBe('Tue');
    const weekly = { ...daily, schedule: 'weekly', weekday: 2, lastRunAt: '2026-12-08 05:00:00' };
    expect(archiveRunDue(weekly, tuesday)).toBe(true);
    expect(archiveRunDue(weekly, monday)).toBe(false);
  });

  it('treats an unreadable lastRunAt as never run instead of throwing', () => {
    expect(archiveRunDue({ ...daily, lastRunAt: 'not a time' }, new Date('2026-12-15T10:00:00Z'))).toBe(true);
  });
});
