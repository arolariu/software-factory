import { describe, expect, it } from 'vitest';
import {
  describeCron,
  dueSlotsInWindow,
  formatUtcSlotKey,
  nextScheduledInstants,
  nextScheduledRuns,
  parseCron,
  validateTimezone,
} from './cron.js';

describe('jobs slice cron evaluator', () => {
  it('pairs the same instants across DST gaps without repeating a fall-back wall time', () => {
    expect(nextScheduledInstants('30 1 * * *', 'America/New_York', new Date('2026-11-01T00:00:00Z'), 2))
      .toEqual([Date.parse('2026-11-01T05:30:00Z'), Date.parse('2026-11-02T06:30:00Z')]);
    expect(nextScheduledInstants('30 2 * * *', 'America/New_York', new Date('2026-03-07T00:00:00Z')))
      .toEqual([Date.parse('2026-03-07T07:30:00Z'), Date.parse('2026-03-09T06:30:00Z'), Date.parse('2026-03-10T06:30:00Z')]);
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

  it('skips non-existent spring-forward wall times cleanly on DST transition', () => {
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
