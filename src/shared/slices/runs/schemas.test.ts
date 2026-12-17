import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  AnswerRunQuestionRequest,
  ByocQuestionSchema,
  ByRunQuestionParams,
  MergeRunRequest,
  PlanDecisionRequest,
  RunAcceptedResponse,
  RunActionRequest,
  RunActivityQuery,
  RunActivityResponse,
  RunDefaultsBody,
  RunDetailResponse,
  RunOptionsQuery,
  RunOptionsResponse,
  RunOwnershipSchema,
  RunPullFileQuery,
  RunPullFileResponse,
  RunPullResponse,
  RunQuery,
  RunSchemas,
  RunsOverviewQuery,
  RunsResponse,
  StartRunRequest,
  TakeoverPreviewResponse,
  TakeoverRunRequest,
} from './schemas.js';

describe('runs slice TypeBox schemas', () => {
  it('validates startRun, runOptions, runQuery, runDefaults, and mergeRun contracts strictly', () => {
    const runnerId = '11111111-2222-4333-8444-555555555555';
    expect(Value.Check(RunOptionsQuery, {})).toBe(true);
    expect(Value.Check(RunOptionsQuery, { copilotAccountId: 'cop-1' })).toBe(true);
    expect(Value.Check(ByRunQuestionParams, { id: 'run-1', questionId: 'q-1' })).toBe(true);
    expect(Value.Check(RunAcceptedResponse, { runId: 'run-1', state: 'planning' })).toBe(true);
    expect(Value.Check(RunQuery, { state: 'active', limit: '25' })).toBe(true);
    expect(Value.Check(RunsOverviewQuery, { range: '7d', repoId: 'repo-1' })).toBe(true);

    expect(
      Value.Check(StartRunRequest, {
        startRequestId: 'req-1',
        workItemKey: '42',
        copilotAccountId: 'cop-1',
        workMode: 'byoc',
        runnerId,
        customInstructions: 'Keep commits focused.',
      }),
    ).toBe(true);
    expect(
      Value.Check(StartRunRequest, {
        startRequestId: 'req-1',
        workItemKey: '42',
        copilotAccountId: 'cop-1',
        workMode: 'factory_managed',
        customInstructions: 'bad\u0000null',
      }),
    ).toBe(false);

    expect(
      Value.Check(RunOptionsResponse, {
        copilotAccountId: 'cop-1',
        start: { available: true },
        workModes: {
          github_managed: { available: true },
          factory_managed: { available: true },
          byoc: { available: false, reasonCode: 'RUNNER_OFFLINE' },
        },
        models: {
          availability: { available: true },
          items: [
            {
              id: 'gpt-5',
              name: 'GPT-5',
              family: 'openai',
              supportedEfforts: ['medium', 'high'],
              workModes: ['github_managed', 'factory_managed', 'byoc'],
            },
          ],
        },
        defaults: null,
        limits: {
          maxPieces: 6,
          maxParallel: 3,
          maxPlanRevisions: 3,
          maxReviewRounds: 2,
          maxConflictAttempts: 3,
          conflictStageMs: 1_800_000,
        },
      }),
    ).toBe(true);

    expect(
      Value.Check(RunDefaultsBody, {
        workMode: 'factory_managed',
        plannerModel: 'claude-opus-4.6',
        implementerModel: 'gpt-5',
        reviewerModel: null,
      }),
    ).toBe(true);

    expect(
      Value.Check(MergeRunRequest, {
        requestId: 'req-m1',
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
      }),
    ).toBe(true);
    expect(
      Value.Check(MergeRunRequest, {
        requestId: 'req-m1',
        method: 'fast-forward',
        expectedHeadSha: 'a'.repeat(40),
      }),
    ).toBe(false);
  });

  it('validates planDecision, runAction, BYOC questions, pull previews, takeover, and activity DTOs', () => {
    expect(Value.Check(PlanDecisionRequest, { requestId: 'r1', revision: 1, decision: 'approve' })).toBe(true);
    expect(
      Value.Check(PlanDecisionRequest, {
        requestId: 'r1',
        revision: 2,
        decision: 'request_changes',
        feedback: 'Split out migrations.',
      }),
    ).toBe(true);
    expect(
      Value.Check(PlanDecisionRequest, {
        requestId: 'r1',
        revision: 2,
        decision: 'request_changes',
        feedback: '   ',
      }),
    ).toBe(false);

    expect(Value.Check(RunActionRequest, { requestId: 'a1', action: 'recheck' })).toBe(true);
    expect(
      Value.Check(RunActionRequest, {
        requestId: 'a2',
        action: 'retry_piece',
        pieceId: 'p1',
        guidance: 'Preserve transaction boundaries.',
      }),
    ).toBe(true);
    expect(Value.Check(RunActionRequest, { requestId: 'a3', action: 'skip_piece', pieceId: 'p2' })).toBe(true);

    expect(
      Value.Check(ByocQuestionSchema, {
        id: 'q1',
        leaseId: 'l1',
        sessionRowId: 's1',
        question: 'Proceed?',
        choices: ['yes', 'no'],
        state: 'open',
        answer: null,
        createdAt: '2026-12-16T00:00:00.000Z',
        answeredAt: null,
      }),
    ).toBe(true);
    expect(Value.Check(AnswerRunQuestionRequest, { answer: 'yes' })).toBe(true);
    expect(Value.Check(AnswerRunQuestionRequest, { answer: '   ' })).toBe(false);

    const sha = 'a'.repeat(40);
    const digest = 'b'.repeat(64);
    expect(
      Value.Check(RunPullFileQuery, {
        headSha: sha,
        baseSnapshot: digest,
        fileId: digest,
        fileProof: digest,
      }),
    ).toBe(true);
    expect(
      Value.Check(RunPullFileResponse, {
        headSha: sha,
        fileId: digest,
        source: { state: 'text', text: 'const x = 1;\n' },
        diff: { state: 'removed' },
      }),
    ).toBe(true);
    expect(Value.Check(RunPullResponse, { pull: null })).toBe(true);

    expect(
      Value.Check(RunOwnershipSchema, {
        syncMode: 'owned',
        deviceId: 'dev-1',
        deviceName: 'Workstation',
        epoch: 1,
      }),
    ).toBe(true);
    expect(
      Value.Check(TakeoverPreviewResponse, {
        runId: 'run-1',
        state: 'working',
        workMode: 'github_managed',
        ownerDeviceName: 'Workstation',
        epoch: 1,
        snapshotBlobSha: sha,
        lastSnapshotAt: '2026-12-16T00:00:00.000Z',
        liveDeviceWarning: false,
        provenanceVerified: true,
        provenanceReason: null,
        models: {
          planner: 'claude-opus-4.6',
          implementer: 'gpt-5',
          reviewer: 'claude-sonnet-4.6',
          merger: 'gpt-5',
        },
        customInstructions: null,
        pendingFeedback: null,
        pieceRetryGuidance: [],
        conflictGuidance: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(TakeoverRunRequest, {
        requestId: 'req-t1',
        expectedEpoch: 1,
        copilotAccountId: 'cop-1',
      }),
    ).toBe(true);

    expect(
      Value.Check(RunActivityQuery, {
        minLevel: 'info',
        categories: 'lifecycle,tool',
        limit: '100',
        afterSeq: '0',
      }),
    ).toBe(true);
    expect(
      Value.Check(RunActivityResponse, {
        runId: 'run-1',
        workMode: 'factory_managed',
        live: false,
        finalized: true,
        mirrored: false,
        sessions: [],
        levelCounts: { error: 0, warn: 0, info: 0, debug: 0, trace: 0 },
        events: [],
        firstSeq: null,
        nextSeq: null,
        hasEarlier: false,
        hasMore: false,
      }),
    ).toBe(true);

    expect(RunSchemas.runs).toBe(RunsResponse);
    expect(RunSchemas.runDetail).toBe(RunDetailResponse);
  });
});
