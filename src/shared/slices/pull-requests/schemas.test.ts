import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { PullRequestSchemas, PullRequestsQuery, PullRequestsResponse } from './schemas.js';

describe('pull-requests slice TypeBox schemas', () => {
  it('validates pull-request queries and excludes checks from repository pull-request snapshots', () => {
    expect(Value.Check(PullRequestsQuery, { state: 'active', limit: '25' })).toBe(true);
    expect(Value.Check(PullRequestsQuery, { state: 'unknown' })).toBe(false);
    const pull = {
      key: '1',
      title: 'Pull',
      url: 'https://github.com/org/repo/pull/1',
      sourceBranch: 'topic',
      targetBranch: 'main',
      state: 'active',
      draft: false,
      author: null,
      origin: 'unknown',
      session: null,
    };
    const snapshot = {
      freshness: 'current',
      items: [pull],
      nextCursor: null,
      fetchedAt: '2026-11-27T00:00:00Z',
    };
    expect(Value.Check(PullRequestsResponse, snapshot)).toBe(true);
    expect(Value.Check(PullRequestsResponse, { ...snapshot, items: [{ ...pull, checks: null }] })).toBe(false);
    expect(PullRequestSchemas.pullRequests).toBe(PullRequestsResponse);
  });
});
