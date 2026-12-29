import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { PullRequestsQuery, PullRequestsResponse } from '../pull-requests/schemas.js';
import { ProfileInputSchema } from '../repo-connectors/schemas.js';
import {
  AccessCheckRequest,
  ConfirmedRequest,
  ConnectionsResponse,
  OperationAcceptedResponse,
  OperationResponse,
  SnapshotRefreshResponse,
  SyncRequestSchema,
} from './schemas.js';

describe('repositories & pull-requests shared TypeBox schemas', () => {
  it('does not accept a made-up receipt or an immediate retry loop', () => {
    expect(Value.Check(SnapshotRefreshResponse, { state: 'queued', operationId: 'job' })).toBe(true);
    expect(Value.Check(SnapshotRefreshResponse, { state: 'queued', checkAfterMs: null })).toBe(false);
    expect(Value.Check(SnapshotRefreshResponse, { state: 'deferred', checkAfterMs: 0 })).toBe(false);
    expect(Value.Check(SnapshotRefreshResponse, { state: 'disabled', checkAfterMs: null })).toBe(true);
  });
  it('accepts a local portal destination, never a directory or a local OAuth profile', () => {
    const local = {
      id: 'connection', repoId: 'repo', provider: 'local_git', host: 'local', name: 'Example',
      repositoryUrl: '/issues?repo=repo', accountLabel: 'Local Git', state: 'connected', access: 'checked',
    };
    expect(Value.Check(ConnectionsResponse, { items: [local] })).toBe(true);
    expect(Value.Check(ConnectionsResponse, { items: [{ ...local, repositoryUrl: 'file:///example' }] })).toBe(false);
    expect(Value.Check(ConnectionsResponse, { items: [{ ...local, provider: 'github' }] })).toBe(false);
    expect(Value.Check(ProfileInputSchema, { kind: 'local_git', path: 'example' })).toBe(false);
  });

  it('validates SyncRequestSchema triggers and rejects unknown fields', () => {
    expect(Value.Check(SyncRequestSchema, {})).toBe(true);
    expect(Value.Check(SyncRequestSchema, { trigger: 'manual' })).toBe(true);
    expect(Value.Check(SyncRequestSchema, { trigger: 'automatic' })).toBe(true);
    expect(Value.Check(SyncRequestSchema, { trigger: 'scheduled' })).toBe(false);
    expect(Value.Check(SyncRequestSchema, { trigger: 'manual', extra: 1 })).toBe(false);
  });

  it('validates ConnectionsResponse with optional nullable artifactBranch status', () => {
    const base = {
      id: 'conn-1',
      repoId: 'repo-1',
      name: 'contoso/api',
      provider: 'github',
      host: 'github.com',
      repositoryUrl: 'https://github.com/contoso/api',
      accountLabel: 'alice',
      state: 'connected',
      access: 'checked',
    };
    expect(Value.Check(ConnectionsResponse, { items: [base] })).toBe(true);
    expect(Value.Check(ConnectionsResponse, { items: [{ ...base, generation: 2 }] })).toBe(true);
    expect(Value.Check(ConnectionsResponse, { items: [{ ...base, generation: 0 }] })).toBe(false);
    expect(Value.Check(ConnectionsResponse, { items: [{ ...base, artifactBranch: null }] })).toBe(true);
    expect(
      Value.Check(ConnectionsResponse, {
        items: [
          {
            ...base,
            provider: 'azure_devops',
            state: 'needs_auth',
            access: 'denied',
            artifactBranch: {
              connectionId: 'conn-1',
              branchName: 'software-factory-artifacts-alice',
              ownerAlias: 'alice',
              state: 'ready',
              reasonCode: null,
              rootCommitSha: 'a'.repeat(40),
              lastFactoryCommitSha: 'b'.repeat(40),
              observedHeadSha: 'b'.repeat(40),
              lastVerifiedAt: '2026-12-16T00:00:00.000Z',
              pendingMetadataCount: 0,
            },
          },
        ],
      }),
    ).toBe(true);
    expect(Value.Check(ConnectionsResponse, { items: [{ ...base, state: 'unknown' }] })).toBe(false);
    expect(
      Value.Check(ConnectionsResponse, {
        items: [{ ...base, repositoryUrl: 'https://user:secret@github.com/contoso/api' }],
      }),
    ).toBe(false);
  });

  it('validates AccessCheckRequest, ConfirmedRequest, OperationAcceptedResponse, and OperationResponse', () => {
    expect(Value.Check(AccessCheckRequest, {})).toBe(true);
    expect(Value.Check(AccessCheckRequest, { connectionId: 'conn-1' })).toBe(true);
    expect(Value.Check(AccessCheckRequest, { connectionId: 'conn-1', extra: true })).toBe(false);

    expect(Value.Check(ConfirmedRequest, { confirmed: true })).toBe(true);
    expect(Value.Check(ConfirmedRequest, { confirmed: false })).toBe(false);
    expect(Value.Check(ConfirmedRequest, {})).toBe(false);

    expect(Value.Check(OperationAcceptedResponse, { operationId: 'op-1' })).toBe(true);
    expect(Value.Check(OperationAcceptedResponse, { operationId: '../escape' })).toBe(false);

    for (const kind of [
      'sync_connection',
      'plan_decision',
      'run_action',
      'stop_run',
    ]) {
      expect(
        Value.Check(OperationResponse, {
          id: 'op:1',
          kind,
          state: 'completed',
          problemCode: null,
        }),
      ).toBe(true);
    }
    expect(
      Value.Check(OperationResponse, {
        id: 'op-sync',
        kind: 'sync_connection',
        state: 'partial',
        problemCode: 'PROVIDER_ERROR',
        sources: [
          { name: 'work_items', state: 'updated' },
          { name: 'pull_requests', state: 'unchanged' },
          { name: 'sessions', state: 'unavailable' },
        ],
      }),
    ).toBe(true);
    expect(
      Value.Check(OperationResponse, {
        id: 'op-bad',
        kind: 'unknown_kind',
        state: 'completed',
        problemCode: null,
      }),
    ).toBe(false);
  });

  it('validates PullRequestsQuery and PullRequestsResponse without checks fields', () => {
    expect(Value.Check(PullRequestsQuery, { state: 'active' })).toBe(true);
    expect(Value.Check(PullRequestsQuery, { state: 'closed', limit: '50', cursor: 'abc.def' })).toBe(true);
    expect(Value.Check(PullRequestsQuery, { state: 'open' })).toBe(false);
    expect(Value.Check(PullRequestsQuery, { state: 'active', limit: '101' })).toBe(false);

    const row = {
      key: '12',
      title: 'Extract repositories slice',
      url: 'https://github.com/contoso/api/pull/12',
      sourceBranch: 'slice/repos',
      targetBranch: 'main',
      state: 'active',
      draft: false,
      author: { id: '42', displayName: 'alice' },
      origin: 'factory',
      session: { kind: 'github_cloud', url: 'https://github.com/contoso/api/tasks/1' },
    };
    expect(
      Value.Check(PullRequestsResponse, {
        freshness: 'current',
        items: [row],
        nextCursor: null,
        fetchedAt: '2026-12-16T00:00:00.000Z',
      }),
    ).toBe(true);
    expect(
      Value.Check(PullRequestsResponse, {
        freshness: 'not_synced',
        items: null,
        nextCursor: null,
        fetchedAt: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(PullRequestsResponse, {
        freshness: 'current',
        items: [{ ...row, checks: null }],
        nextCursor: null,
        fetchedAt: '2026-12-16T00:00:00.000Z',
      }),
    ).toBe(false);
  });
});
