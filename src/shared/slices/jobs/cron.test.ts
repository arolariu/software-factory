import { describe, expect, it, vi } from 'vitest';
import {
  describeCron,
  dueSlotsInWindow,
  formatUtcSlotKey,
  nextScheduledInstants,
  nextScheduledRuns,
  validateTimezone,
} from './cron.js';

describe('jobs slice cron evaluator', () => {
  it('bounds the calendar search when every annual candidate falls in a spring gap', () => {
    const start = Date.parse('2026-03-01T00:00Z');
    const zone = 'America/New_York';
    const expr = '* 2 * MAR +SUN#2';
    const format = Intl.DateTimeFormat.prototype.formatToParts;
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function (
      this: Intl.DateTimeFormat, date,
    ) {
      if (Number(date) > Date.parse('2028-01-02T00:00Z')) throw new Error('Calendar search escaped the preview years');
      return format.call(this, date);
    });
    try {
      expect(nextScheduledInstants(expr, zone, new Date(start))).toEqual([]);
      expect(dueSlotsInWindow(expr, zone, start, start + 600_000)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('includes the adjacent local calendar year on both sides of New Year UTC', () => {
    const east = Date.parse('2026-12-31T10:00Z');
    const west = Date.parse('2027-01-01T07:00Z');
    expect(dueSlotsInWindow('0 0 1 JAN *', 'Pacific/Kiritimati', east, east)).toEqual([east]);
    expect(dueSlotsInWindow('0 23 31 DEC *', 'America/Los_Angeles', west, west)).toEqual([west]);
  });

  it('previews fixed times at the first valid minute in a gap and only once in a repeated hour', () => {
    expect(nextScheduledInstants('30 1 * * *', 'America/New_York', new Date('2026-11-01T00:00:00Z'), 2))
      .toEqual([Date.parse('2026-11-01T05:30:00Z'), Date.parse('2026-11-02T06:30:00Z')]);
    expect(nextScheduledInstants('30 2 * * *', 'America/New_York', new Date('2026-03-07T00:00:00Z')))
      .toEqual([Date.parse('2026-03-07T07:30:00Z'), Date.parse('2026-03-08T07:00:00Z'), Date.parse('2026-03-09T06:30:00Z')]);
    expect(nextScheduledInstants('0 0 * * *', 'Mars/Olympus')).toEqual([]);
  });

  it('validates IANA timezones and rejects unknown or malformed values', () => {
    expect(validateTimezone('UTC')).toBe(true);
    expect(validateTimezone('Europe/Bucharest')).toBe(true);
    expect(validateTimezone('America/New_York')).toBe(true);
    expect(validateTimezone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(validateTimezone('Mars/Olympus')).toBe(false);
    expect(validateTimezone('')).toBe(false);
    expect(validateTimezone(' UTC ')).toBe(false);
    expect(validateTimezone('+02:00')).toBe(false);
  });

  it('keeps legacy single, list, range and oversized steps within their original bounds', () => {
    const from = new Date('2026-12-01T07:14Z');
    expect(nextScheduledRuns('15/20 7 * * *', 'UTC', from)).toEqual([
      'Tue Dec 1 07:15', 'Tue Dec 1 07:35', 'Tue Dec 1 07:55',
    ]);
    expect(nextScheduledRuns('15/90,40-59/75 7 * * *', 'UTC', from)).toEqual([
      'Tue Dec 1 07:15', 'Tue Dec 1 07:40', 'Wed Dec 2 07:15',
    ]);
    expect(nextScheduledRuns('*/90 7/8 * * *', 'UTC', from)).toEqual([
      'Tue Dec 1 15:00', 'Tue Dec 1 23:00', 'Wed Dec 2 07:00',
    ]);
    expect(nextScheduledRuns('0,30 8-10/2 1-5 * 1-5', 'UTC', from)).toEqual([
      'Tue Dec 1 08:00', 'Tue Dec 1 08:30', 'Tue Dec 1 10:00',
    ]);
    expect(nextScheduledRuns('59/2 23/2 31/3 12/2 *', 'UTC', from)).toEqual(['Thu Dec 31 23:59']);
    expect(nextScheduledRuns('0 0 * * 6/2', 'UTC', from, 2)).toEqual(['Sat Dec 5 00:00', 'Sat Dec 12 00:00']);
  });

  it.each([
    'invalid cron', '70 8 * * *', '0 8/0 * * *', '0 10-8 * * *', ', 8 * * *', '30x 7 * * *',
    '0 */2/3 * * *', '0 1-2-3 * * *', '58-60/5 9 * * *', '0 /2 * * *', '*/0 * * * *',
    '0 9 32/2 * *', '0 9 1 13/1 *', '1-0/5 8 * * *', '0 8 * * 8', '0 9 * * * 2027',
    '0 22-24/4 * * *', '0 9 30-32/3 * *', '0 9 * 11-13/3 *', '0 9 * * 6-8/3', '0 9 * * +6-8/3',
    '0 9 * * MON-8/6', '0 9 * NOV-13/3 *', '0 9 1 * +MON-8/6',
    '@weekly', '0 0 0 * * *', '0 0 0 * * * 2027', '2026-12-01T09:00:00Z', `${'0,'.repeat(64)}0 * * * *`,
  ])('rejects a malformed or non-minute expression: %s', (expr) => {
    expect(describeCron(expr).valid).toBe(false);
  });

  it('uses either restricted day by default, counts a shared match once and accepts explicit intersection', () => {
    const start = Date.parse('2026-01-01T00:00Z');
    const end = Date.parse('2026-12-31T23:59Z');
    expect(dueSlotsInWindow('0 9 1 * 1', 'UTC', start, end)).toHaveLength(63);
    expect(dueSlotsInWindow('0 9 1 * +MON', 'UTC', start, end)).toEqual([Date.parse('2026-06-01T09:00Z')]);
    const from = new Date('2026-12-01T08:59Z');
    expect(nextScheduledRuns('0 9 1 * 1', 'UTC', from)).toEqual([
      'Tue Dec 1 09:00', 'Mon Dec 7 09:00', 'Mon Dec 14 09:00',
    ]);
    expect(nextScheduledRuns('0 9 1 * +MON', 'UTC', from, 1)).toEqual(['Mon Feb 1 09:00']);
    const monday = Date.parse('2027-02-01T09:00Z');
    expect(dueSlotsInWindow('0 9 1 * MON', 'UTC', monday, monday)).toEqual([monday]);
    expect(nextScheduledRuns('0 9 * DEC 7', 'UTC', from, 1)).toEqual(['Sun Dec 6 09:00']);
    expect(nextScheduledRuns('0 9 * * 6-7/1', 'UTC', from, 2)).toEqual(['Sat Dec 5 09:00', 'Sun Dec 6 09:00']);
    expect(nextScheduledRuns('0 9 * * MON-7/2', 'UTC', from, 2)).toEqual(['Wed Dec 2 09:00', 'Fri Dec 4 09:00']);
    expect(nextScheduledRuns('0 9 L * *', 'UTC', from, 1)).toEqual(['Thu Dec 31 09:00']);
    expect(nextScheduledRuns('0 9 5W * *', 'UTC', from, 1)).toEqual(['Fri Dec 4 09:00']);
    expect(nextScheduledRuns('0 9 * * MON#2', 'UTC', from, 1)).toEqual(['Mon Dec 14 09:00']);
  });

  it('includes aligned due boundaries, not partial minutes or the preview anchor', () => {
    const start = Date.parse('2026-12-01T08:00Z');
    expect(dueSlotsInWindow('* * * * *', 'UTC', start + 1, start + 120_000)).toEqual([start + 60_000, start + 120_000]);
    expect(dueSlotsInWindow('* * * * *', 'UTC', start + 1, start + 59_999)).toEqual([]);
    expect(nextScheduledRuns('* * * * *', 'UTC', new Date(start), 1)).toEqual(['Tue Dec 1 08:01']);
    expect(nextScheduledRuns('* * * * *', 'UTC', new Date(NaN))).toEqual([]);
    expect(nextScheduledRuns('* * * * *', 'UTC', new Date(start), 1.5)).toEqual([]);
    expect(nextScheduledRuns('0 9 31 2 *', 'UTC', new Date(start))).toEqual([]);
  });

  it('describes standard and custom cron expressions', () => {
    expect(describeCron('30 7 * * 1-5')).toEqual({ valid: true, text: 'Weekdays at 07:30' });
    expect(describeCron('0 8 * * *')).toEqual({ valid: true, text: 'Daily at 08:00' });
    expect(describeCron('0 9 * * 1')).toEqual({ valid: true, text: 'Every Mon at 09:00' });
    expect(describeCron('0 */6 * * *')).toEqual({ valid: true, text: 'Every 6 hours at :00' });
    expect(describeCron('15 10 1 * *')).toEqual({ valid: true, text: 'Custom schedule (15 10 1 * *)' });
    expect(describeCron('bad').valid).toBe(false);
  });

  it('changes only the displayed clock for a job preview, including across a DST change', () => {
    expect(nextScheduledRuns('0 9 * * *', 'America/New_York', new Date('2026-03-07T13:00:00Z'), 2, 'UTC'))
      .toEqual(['Sat Mar 7 14:00', 'Sun Mar 8 13:00']);
  });

  it('computes nextScheduledRuns in the configured IANA timezone rather than UTC', () => {
    expect(
      nextScheduledRuns('30 7 * * 1-5', 'Europe/Bucharest', new Date('2026-12-10T05:00:00Z'), 2),
    ).toEqual(['Thu Dec 10 07:30 Bucharest', 'Fri Dec 11 07:30 Bucharest']);

    expect(
      nextScheduledRuns('30 7 * * 1-5', 'Europe/Bucharest', new Date('2026-12-10T06:00:00Z'), 2),
    ).toEqual(['Fri Dec 11 07:30 Bucharest', 'Mon Dec 14 07:30 Bucharest']);

    expect(
      dueSlotsInWindow(
        '30 7 * * 1-5',
        'Europe/Bucharest',
        Date.parse('2026-12-10T05:00:00Z'),
        Date.parse('2026-12-10T08:00:00Z'),
      ),
    ).toEqual([Date.parse('2026-12-10T05:30:00Z')]);

    expect(
      nextScheduledRuns('30 7 * * 1-5', 'UTC', new Date('2026-12-09T10:00:00Z'), 3),
    ).toEqual(['Thu Dec 10 07:30', 'Fri Dec 11 07:30', 'Mon Dec 14 07:30']);

    expect(nextScheduledRuns('bad', 'UTC', new Date('2026-12-10T05:00:00Z'), 2)).toEqual([]);
    expect(nextScheduledRuns('30 7 * * *', 'Mars/Olympus', new Date('2026-12-10T05:00:00Z'), 2)).toEqual([]);
    expect(nextScheduledRuns('30 7 * * *', 'UTC', new Date('2026-12-10T05:00:00Z'), 0)).toEqual([]);
  });

  it('shifts fixed spring-gap times to the first valid minute but skips missing interval slots', () => {
    expect(
      dueSlotsInWindow(
        '30 2 * * *',
        'America/New_York',
        Date.parse('2026-03-08T06:00:00Z'),
        Date.parse('2026-03-08T09:00:00Z'),
      ),
    ).toEqual([Date.parse('2026-03-08T07:00:00Z')]);
    expect(dueSlotsInWindow('*/30 2 * * *', 'America/New_York',
      Date.parse('2026-03-08T06:00Z'), Date.parse('2026-03-08T09:00Z'))).toEqual([]);

    expect(
      dueSlotsInWindow(
        '30 3 * * *',
        'America/New_York',
        Date.parse('2026-03-08T07:00:00Z'),
        Date.parse('2026-03-08T08:00:00Z'),
      ),
    ).toEqual([Date.parse('2026-03-08T07:30:00Z')]);

    expect(
      nextScheduledRuns('50 3 * * *', 'Pacific/Chatham', new Date('2026-09-26T13:44:00Z'), 2),
    ).toEqual(['Sun Sep 27 03:50 Chatham', 'Mon Sep 28 03:50 Chatham']);
    expect(
      nextScheduledRuns('50 3 * * *', 'Pacific/Chatham', new Date('2026-09-26T13:15:00Z'), 1),
    ).toEqual(['Sun Sep 27 03:50 Chatham']);
    expect(
      dueSlotsInWindow(
        '50 3 * * *',
        'Pacific/Chatham',
        Date.parse('2026-09-26T13:45:00Z'),
        Date.parse('2026-09-26T14:15:00Z'),
      ),
    ).toEqual([Date.parse('2026-09-26T14:05:00Z')]);
  });

  it('includes both interval occurrences but only the first fixed time in a repeated hour', () => {
    expect(dueSlotsInWindow('*/30 1 * * *', 'America/New_York',
      Date.parse('2026-11-01T05:00Z'), Date.parse('2026-11-01T06:30Z')))
      .toEqual(['05:00', '05:30', '06:00', '06:30'].map((time) => Date.parse(`2026-11-01T${time}Z`)));
    expect(
      dueSlotsInWindow(
        '30 1 * * *',
        'America/New_York',
        Date.parse('2026-11-01T05:00:00Z'),
        Date.parse('2026-11-01T07:00:00Z'),
      ),
    ).toEqual([Date.parse('2026-11-01T05:30:00Z')]);

    expect(
      dueSlotsInWindow(
        '30 1 * * *',
        'America/New_York',
        Date.parse('2026-11-01T06:25:00Z'),
        Date.parse('2026-11-01T06:35:00Z'),
      ),
    ).toEqual([]);
  });

  it('handles invalid inputs in dueSlotsInWindow and formats UTC slot keys', () => {
    expect(dueSlotsInWindow('bad', 'UTC', 0, 60_000)).toEqual([]);
    expect(dueSlotsInWindow('0 * * * *', 'Mars/Olympus', 0, 60_000)).toEqual([]);
    expect(dueSlotsInWindow('0 * * * *', 'UTC', 120_000, 60_000)).toEqual([]);
    expect(dueSlotsInWindow('0 * * * *', 'UTC', Number.NaN, 60_000)).toEqual([]);

    expect(formatUtcSlotKey(Date.parse('2026-12-10T07:30:00Z'))).toBe('20261210T0730Z');
    expect(() => formatUtcSlotKey(Number.NaN)).toThrow(RangeError);
  });
});
