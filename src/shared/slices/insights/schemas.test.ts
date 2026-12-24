import Value from 'typebox/value';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  InsightsQuery,
  InsightsResponse,
  InsightsRunsQuery,
  InsightsRunsResponse,
  InsightsSchemas,
  type InsightsDto,
} from './schemas.js';

describe('insights slice TypeBox schemas', () => {
  it('validates the shared Insights windows, cost buckets, and paginated run drill contracts', () => {
    for (const range of ['1h', '3h', '6h', '24h', '3d', '7d', '14d', '30d', '3m', '6m', '1y', '3y', '10y']) {
      expect(Value.Check(InsightsQuery, { range })).toBe(true);
    }
    expect(Value.Check(InsightsQuery, { range: '2d' })).toBe(false);
    expect(
      Value.Check(InsightsRunsQuery, {
        range: '7d',
        provider: 'openai',
        model: 'gpt-5',
        stage: 'implementation',
        bucket: '100-300',
        limit: '100',
        cursor: 'signed-cursor',
      }),
    ).toBe(true);
    for (const changed of [
      { range: '2d' },
      { stage: 'build' },
      { bucket: '100-301' },
      { limit: '0' },
      { limit: '101' },
      { cursor: '' },
      { extra: 'value' },
      { provider: 'unsupported' },
    ]) {
      expect(Value.Check(InsightsRunsQuery, { range: '7d', ...changed }), JSON.stringify(changed)).toBe(false);
    }

    const metrics = {
      runs: 2,
      measuredRuns: 1,
      sessions: 3,
      credits: 125,
      averageCreditsPerRun: 125,
      premiumRequests: 4,
      unmeasuredRuns: 1,
      unmeasuredSessions: 1,
    };
    const bucket = {
      id: '100-300',
      label: '100 to <300 credits',
      minimumCredits: 100,
      maximumCreditsExclusive: 300,
      runs: 1,
      credits: 125,
    };
    const buckets = [
      {
        id: '0-100',
        label: '0 to <100 credits',
        minimumCredits: 0,
        maximumCreditsExclusive: 100,
        runs: 0,
        credits: 0,
      },
      bucket,
      {
        id: '300-1000',
        label: '300 to <1000 credits',
        minimumCredits: 300,
        maximumCreditsExclusive: 1000,
        runs: 0,
        credits: 0,
      },
      {
        id: '1000+',
        label: '1000+ credits',
        minimumCredits: 1000,
        maximumCreditsExclusive: null,
        runs: 0,
        credits: 0,
      },
    ];
    const summary = {
      range: '7d',
      repositories: [{ id: 'repo-1', connectionId: 'connection-1', name: 'org/repo', provider: 'github' }],
      unchecked: [],
      totals: metrics,
      models: [{ model: 'gpt-5', ...metrics }],
      stages: [{ stage: 'implementation', ...metrics }],
      modelStages: [{ model: 'gpt-5', stage: 'implementation', ...metrics }],
      costBuckets: buckets,
    };
    expect(Value.Check(InsightsResponse, summary)).toBe(true);
    type InsightBuckets = InsightsDto['costBuckets'];
    expectTypeOf<InsightBuckets[0]['id']>().toEqualTypeOf<'0-100'>();
    expectTypeOf<InsightBuckets[1]['label']>().toEqualTypeOf<'100 to <300 credits'>();
    expectTypeOf<InsightBuckets[2]['minimumCredits']>().toEqualTypeOf<300>();
    expectTypeOf<InsightBuckets[3]['maximumCreditsExclusive']>().toEqualTypeOf<null>();
    expectTypeOf<InsightBuckets[number]['runs']>().toEqualTypeOf<number>();
    expectTypeOf<InsightBuckets[number]['credits']>().toEqualTypeOf<number>();
    expect(Value.Check(InsightsResponse, { ...summary, costBuckets: buckets.slice(0, 3) })).toBe(false);
    expect(
      Value.Check(InsightsResponse, { ...summary, costBuckets: [buckets[1], buckets[0], buckets[2], buckets[3]] }),
    ).toBe(false);
    expect(
      Value.Check(InsightsResponse, {
        ...summary,
        costBuckets: buckets.map((item, index) => (index === 1 ? { ...item, maximumCreditsExclusive: 301 } : item)),
      }),
    ).toBe(false);
    expect(
      Value.Check(InsightsResponse, {
        ...summary,
        costBuckets: buckets.map((item, index) => (index === 1 ? { ...item, label: '100-300' } : item)),
      }),
    ).toBe(false);
    expect(Value.Check(InsightsResponse, { ...summary, stages: [{ stage: 'build', ...metrics }] })).toBe(false);

    expect(
      Value.Check(InsightsRunsResponse, {
        items: [
          {
            runId: 'run-1',
            repoId: 'repo-1',
            repoName: 'org/repo',
            workItemKey: '42',
            title: 'Add analytics',
            issueUrl: 'https://github.com/org/repo/issues/42',
            state: 'completed',
            credits: 125,
            premiumRequests: 4,
            unmeasuredSessions: 1,
            models: ['gpt-5'],
            stages: ['implementation'],
            updatedAt: '2026-12-07T09:00:00Z',
            selection: {
              credits: 125,
              sessions: 3,
              unmeasuredSessions: 1,
              byModelStage: [
                { model: 'gpt-5', stage: 'implementation', credits: 125, sessions: 3, unmeasuredSessions: 1 },
              ],
            },
            wholeRun: { credits: 130, sessions: 4, unmeasuredSessions: 1 },
          },
        ],
        nextCursor: 'next-page',
      }),
    ).toBe(true);
    expect(Value.Check(InsightsRunsResponse, { items: [], nextCursor: '' })).toBe(false);
    expect(InsightsSchemas.insights).toBe(InsightsResponse);
  });
});
