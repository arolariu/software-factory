import { describe, expect, it } from 'vitest';
import {
  describeCron,
  dueSlotsInWindow,
  formatUtcSlotKey,
  nextScheduledRuns,
  parseCron,
  validateTimezone,
} from './jobs-cron.js';

describe('jobs-cron', () => {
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

  it('parses valid 5-field cron expressions and rejects malformed ones', () => {
    const parsed = parseCron('0,30 8-10/2 1-5 * 1-5');
    expect(parsed).not.toBeNull();
    expect([...parsed!.minutes]).toEqual([0, 30]);
    expect([...parsed!.hours]).toEqual([8, 10]);
    expect([...parsed!.doms]).toEqual([1, 2, 3, 4, 5]);
    expect([...parsed!.dows]).toEqual([1, 2, 3, 4, 5]);

    const steppedSingle = parseCron('15/20 7 * * *');
    expect([...steppedSingle!.minutes]).toEqual([15, 35, 55]);

    expect(parseCron('invalid cron')).toBeNull();
    expect(parseCron('70 8 * * *')).toBeNull();
    expect(parseCron('0 8/0 * * *')).toBeNull();
    expect(parseCron('0 10-8 * * *')).toBeNull();
    expect(parseCron(', 8 * * *')).toBeNull();
    expect(parseCron('30x 7 * * *')).toBeNull();
    expect(parseCron('0 */2/3 * * *')).toBeNull();
    expect(parseCron('0 1-2-3 * * *')).toBeNull();
    expect(parseCron('0 7 * * 7')).toBeNull();
  });

  it('describes standard and custom cron expressions', () => {
    expect(describeCron('30 7 * * 1-5')).toEqual({ valid: true, text: 'Weekdays at 07:30' });
    expect(describeCron('0 8 * * *')).toEqual({ valid: true, text: 'Daily at 08:00' });
    expect(describeCron('0 9 * * 1')).toEqual({ valid: true, text: 'Every Mon at 09:00' });
    expect(describeCron('0 */6 * * *')).toEqual({ valid: true, text: 'Every 6 hours at :00' });
    expect(describeCron('15 10 1 * *')).toEqual({ valid: true, text: 'Custom schedule (15 10 1 * *)' });
    expect(describeCron('bad').valid).toBe(false);
  });

  it('computes nextScheduledRuns in the configured IANA timezone rather than UTC', () => {
    // 2026-12-10T05:00:00Z is Thu Dec 10 07:00 in Europe/Bucharest (UTC+2 in winter).
    // Next run of 07:30 local is 30 minutes later (05:30Z), NOT 07:30Z.
    expect(
      nextScheduledRuns('30 7 * * 1-5', 'Europe/Bucharest', new Date('2026-12-10T05:00:00Z'), 2),
    ).toEqual(['Thu Dec 10 07:30 Bucharest', 'Fri Dec 11 07:30 Bucharest']);

    // 2026-12-10T06:00:00Z is Thu Dec 10 08:00 in Europe/Bucharest — 07:30 already passed!
    // A UTC-only evaluator would erroneously return Thu Dec 10 07:30.
    expect(
      nextScheduledRuns('30 7 * * 1-5', 'Europe/Bucharest', new Date('2026-12-10T06:00:00Z'), 2),
    ).toEqual(['Fri Dec 11 07:30 Bucharest', 'Mon Dec 14 07:30 Bucharest']);

    // Matching due slot in UTC is 05:30Z, not 07:30Z.
    expect(
      dueSlotsInWindow(
        '30 7 * * 1-5',
        'Europe/Bucharest',
        Date.parse('2026-12-10T05:00:00Z'),
        Date.parse('2026-12-10T08:00:00Z'),
      ),
    ).toEqual([Date.parse('2026-12-10T05:30:00Z')]);

    // UTC formatting omits the timezone suffix.
    expect(
      nextScheduledRuns('30 7 * * 1-5', 'UTC', new Date('2026-12-09T10:00:00Z'), 3),
    ).toEqual(['Thu Dec 10 07:30', 'Fri Dec 11 07:30', 'Mon Dec 14 07:30']);

    // Invalid expressions, timezones, or non-positive counts return [].
    expect(nextScheduledRuns('bad', 'UTC', new Date('2026-12-10T05:00:00Z'), 2)).toEqual([]);
    expect(nextScheduledRuns('30 7 * * *', 'Mars/Olympus', new Date('2026-12-10T05:00:00Z'), 2)).toEqual([]);
    expect(nextScheduledRuns('30 7 * * *', 'UTC', new Date('2026-12-10T05:00:00Z'), 0)).toEqual([]);
  });

  it('skips non-existent spring-forward wall times cleanly on DST transition', () => {
    // 2026-03-08 in America/New_York: 01:59 EST (06:59Z) -> 03:00 EDT (07:00Z).
    expect(
      dueSlotsInWindow(
        '30 2 * * *',
        'America/New_York',
        Date.parse('2026-03-08T06:00:00Z'),
        Date.parse('2026-03-08T09:00:00Z'),
      ),
    ).toEqual([]);

    expect(
      dueSlotsInWindow(
        '30 3 * * *',
        'America/New_York',
        Date.parse('2026-03-08T07:00:00Z'),
        Date.parse('2026-03-08T08:00:00Z'),
      ),
    ).toEqual([Date.parse('2026-03-08T07:30:00Z')]);

    // Sub-hour DST spring-forward: 2026-09-27 in Pacific/Chatham jumps 02:45 -> 03:45 (at 2026-09-26T14:00:00Z).
    // Starting right before 02:30 local (13:44Z -> cursor 13:45Z = 02:30) must not overshoot 03:50 local.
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

  it('deduplicates repeated fall-back wall times across both wide and narrow windows', () => {
    // 2026-11-01 in America/New_York: 01:30 occurs at 05:30Z (EDT) and 06:30Z (EST).
    expect(
      dueSlotsInWindow(
        '30 1 * * *',
        'America/New_York',
        Date.parse('2026-11-01T05:00:00Z'),
        Date.parse('2026-11-01T07:00:00Z'),
      ),
    ).toEqual([Date.parse('2026-11-01T05:30:00Z')]);

    // A narrow 10-minute scheduler window around the second occurrence (06:30Z) must not fire again.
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
