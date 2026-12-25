import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ArtifactBranchDriftQuery,
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
  NullableArtifactBranchStatus,
} from './schemas.js';

describe('artifacts slice TypeBox schemas', () => {
  it('validates artifact branch status and drift DTOs', () => {
    const sha = 'a'.repeat(40);
    const status = {
      connectionId: 'conn-1',
      branchName: 'software-factory-artifacts-arolariu',
      ownerAlias: 'arolariu',
      state: 'ready',
      reasonCode: null,
      rootCommitSha: sha,
      lastFactoryCommitSha: sha,
      observedHeadSha: sha,
      lastVerifiedAt: '2026-12-09T00:00:00.000Z',
    };
    expect(Value.Check(ArtifactBranchStatus, status)).toBe(true);
    expect(Value.Check(NullableArtifactBranchStatus, null)).toBe(true);
    expect(Value.Check(NullableArtifactBranchStatus, status)).toBe(true);
    expect(
      Value.Check(ArtifactBranchStatus, {
        ...status,
        state: 'unavailable',
        reasonCode: 'MISSING_WRITE_PERMISSION',
        rootCommitSha: null,
        lastFactoryCommitSha: null,
        observedHeadSha: null,
        lastVerifiedAt: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(ArtifactBranchStatus, {
        ...status,
        branchName: null,
        ownerAlias: null,
        state: 'needs_recovery',
        reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
        rootCommitSha: null,
        lastFactoryCommitSha: null,
        observedHeadSha: null,
        lastVerifiedAt: null,
      }),
    ).toBe(true);
    for (const invalid of [
      { ...status, state: 'unknown' },
      { ...status, reasonCode: 'NOT_A_REASON' },
      { ...status, branchName: 'software-factory/issue-attachments' },
      { ...status, branchName: null, ownerAlias: null },
      {
        ...status,
        branchName: null,
        ownerAlias: null,
        state: 'needs_recovery',
        reasonCode: 'PROVISIONING_UNCERTAIN',
        rootCommitSha: null,
        lastFactoryCommitSha: null,
        observedHeadSha: null,
      },
      {
        ...status,
        branchName: null,
        state: 'needs_recovery',
        reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
        rootCommitSha: null,
        lastFactoryCommitSha: null,
        observedHeadSha: null,
      },
      { ...status, ownerAlias: 'Bad/Alias' },
      { ...status, rootCommitSha: 'short-sha' },
      { ...status, lastVerifiedAt: 'not-a-date' },
      { ...status, extra: true },
    ]) {
      expect(Value.Check(ArtifactBranchStatus, invalid), JSON.stringify(invalid)).toBe(false);
    }
    expect(Value.Check(ArtifactBranchStatus, { ...status, pendingMetadataCount: 3 })).toBe(true);
    expect(Value.Check(ArtifactBranchStatus, { ...status, pendingMetadataCount: -1 })).toBe(false);

    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '0', limit: '25' })).toBe(true);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '-1' })).toBe(false);
    expect(
      Value.Check(ArtifactBranchDriftResponse, {
        baseSha: sha,
        headSha: sha,
        files: [
          {
            path: 'jobs/nightly.yaml',
            status: 'modified',
            patch: '@@ -1 +1 @@',
            valid: true,
            validationError: null,
          },
        ],
        valid: true,
        totalFiles: 1,
        offset: 0,
        limit: 25,
        hasMore: false,
        truncated: false,
        omittedCount: 0,
      }),
    ).toBe(true);
  });

  it('bounds drift pages and rejects unknown fields', () => {
    const drift = {
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      files: [
        {
          path: 'jobs/nightly-ci-triage/job.yaml',
          status: 'modified',
          patch: '@@ -1,1 +1,1 @@\n-status: active\n+status: paused',
          valid: true,
          validationError: null,
        },
        {
          path: 'jobs/nightly-ci-triage/versions/v2.yaml',
          status: 'added',
          patch: null,
          valid: false,
          validationError: 'Invalid cron expression.',
        },
      ],
      valid: false,
      totalFiles: 52,
      offset: 0,
      limit: 50,
      hasMore: true,
      truncated: true,
      omittedCount: 50,
    };
    expect(Value.Check(ArtifactBranchDriftResponse, drift)).toBe(true);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, extra: true })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, limit: 0 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, limit: 51 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, offset: -1 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, totalFiles: -1 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, omittedCount: -1 })).toBe(false);

    expect(Value.Check(ArtifactBranchDriftQuery, {})).toBe(true);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '0', limit: '50' })).toBe(true);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '50', limit: '1' })).toBe(true);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '-1' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '01' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { limit: '0' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { limit: '51' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { extra: '1' })).toBe(false);
  });
});
