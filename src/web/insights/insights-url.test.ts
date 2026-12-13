import { describe, expect, it } from 'vitest';
import {
  defaultInsightsUrlState,
  INSIGHTS_URL_KEYS,
  parseInsightsUrl,
  serializeInsightsUrl,
  type InsightsUrlState,
} from './insights-url.js';

const url = (path = '/insights') => new URL(path, 'https://factory.test');

describe('Insights URL contract', () => {
  it('owns every existing filter and the inspected run without inventing sort or transient state', () => {
    expect(INSIGHTS_URL_KEYS).toEqual([
      'range',
      'metric',
      'excludeUnknown',
      'model',
      'stage',
      'bucket',
      'from',
      'to',
      'workMode',
      'state',
      'run',
    ]);
    expect(INSIGHTS_URL_KEYS).not.toContain('sort');
    expect(INSIGHTS_URL_KEYS).not.toContain('cursor');
    expect(INSIGHTS_URL_KEYS).not.toContain('chart');
    expect(INSIGHTS_URL_KEYS).not.toContain('lens');
    expect(parseInsightsUrl(url('/insights?sort=credits&chart=table&cursor=next'))).toEqual(defaultInsightsUrlState);
  });

  it('parses no parameters into the documented defaults', () => {
    expect(parseInsightsUrl(url())).toEqual({
      range: '7d',
      metric: 'credits',
      excludeUnknown: false,
    });
    expect(defaultInsightsUrlState).toEqual(parseInsightsUrl(url()));
  });

  it('round-trips every state dimension without changing model text or paired dates', () => {
    const state: InsightsUrlState = {
      range: '30d',
      metric: 'usd',
      excludeUnknown: true,
      model: 'Claude Sonnet + preview/4.5',
      stage: 'merge_conflict_solving',
      bucket: '300-1000',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-13T19:30:00.125Z',
      workMode: 'factory_managed',
      state: 'needs_attention',
      run: 'run.42:piece-a',
    };
    const serialized = serializeInsightsUrl(url('/insights?repo=r1&view=detail#models'), state);

    expect(serialized.searchParams.get('repo')).toBe('r1');
    expect(serialized.searchParams.get('view')).toBe('detail');
    expect(serialized.hash).toBe('#models');
    expect(parseInsightsUrl(serialized)).toEqual(state);
    expect(parseInsightsUrl(serialized)).not.toHaveProperty('sort');
  });

  it('accepts the shared analytics enums and typed wire enums', () => {
    expect(parseInsightsUrl(url('/insights?range=1h&stage=planning&bucket=0-100&workMode=github_managed&state=completed')))
      .toMatchObject({
        range: '1h',
        stage: 'planning',
        bucket: '0-100',
        workMode: 'github_managed',
        state: 'completed',
      });
    expect(parseInsightsUrl(url('/insights?range=10y&metric=runs&stage=unknown&bucket=1000%2B&workMode=factory_managed&state=failed')))
      .toMatchObject({
        range: '10y',
        metric: 'runs',
        stage: 'unknown',
        bucket: '1000+',
        workMode: 'factory_managed',
        state: 'failed',
      });
  });

  it('requires exact duplicate-free single values for all owned parameters', () => {
    const values = new Map([
      ['range', ['3d', '7d']],
      ['metric', ['runs', 'runs']],
      ['excludeUnknown', ['1', '1']],
      ['model', ['gpt-5', 'gpt-5']],
      ['stage', ['review', 'review']],
      ['bucket', ['100-300', '100-300']],
      ['from', ['2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z']],
      ['to', ['2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z']],
      ['workMode', ['github_managed', 'github_managed']],
      ['state', ['completed', 'completed']],
      ['run', ['run-1', 'run-1']],
    ] as const);

    for (const [key, [first, second]] of values) {
      const source = url();
      source.searchParams.append(key, first);
      source.searchParams.append(key, second);
      if (key === 'from') source.searchParams.set('to', '2026-12-02T00:00:00Z');
      if (key === 'to') source.searchParams.set('from', '2026-12-01T00:00:00Z');
      const parsed = parseInsightsUrl(source);
      expect(parsed).toEqual(defaultInsightsUrlState);
    }
  });

  it('falls back from malformed enums, identifiers, booleans, and model values', () => {
    const source = url('/insights?range=year&metric=cost&excludeUnknown=true&model=&stage=build&bucket=cheap&workMode=cloud&state=done&run=bad%2Frun');
    expect(parseInsightsUrl(source)).toEqual(defaultInsightsUrlState);

    const tooLong = url();
    tooLong.searchParams.set('model', 'm'.repeat(129));
    expect(parseInsightsUrl(tooLong)).toEqual(defaultInsightsUrlState);

    const maximumLength = url();
    maximumLength.searchParams.set('model', String.fromCodePoint(0x1f916).repeat(128));
    expect(Array.from(parseInsightsUrl(maximumLength).model!)).toHaveLength(128);
  });

  it('accepts a complete valid ISO time pair and rejects missing, malformed, or inverted pairs', () => {
    const from = '2026-12-01T00:00:00Z';
    const to = '2026-12-01T01:00:00.999Z';
    expect(parseInsightsUrl(url(`/insights?from=${from}&to=${to}`))).toMatchObject({ from, to });
    expect(parseInsightsUrl(url(`/insights?from=${from}&to=${from}`))).toMatchObject({ from, to: from });
    expect(parseInsightsUrl(url(
      '/insights?from=2026-12-01T00:00:00.0001Z&to=2026-12-01T00:00:00.0009Z',
    ))).toMatchObject({
      from: '2026-12-01T00:00:00.0001Z',
      to: '2026-12-01T00:00:00.0009Z',
    });

    for (const query of [
      `from=${from}`,
      `to=${to}`,
      `from=2026-02-30T00:00:00Z&to=${to}`,
      `from=not-a-date&to=${to}`,
      `from=${to}&to=${from}`,
      `from=2026-12-01&to=${to}`,
      `from=2026-12-01T00:00:00%2B00:00&to=${to}`,
      'from=2026-12-01T00:00:00.0009Z&to=2026-12-01T00:00:00.0001Z',
    ]) {
      const parsed = parseInsightsUrl(url(`/insights?${query}`));
      expect(parsed).not.toHaveProperty('from');
      expect(parsed).not.toHaveProperty('to');
    }
  });

  it('omits defaults and removes malformed or duplicate owned values during serialization', () => {
    const dirty = url('/insights?repo=r1&range=7d&range=30d&metric=credits&excludeUnknown=0&model=&stage=build&from=bad&to=also-bad&run=bad%2Frun#details');
    const serialized = serializeInsightsUrl(dirty, parseInsightsUrl(dirty));

    expect(serialized.toString()).toBe('https://factory.test/insights?repo=r1#details');
    expect(dirty.search).toContain('range=7d');
  });

  it('canonicalizes invalid runtime state instead of emitting owned garbage', () => {
    const candidate = {
      range: 'invalid',
      metric: 'cost',
      excludeUnknown: false,
      model: '',
      stage: 'build',
      bucket: 'cheap',
      from: '2026-12-02T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
      workMode: 'cloud',
      state: 'done',
      run: 'bad/run',
    } as unknown as Partial<InsightsUrlState>;
    const serialized = serializeInsightsUrl(url('/insights?repo=r1'), candidate);

    expect(serialized.toString()).toBe('https://factory.test/insights?repo=r1');
  });

  it('preserves unrelated parameters, repeated unrelated values, repo, path, and hash', () => {
    const source = url('/insights?repo=repo-1&utm=a&utm=b&sort=credits&tab=models#costs');
    const serialized = serializeInsightsUrl(source, {
      range: '14d',
      metric: 'sessions',
      excludeUnknown: true,
      state: 'ready_for_review',
      run: 'run_7',
    });

    expect(serialized.pathname).toBe('/insights');
    expect(serialized.searchParams.get('repo')).toBe('repo-1');
    expect(serialized.searchParams.getAll('utm')).toEqual(['a', 'b']);
    expect(serialized.searchParams.get('sort')).toBe('credits');
    expect(serialized.searchParams.get('tab')).toBe('models');
    expect(serialized.hash).toBe('#costs');
    expect(parseInsightsUrl(serialized).run).toBe('run_7');
    expect(source.search).toBe('?repo=repo-1&utm=a&utm=b&sort=credits&tab=models');
  });
});
