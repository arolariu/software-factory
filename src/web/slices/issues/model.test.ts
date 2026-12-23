import { describe, expect, it, vi } from 'vitest';
import type { ControlRoomRunDto } from '../../../shared/slices/runs/schemas.js';
import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { logIssuesSnapshotFailures } from './api.js';
import { draftParts } from './edit-values.js';
import {
  applyReconciledEdits,
  applySavedIssueOverlay,
  attachmentUploadErrorMessage,
  automaticSyncFailureMessage,
  buildAttachmentRecoveryEntry,
  buildCreatedIssueDetail,
  collectFailedRecoveryTargets,
  composerSlotKey,
  computeDuplicateRunCollisions,
  createAutomaticSyncState,
  evaluateAutomaticSyncEpisode,
  extractExistingEffectId,
  extractReferencedReceipts,
  filterIssueRows,
  imageMarkdown,
  formatAutomaticSyncProgressLabel,
  issueRowId,
  isValidWholeDraftResponse,
  mergeAutomaticSyncFailures,
  mergeCreatedAndEditedRows,
  prevalidateAttachmentSelection,
  reconcileOpenEditedIssues,
  shouldPollIssuesPage,
  similarOpenIssues,
  validateComposerFieldDraftResult,
} from './model.js';
import type { CreatedIssue, EditedIssue, IssuesData } from './types.js';

it('keeps both halves of a supplementary character together at the AI context boundary', () => {
  const prefix = 'x'.repeat(19_999);
  expect(draftParts(`${prefix}\u{1F642}z`)).toEqual({ included: prefix, omitted: '\u{1F642}z' });
  expect(draftParts('x'.repeat(21_000)).omitted).toHaveLength(1_000);
  expect(draftParts(`\u{1F642}${'a'.repeat(19_998)}`).omitted).toBe('');
});

const connA: ConnectionItemDto = {
  id: 'c1',
  repoId: 'r1',
  name: 'contoso/api',
  provider: 'github',
  host: 'github.com',
  repositoryUrl: 'https://github.com/contoso/api',
  accountLabel: 'alice',
  state: 'connected',
  access: 'checked',
};

const connB: ConnectionItemDto = {
  ...connA,
  id: 'c2',
  repoId: 'r2',
  name: 'contoso/web',
};

const baseIssue: IssueRowDto = {
  key: '10',
  title: 'Fix search',
  url: 'https://github.com/contoso/api/issues/10',
  state: 'open',
  author: { id: 'u1', displayName: 'Alice' },
  createdAt: '2026-12-16T00:00:00.000Z',
  assignees: [],
  revision: 'rev-1',
  linkedPr: null,
  launch: { available: true },
  run: null,
  createdInFactory: true,
};

it('puts issues with a run first and keeps the newest first within each group', () => {
  const row = (key: string, day: number, run: IssueRowDto['run'] = null) =>
    ({ connection: connA, item: { ...baseIssue, key, run, createdAt: `2026-12-0${day}T00:00:00.000Z` } });
  const run = { runId: 'run', relation: 'parent' as const };
  const rows = [row('1', 4), row('2', 1, run), row('3', 5), row('4', 2, run)];
  const all = { query: '', factoryOnly: false, hasRunOnly: false, unassignedOnly: false };
  expect(filterIssueRows(rows, { ...all, sort: 'active_run' }).map(({ item }) => item.key)).toEqual(['4', '2', '3', '1']);
});

it('orders two mirrored attempts the same way whichever is listed first', () => {
  const attempt = (runId: string) => ({
    runId, connectionId: 'c1', repoId: 'r1', repoName: 'contoso/api', workItemKey: '10', state: 'working',
    ownership: { syncMode: 'mirrored', deviceId: runId, deviceName: runId, epoch: 1 },
  }) as unknown as ControlRoomRunDto;
  const [a, b] = [attempt('run-a'), attempt('run-b')];
  for (const runs of [[a, b], [b, a]]) {
    expect(computeDuplicateRunCollisions(runs, [connA]).map(({ first, second }) => [first.runId, second.runId])).toEqual([['run-a', 'run-b']]);
  }
});

it('drops a reconciled edit only when its issue left the queue, and ignores an edit replaced meanwhile', () => {
  const edited: EditedIssue = { connection: connA, item: baseIssue, baselineRevision: 'rev-1' };
  const newer: EditedIssue = { ...edited, baselineRevision: 'rev-2' };
  expect(applyReconciledEdits([{ edited }], [edited], []).editedRows).toEqual([edited]);
  expect(applyReconciledEdits([{ edited, remove: true }], [edited], []).editedRows).toEqual([]);
  expect(applyReconciledEdits([{ edited, remove: true }], [newer], []).editedRows).toEqual([newer]);
});

it('counts a completed Sync as failed only when the issue list could not be read again', () => {
  const result = {
    message: '', successful: true,
    outcomes: [{ connectionId: 'c1', started: true, state: 'completed' as const, problemCode: null }],
  };
  expect(collectFailedRecoveryTargets([connA], result, null, '').failedTargets).toEqual([]);
  expect(collectFailedRecoveryTargets([connA], result, null, 'Issues could not be loaded.')).toMatchObject({
    failedTargets: [connA], entries: [{ connection: connA, loadFailed: true }],
  });
});

it('ranks at most three open title matches in the checked target with stable ties', () => {
  const row = (key: string, title: string, connection = connA) => ({ item: { ...baseIssue, key, title }, connection });
  const rows = [
    row('1', 'Retry failed deliveries for imports'),
    row('2', 'RETRY  failed imports'), row('3', 'Retry: failed imports!'), row('4', 'Retry imports'),
    row('5', 'Failed imports'), row('6', 'Retry failed imports', connB),
    { connection: connA, item: { ...baseIssue, title: 'Retry failed imports', state: 'closed' as const } },
    row('7', 'Retry failed imports', { ...connA, access: 'unchecked' }),
  ];
  expect(similarOpenIssues(' Retry failed imports ', 'c1', rows).map(({ item }) => item.key)).toEqual(['2', '3', '4']);
  expect(similarOpenIssues('retry RETRY', 'c1', rows)).toEqual([]);
  expect(similarOpenIssues(' ', 'c1', rows)).toEqual([]);
  expect(similarOpenIssues('retry imports', 'c2', rows).map(({ item }) => item.key)).toEqual(['6']);
});

describe('issues web slice pure view-model helpers', () => {
  it('validates whole/field AI drafts, upload error messages, and markdown receipt extraction', () => {
    expect(issueRowId('c1', '10')).toBe('c1::10');
    expect(composerSlotKey(null)).toBeNull();
    expect(composerSlotKey(connA)).toBe('["issue","r1","c1"]');

    const receiptUrl = `https://github.com/contoso/api/raw/${'a'.repeat(40)}/attachments/a.png`;
    expect(imageMarkdown('title](![other]\ncaption', receiptUrl)).toBe(`![title\\](!\\[other\\] caption](${receiptUrl})`);
    const receipt = {
      id: 'att-1',
      url: receiptUrl,
      previewUrl: '/api/connections/c1/attachments/att-1/preview',
      mimeType: 'image/png' as const,
      sizeBytes: 12,
      displayName: 'a.png',
    };
    expect(
      extractReferencedReceipts(`Text ![alt ![nested](${receiptUrl})](${receiptUrl})`, [receipt]),
    ).toEqual([receipt]);

    for (const [code, fragment] of [
      ['ATTACHMENT_TOO_LARGE', 'MiB'],
      ['ATTACHMENT_COUNT_EXCEEDED', 'screenshots'],
      ['ATTACHMENT_INVALID_IMAGE', 'PNG, JPEG'],
      ['ARTIFACT_BRANCH_DRIFTED', 'drifted'],
      ['ARTIFACT_BRANCH_NEEDS_RECOVERY', 'needs recovery'],
      ['CAPABILITY_UNAVAILABLE', 'artifact branch is ready'],
      ['OTHER', 'Screenshot upload failed'],
    ] as const) {
      expect(attachmentUploadErrorMessage({ code })).toContain(fragment);
    }
    expect(attachmentUploadErrorMessage(null)).toContain('Screenshot upload failed');

    const cmd = {
      id: 'u1',
      connectionId: 'c1',
      batch: 'b1',
      displayName: 'a.png',
      mimeType: 'image/png',
      contentBase64: 'AAAA',
      busy: false,
    };
    expect(extractExistingEffectId({ existingId: 'ef-1' })).toBe('ef-1');
    expect(extractExistingEffectId(null)).toBeUndefined();
    expect(buildAttachmentRecoveryEntry(undefined, new Error('net'))).toBeNull();
    expect(buildAttachmentRecoveryEntry(cmd, { status: 400 })).toBeNull();
    expect(buildAttachmentRecoveryEntry(cmd, { status: 502 })).toEqual(cmd);
    expect(buildAttachmentRecoveryEntry(cmd, new TypeError('offline'))).toEqual(cmd);
    expect(buildAttachmentRecoveryEntry(cmd, { status: 409, existingId: 'ef-2' })).toEqual({
      ...cmd,
      effectId: 'ef-2',
    });

    expect(
      prevalidateAttachmentSelection({
        connectionId: 'c2',
        attachmentConnectionId: 'c1',
        uploadsPending: 0,
        referencedReceiptsCount: 1,
        recoveriesCount: 0,
        receiptsCount: 1,
        candidates: [{ size: 10, type: 'image/png' }],
      }),
    ).toMatchObject({ ok: false });
    expect(
      prevalidateAttachmentSelection({
        connectionId: 'c2',
        attachmentConnectionId: 'c1',
        uploadsPending: 0,
        referencedReceiptsCount: 0,
        recoveriesCount: 0,
        receiptsCount: 1,
        candidates: [{ size: 10, type: 'image/png' }],
      }),
    ).toEqual({ ok: true, resetBatch: true });
    expect(
      prevalidateAttachmentSelection({
        connectionId: 'c1',
        attachmentConnectionId: 'c1',
        uploadsPending: 0,
        referencedReceiptsCount: 0,
        recoveriesCount: 0,
        receiptsCount: 0,
        candidates: [{ size: 0, type: 'image/png' }],
      }),
    ).toMatchObject({ ok: false });
    expect(
      prevalidateAttachmentSelection({
        connectionId: 'c1',
        attachmentConnectionId: 'c1',
        uploadsPending: 0,
        referencedReceiptsCount: 0,
        recoveriesCount: 0,
        receiptsCount: 0,
        candidates: [{ size: 10, type: 'text/plain' }],
      }),
    ).toMatchObject({ ok: false });

    expect(isValidWholeDraftResponse(undefined, ['bug'], ['bug'])).toBe(false);
    expect(
      isValidWholeDraftResponse({ title: 'Ok', body: 'Body', labels: ['bug'] }, ['bug'], ['bug']),
    ).toBe(true);
    expect(
      isValidWholeDraftResponse(
        { title: 'Ok', body: 'Body', labels: ['unknown'] },
        ['bug'],
        ['bug'],
      ),
    ).toBe(false);
    expect(
      isValidWholeDraftResponse({ title: 'Ok', body: 'Body', labels: ['any'] }, null, []),
    ).toBe(true);

    expect(validateComposerFieldDraftResult('title', { field: 'title', value: 'Clean' })).toBe(
      'Clean',
    );
    expect(validateComposerFieldDraftResult('labels', { field: 'labels', value: ['bug'] })).toEqual(
      ['bug'],
    );
    expect(() =>
      validateComposerFieldDraftResult('title', { field: 'description', value: 'Mismatch' }),
    ).toThrow();
    expect(() =>
      validateComposerFieldDraftResult('labels', { field: 'labels', value: [''] }),
    ).toThrow();
    expect(() =>
      validateComposerFieldDraftResult('description', { field: 'description', value: '   ' }),
    ).toThrow();
  });

  it('merges, reconciles, filters, overlays edits, and detects duplicate run collisions', () => {
    const edited: EditedIssue = {
      connection: connA,
      item: { ...baseIssue, title: 'Edited', revision: 'rev-2' },
      baselineRevision: 'rev-1',
    };
    const created: CreatedIssue = {
      connection: connA,
      item: { ...baseIssue, key: '11', title: 'Created', createdAt: '2026-12-16T01:00:00.000Z' },
      description: { format: 'markdown', content: 'Created body' },
    };

    expect(
      mergeCreatedAndEditedRows(
        [{ connection: connA, item: baseIssue }],
        'closed',
        [connA],
        [edited],
        [created],
      ),
    ).toHaveLength(1);

    const merged = mergeCreatedAndEditedRows(
      [{ connection: connA, item: baseIssue }],
      'open',
      [connA],
      [edited],
      [created],
    );
    expect(merged.map((r) => r.item.title)).toEqual(['Created', 'Edited']);
    expect(buildCreatedIssueDetail({ connection: connA, item: created.item }, [created])).not.toBeNull();
    expect(buildCreatedIssueDetail({ connection: connA, item: baseIssue }, [created])).toBeNull();

    expect(
      filterIssueRows(merged, {
        query: 'created',
        factoryOnly: true,
        hasRunOnly: false,
        unassignedOnly: true,
      }),
    ).toHaveLength(1);

    const reconciled = applyReconciledEdits(
      [{ edited, issue: { ...edited.item, title: 'Live' }, remove: false }],
      [edited],
      [{ ...created, item: { ...created.item, key: '10' } }],
    );
    expect(reconciled.editedRows[0]?.item.title).toBe('Live');
    expect(reconciled.createdRows).toEqual([]);

    const saved = applySavedIssueOverlay({
      entry: { connection: connA, item: baseIssue },
      issue: { ...baseIssue, title: 'Saved' },
      baselineRevision: 'rev-1',
      baseRows: [
        { connection: connA, item: baseIssue },
        { connection: connB, item: baseIssue },
      ],
      editedRows: [edited, { ...edited, connection: connB }],
      createdRows: [
        { ...created, item: { ...created.item, key: '10' } },
        created,
      ],
    });
    expect(saved.rowsOverride[0]?.item.title).toBe('Saved');
    expect(saved.editedRows).toHaveLength(2);
    expect(saved.createdRows[0]?.item.title).toBe('Saved');

    const localRun = {
      runId: 'run-local',
      connectionId: 'c1',
      repoId: 'r1',
      workItemKey: '10',
      state: 'working',
      ownership: { syncMode: 'owned', deviceId: 'd1', deviceName: 'Laptop', epoch: 1 },
    } as unknown as ControlRoomRunDto;
    const remoteRun = {
      ...localRun,
      runId: 'run-remote',
      ownership: { syncMode: 'mirrored', deviceId: 'd2', deviceName: 'Desktop', epoch: 2 },
    } as unknown as ControlRoomRunDto;
    expect(computeDuplicateRunCollisions([localRun, remoteRun], [connA])).toHaveLength(1);
  });

  it('evaluates automatic Sync state transitions, failure merging, progress labels, and poll predicates', () => {
    expect(createAutomaticSyncState().recoveryEpisode).toBe('');
    logIssuesSnapshotFailures([]);

    const emptyData: IssuesData = {
      episode: 'all:open',
      connections: [connA, connB],
      rows: [],
      unsynced: [],
      syncing: [],
      failed: [],
      failures: [],
      truncated: [],
    };

    // Episode rollover preserves activeSyncConnections in automaticSyncAttempted, and syncing populates backgroundSyncObserved
    const rollover = evaluateAutomaticSyncEpisode({
      episode: 'all:open',
      scope: null,
      data: { ...emptyData, syncing: [connA], failed: [connB] },
      loadError: '',
      activeSyncConnections: ['c1'],
      activeAutomaticSync: [],
      state: createAutomaticSyncState({
        recoveryEpisode: 'old:open',
        automaticSyncAttempted: ['c1', 'stale'],
      }),
    });
    expect(rollover.next.backgroundSyncObserved).toContain('c1');
    expect(rollover.recover?.targets).toEqual([connB]);

    // Failed background sync transitions to automaticSyncError
    const bgFailed = evaluateAutomaticSyncEpisode({
      episode: 'all:open',
      scope: null,
      data: { ...emptyData, failed: [connA] },
      loadError: '',
      activeSyncConnections: [],
      activeAutomaticSync: [],
      state: createAutomaticSyncState({
        recoveryEpisode: 'all:open',
        backgroundSyncObserved: ['c1'],
        automaticSyncFailures: [{ connection: connB, message: 'Old', loadFailed: true }],
      }),
    });
    expect(bgFailed.next.automaticSyncError).toBe('Automatic Sync did not complete successfully.');
    expect(bgFailed.next.automaticSyncFailures).toHaveLength(1);

    // Operation-only failure survives when recoveryFailed becomes empty after loadError clears
    const opFailState = createAutomaticSyncState({
      recoveryEpisode: 'all:open',
      automaticSyncError: 'Old error',
      automaticSyncErrorFollowedFailure: true,
      automaticSyncFailures: [
        { connection: connA, message: 'Op failed', loadFailed: false },
        { connection: connB, message: 'Load failed', loadFailed: true },
      ],
    });
    const evaluatedOp = evaluateAutomaticSyncEpisode({
      episode: 'all:open',
      scope: null,
      data: emptyData,
      loadError: '',
      activeSyncConnections: [],
      activeAutomaticSync: [],
      state: opFailState,
    });
    expect(evaluatedOp.next.automaticSyncFailures).toHaveLength(1);
    expect(evaluatedOp.next.automaticSyncError).toBe('Op failed');

    // Load-only failure clears completely when recoveryFailed becomes empty
    const loadOnlyCleared = evaluateAutomaticSyncEpisode({
      episode: 'all:open',
      scope: null,
      data: emptyData,
      loadError: '',
      activeSyncConnections: [],
      activeAutomaticSync: [],
      state: createAutomaticSyncState({
        recoveryEpisode: 'all:open',
        automaticSyncError: 'Load failed',
        automaticSyncErrorFollowedFailure: true,
        automaticSyncFailures: [{ connection: connA, message: 'Load failed', loadFailed: true }],
      }),
    });
    expect(loadOnlyCleared.next.automaticSyncError).toBe('');
    expect(loadOnlyCleared.next.automaticSyncFailures).toEqual([]);

    // Aggregate loadError synthesizes SNAPSHOT_READ_FAILED when data.failures is empty
    const evaluatedErr = evaluateAutomaticSyncEpisode({
      episode: 'all:open',
      scope: null,
      data: emptyData,
      loadError: 'Failed',
      activeSyncConnections: [],
      activeAutomaticSync: [],
      state: createAutomaticSyncState({ recoveryEpisode: 'all:open' }),
    });
    expect(evaluatedErr.recover?.failures).toHaveLength(2);

    expect(
      automaticSyncFailureMessage(connA, {
        message: '',
        successful: false,
        outcomes: [{ connectionId: 'c1', started: false, state: 'failed', problemCode: null }],
      }),
    ).toBe('Automatic Sync could not be started.');
    expect(
      automaticSyncFailureMessage(connA, {
        message: '',
        successful: false,
        outcomes: [{ connectionId: 'c1', started: true, state: 'failed', problemCode: 'PROVIDER_ERROR' }],
      }),
    ).toBe('Automatic Sync did not complete successfully.');

    const mergedFailures = mergeAutomaticSyncFailures(
      [{ connection: connB, message: 'Keep B', loadFailed: false }],
      [connA],
      [{ connection: connA, message: 'New A', loadFailed: true }],
      [connA, connB],
    );
    expect(mergedFailures.failures).toHaveLength(2);
    expect(mergedFailures.followedFailure).toBe(true);

    const collected = collectFailedRecoveryTargets(
      [connA, connB],
      {
        message: '',
        successful: false,
        outcomes: [
          { connectionId: 'c1', started: false, state: 'failed', problemCode: null },
          { connectionId: 'c2', started: true, state: 'completed', problemCode: null },
        ],
      },
      emptyData,
      '',
    );
    expect(collected.failedTargets).toEqual([connA]);

    expect(
      formatAutomaticSyncProgressLabel({
        automaticScopeSyncing: true,
        scopeSyncing: true,
        failedRepos: [connA],
        syncingRepos: [],
        automaticSyncAttempted: [],
        automaticSyncTargets: [connA],
        automaticScopeTargets: [connA],
      }),
    ).toBe('Syncing contoso/api to reload issues…');
    expect(
      formatAutomaticSyncProgressLabel({
        automaticScopeSyncing: false,
        scopeSyncing: false,
        failedRepos: [],
        syncingRepos: [],
        automaticSyncAttempted: [],
        automaticSyncTargets: [],
        automaticScopeTargets: [],
      }),
    ).toBeNull();

    expect(
      shouldPollIssuesPage(
        emptyData,
        null,
        [{ connection: connA, item: baseIssue, baselineRevision: 'r1' }],
        [],
      ),
    ).toBe(true);
    expect(shouldPollIssuesPage(emptyData, null, [], ['c1'])).toBe(false);
  });

  it('reconciles open edited issues across out-of-scope, null-revision, closed, and error cases', async () => {
    const editedA: EditedIssue = {
      connection: connA,
      item: { ...baseIssue, key: '1', revision: 'rev-2' },
      baselineRevision: 'rev-1',
    };
    const editedB: EditedIssue = {
      connection: connB,
      item: { ...baseIssue, key: '2', revision: 'rev-2' },
      baselineRevision: 'rev-1',
    };
    const editedNullRev: EditedIssue = {
      connection: connA,
      item: { ...baseIssue, key: '3', revision: 'rev-2' },
      baselineRevision: 'rev-1',
    };
    const editedErr: EditedIssue = {
      connection: connA,
      item: { ...baseIssue, key: '4', revision: 'rev-2' },
      baselineRevision: 'rev-1',
    };

    const editedConverged: EditedIssue = {
      connection: connA,
      item: { ...baseIssue, key: '5', revision: 'rev-same' },
      baselineRevision: 'rev-1',
    };
    const editedOpenUpdated: EditedIssue = {
      connection: connA,
      item: { ...baseIssue, key: '6', revision: 'rev-2' },
      baselineRevision: 'rev-1',
    };

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/issues/1')) {
        return Response.json({
          issue: { ...baseIssue, key: '1', state: 'closed', revision: 'rev-3' },
          description: { format: 'markdown', content: '' },
          edit: { available: false, reasonCode: 'ISSUE_CLOSED' },
          fields: [],
          related: [],
          comments: { items: [], nextCursor: null },
        });
      }
      if (url.includes('/issues/3')) {
        return Response.json({
          issue: { ...baseIssue, key: '3', revision: null },
          description: { format: 'markdown', content: '' },
          edit: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
          fields: [],
          related: [],
          comments: { items: [], nextCursor: null },
        });
      }
      if (url.includes('/issues/6')) {
        return Response.json({
          issue: { ...baseIssue, key: '6', state: 'open', revision: 'rev-4' },
          description: { format: 'markdown', content: '' },
          edit: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
          fields: [],
          related: [],
          comments: { items: [], nextCursor: null },
        });
      }
      return new Response(null, { status: 500 });
    });

    try {
      const results = await reconcileOpenEditedIssues(
        [editedA, editedB, editedNullRev, editedErr, editedConverged, editedOpenUpdated],
        [connA],
        {
          entries: [
            { connection: connA, item: { ...baseIssue, key: '5', revision: 'rev-same' } },
          ],
          unsynced: [],
          syncing: [],
          failed: [],
          truncated: [],
        },
        new AbortController().signal,
      );
      expect(results[0]?.remove).toBe(true);
      expect(results[1]).toEqual({ edited: editedB });
      expect(results[2]).toEqual({ edited: editedNullRev });
      expect(results[3]).toEqual({ edited: editedErr });
      expect(results[4]).toEqual({ edited: editedConverged, remove: true });
      expect(results[5]).toMatchObject({ remove: false, issue: { key: '6', revision: 'rev-4' } });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
