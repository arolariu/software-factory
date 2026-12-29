import { marked } from 'marked';
import type {
  DraftedIssueDto,
  DraftedIssueFieldDto,
  IssueDetailDto,
  IssueRowDto,
} from '../../../shared/slices/issues/schemas.js';
import { ATTACHMENT_MAX_COUNT } from '../../../shared/core/constants.js';
import { findImageDescriptions, walkTokens } from '../../../shared/core/markdown.js';
import {
  ATTACHMENT_MAX_BYTES,
  attachmentMimeTypes,
  type AttachmentUploadResponse,
} from '../../../shared/slices/artifacts/attachments.js';
import {
  ISSUE_CREATE_LABELS_MAX_ITEMS,
  ISSUE_LABEL_MAX_LENGTH,
} from '../../../shared/slices/issues/constants.js';
import type { ControlRoomRunDto } from '../../../shared/slices/runs/schemas.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { isRunTerminal } from '../runs/control-room-client.js';
import { collisionModes } from '../runs/stop-review.js';
import {
  splitScopeConnections,
  type SnapshotFailure,
  type SyncConnectionsResult,
  type TruncatedSnapshot,
} from '../../shell/queue/scope-sync.js';
import { fetchIssueDetail, fetchScopedIssuesSnapshot } from './api.js';
import {
  COMPOSER_DRAFT_BODY_MAX_LENGTH,
  COMPOSER_TITLE_MAX_LENGTH,
  COMPOSER_WHOLE_DRAFT_MAX_LABELS,
} from './constants.js';
import type {
  AttachmentRecovery,
  AutomaticSyncFailureEntry,
  ComposerDraftField,
  ComposerSnapshot,
  CreatedIssue,
  DuplicateRunCollision,
  EditedIssue,
  IssuesData,
  IssueStateFilter,
  IssueSortKey,
  ScopedIssue,
} from './types.js';

/** Builds the composite row identifier `${connectionId}::${key}`. */
export function issueRowId(connectionId: string, key: string): string {
  return `${connectionId}::${key}`;
}

/** Builds the canonical shell draft-store slot key for a repository connection. */
export function composerSlotKey(
  connection: Pick<ConnectionItemDto, 'id' | 'repoId' | 'generation'> | null,
): string | null {
  if (!connection) return null;
  const { repoId, id, generation } = connection;
  return JSON.stringify(generation === undefined ? ['issue', repoId, id] : ['issue', repoId, id, generation]);
}

/** Restore the editable fields and their attachment batch without replacing transient UI state. */
export function composerDraftFields(snapshot?: ComposerSnapshot, connectionId = '') {
  return {
    prompt: snapshot?.prompt ?? '',
    title: snapshot?.title ?? '',
    body: snapshot?.body ?? '',
    labels: snapshot?.labels ?? [],
    receipts: snapshot?.receipts ?? [],
    uploads: snapshot?.uploads ?? [],
    batch: snapshot?.batch ?? crypto.randomUUID(),
    connectionId: snapshot?.receipts.length ? connectionId : '',
    createError: '',
  };
}

export function imageMarkdown(alt: string, url: string): string {
  const label = alt.trim().replace(/[\r\n]+/g, ' ').replace(/[\\[\]]/g, '\\$&');
  return `![${label || 'screenshot'}](${url})`;
}

/** Extracts uploaded attachment receipts whose exact `![...](url)` Markdown image syntax appears in `markdownBody`. */
export function extractReferencedReceipts(
  markdownBody: string,
  receipts: readonly AttachmentUploadResponse[],
): AttachmentUploadResponse[] {
  const destinations = new Set<string>();
  const tokens = marked.lexer(markdownBody);
  const descriptions = findImageDescriptions(tokens);
  walkTokens(tokens, (token) => {
    if (
      token.type === 'image' &&
      !descriptions.has(token) &&
      token.raw.startsWith('![') &&
      token.raw.endsWith(`](${token.href})`)
    ) {
      destinations.add(token.href);
    }
  });
  return receipts.filter((receipt) => destinations.has(receipt.url));
}

/** Extracts a string `code` property from a `PortalReadError`, `AttachmentValidationError`, or plain object. */
export function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
}

/** Maps an attachment preflight or HTTP upload error to a user-facing banner message. */
export function attachmentUploadErrorMessage(error: unknown): string {
  const code = errorCode(error);
  if (code === 'ATTACHMENT_TOO_LARGE') {
    return `Screenshots must be at most ${ATTACHMENT_MAX_BYTES / (1024 * 1024)} MiB.`;
  }
  if (code === 'ATTACHMENT_COUNT_EXCEEDED') {
    return `A work item can have at most ${ATTACHMENT_MAX_COUNT} screenshots.`;
  }
  if (
    [
      'ATTACHMENT_UNSUPPORTED_TYPE',
      'ATTACHMENT_TYPE_MISMATCH',
      'ATTACHMENT_INVALID_IMAGE',
    ].includes(code)
  ) {
    return 'Choose a valid PNG, JPEG, GIF, or WebP screenshot.';
  }
  if (code === 'ARTIFACT_BRANCH_DRIFTED') {
    return 'The repository artifact branch has drifted. Open Settings → Repository connections to review, acknowledge drift, or recheck it. Your description has been preserved.';
  }
  if (code === 'ARTIFACT_BRANCH_NEEDS_RECOVERY') {
    return 'The repository artifact branch needs recovery before uploading screenshots. Open Settings → Repository connections to recheck it. Your description has been preserved.';
  }
  if (code === 'CAPABILITY_UNAVAILABLE') {
    return 'Screenshot uploads are unavailable until the repository artifact branch is ready. Open Settings → Repository connections to initialize or check it. Your description has been preserved.';
  }
  return 'Screenshot upload failed. Your description has been preserved.';
}

/** Validates repository ownership, count, size, and MIME type before starting screenshot uploads. */
export function prevalidateAttachmentSelection(input: {
  connectionId: string;
  attachmentConnectionId: string;
  uploadsPending: number;
  referencedReceiptsCount: number;
  recoveriesCount: number;
  receiptsCount: number;
  candidates: readonly { size: number; type: string }[];
}):
  | { ok: false; error: string }
  | { ok: true; resetBatch: boolean } {
  const {
    connectionId,
    attachmentConnectionId,
    uploadsPending,
    referencedReceiptsCount,
    recoveriesCount,
    receiptsCount,
    candidates,
  } = input;
  let resetBatch = false;
  if (attachmentConnectionId && attachmentConnectionId !== connectionId) {
    if (uploadsPending || referencedReceiptsCount || recoveriesCount) {
      return {
        ok: false,
        error: 'Return to the original repository or remove its screenshots before attaching more.',
      };
    }
    resetBatch = true;
  }
  const activeReceipts = resetBatch ? 0 : receiptsCount;
  if (activeReceipts + uploadsPending + recoveriesCount + candidates.length > ATTACHMENT_MAX_COUNT) {
    return { ok: false, error: attachmentUploadErrorMessage({ code: 'ATTACHMENT_COUNT_EXCEEDED' }) };
  }
  if (candidates.some((file) => !file.size || file.size > ATTACHMENT_MAX_BYTES)) {
    return { ok: false, error: attachmentUploadErrorMessage({ code: 'ATTACHMENT_TOO_LARGE' }) };
  }
  if (
    candidates.some(
      (file) => !attachmentMimeTypes.includes(file.type as (typeof attachmentMimeTypes)[number]),
    )
  ) {
    return {
      ok: false,
      error: attachmentUploadErrorMessage({ code: 'ATTACHMENT_UNSUPPORTED_TYPE' }),
    };
  }
  return { ok: true, resetBatch };
}

/** Extracts `existingId` from an unsettled attachment error payload when present. */
export function extractExistingEffectId(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'existingId' in error &&
    typeof error.existingId === 'string'
    ? error.existingId
    : undefined;
}

/** Builds a retryable {@link AttachmentRecovery} entry when an upload outcome is uncertain or 5xx/network. */
export function buildAttachmentRecoveryEntry(
  command: AttachmentRecovery | undefined,
  error: unknown,
): AttachmentRecovery | null {
  if (!command) return null;
  const effectId = extractExistingEffectId(error);
  const status =
    typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  const uncertain = effectId !== undefined || status === undefined || (typeof status === 'number' && status >= 500);
  if (!uncertain) return null;
  return effectId ? { ...command, effectId } : { ...command };
}

/** Validates a whole-draft AI response against title/body/label bounds and known label choices. */
export function isValidWholeDraftResponse(
  drafted: DraftedIssueDto | undefined,
  labelOptions: readonly string[] | null,
  knownLabels: readonly string[],
): drafted is DraftedIssueDto {
  if (!drafted) return false;
  if (
    typeof drafted.title !== 'string' ||
    drafted.title.length < 1 ||
    drafted.title.length > COMPOSER_TITLE_MAX_LENGTH ||
    typeof drafted.body !== 'string' ||
    drafted.body.length < 1 ||
    drafted.body.length > COMPOSER_DRAFT_BODY_MAX_LENGTH ||
    !Array.isArray(drafted.labels) ||
    drafted.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS ||
    drafted.labels.some(
      (label) =>
        typeof label !== 'string' ||
        label.length < 1 ||
        label.length > ISSUE_LABEL_MAX_LENGTH ||
        (labelOptions !== null && !knownLabels.includes(label)),
    )
  ) {
    return false;
  }
  return true;
}

/** Validates a single-field composer AI response and returns its typed field value or throws. */
export function validateComposerFieldDraftResult(
  field: ComposerDraftField,
  result: DraftedIssueFieldDto,
): string | string[] {
  if (result.field !== field) throw new Error('Invalid field response');
  if (field === 'labels') {
    if (
      !Array.isArray(result.value) ||
      result.value.length > ISSUE_CREATE_LABELS_MAX_ITEMS ||
      result.value.some(
        (value) =>
          typeof value !== 'string' || value.length < 1 || value.length > ISSUE_LABEL_MAX_LENGTH,
      )
    ) {
      throw new Error('Invalid field response');
    }
    return result.value;
  }
  const maxLength =
    field === 'title' ? COMPOSER_TITLE_MAX_LENGTH : COMPOSER_DRAFT_BODY_MAX_LENGTH;
  if (
    typeof result.value !== 'string' ||
    !result.value.trim() ||
    result.value.length > maxLength
  ) {
    throw new Error('Invalid field response');
  }
  return result.value;
}

export function similarOpenIssues(title: string, connectionId: string, rows: readonly ScopedIssue[]): ScopedIssue[] {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
  const words = (value: string) => new Set(value.match(/[\p{L}\p{N}]+/gu));
  const query = normalize(title);
  const tokens = words(query);
  if (!tokens.size) return [];
  return rows.flatMap((row) => {
    const { connection, item } = row;
    if (connection.id !== connectionId || connection.access !== 'checked' || connection.state !== 'connected' || item.state !== 'open') return [];
    const candidate = normalize(item.title);
    if (candidate === query) return [{ row, score: 2 }];
    const other = words(candidate);
    const shared = [...other].filter((token) => tokens.has(token)).length;
    return shared < 2 ? [] : [{ row, score: shared / (tokens.size + other.size - shared) }];
  }).sort((a, b) => b.score - a.score).slice(0, 3).map(({ row }) => row);
}

/** Filters and reverse-chronologically sorts work-item rows by text query and facet toggles. */
export function filterIssueRows(
  rows: readonly ScopedIssue[],
  filters: {
    sort?: IssueSortKey;
    query: string;
    factoryOnly: boolean;
    hasRunOnly: boolean;
    unassignedOnly: boolean;
  },
): ScopedIssue[] {
  const q = filters.query.trim().toLowerCase();
  return rows
    .filter(({ connection, item: issue }) => {
      if (filters.factoryOnly && !issue.createdInFactory) return false;
      if (filters.hasRunOnly && !issue.run) return false;
      if (filters.unassignedOnly && issue.assignees.length > 0) return false;
      if (
        q &&
        !`#${issue.key} ${issue.title} ${connection.name} ${issue.author?.displayName ?? ''}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    })
    .toSorted(({ item: a }, { item: b }) => {
      if (filters.sort === 'title') return a.title.localeCompare(b.title);
      if (filters.sort === 'active_run' && !!a.run !== !!b.run) return a.run ? -1 : 1;
      return filters.sort === 'oldest' ? a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt);
    });
}

/** Overlays locally created and edited open work items onto synced snapshot rows within checked scope. */
export function mergeCreatedAndEditedRows(
  base: readonly ScopedIssue[],
  stateFilter: IssueStateFilter,
  checkedConnections: readonly ConnectionItemDto[],
  editedRows: readonly EditedIssue[],
  createdRows: readonly CreatedIssue[],
): ScopedIssue[] {
  if (stateFilter !== 'open') return [...base];
  const checked = new Set(checkedConnections.map((connection) => connection.id));
  const overlays = editedRows.filter((row) => checked.has(row.connection.id));
  const updated = base.flatMap((row) => {
    const edited = overlays.find(
      (entry) =>
        issueRowId(entry.connection.id, entry.item.key) ===
        issueRowId(row.connection.id, row.item.key),
    );
    return edited?.item.state === 'closed' ? [] : [edited ?? row];
  });
  const seen = new Set(updated.map((row) => issueRowId(row.connection.id, row.item.key)));
  for (const row of overlays) {
    if (row.item.state === 'closed') seen.add(issueRowId(row.connection.id, row.item.key));
  }
  const additional = [...overlays, ...createdRows].filter((row) => {
    const id = issueRowId(row.connection.id, row.item.key);
    if (!checked.has(row.connection.id) || seen.has(id) || row.item.state !== 'open') return false;
    seen.add(id);
    return true;
  });
  return [...additional, ...updated];
}

/** Synthesizes immediate `IssueDetailDto` detail for a newly created issue prior to snapshot Sync. */
export function buildCreatedIssueDetail(
  entry: ScopedIssue,
  createdRows: readonly CreatedIssue[],
): IssueDetailDto | null {
  const created = createdRows.find(
    (row) =>
      issueRowId(row.connection.id, row.item.key) ===
      issueRowId(entry.connection.id, entry.item.key),
  );
  return created
    ? {
        issue: created.item,
        description: created.description,
        edit: { available: false, reasonCode: 'NOT_SYNCED' },
        fields: [],
        related: [],
        comments: { items: [], nextCursor: null },
      }
    : null;
}

/** Offer a stop only for an unambiguous pair in the same checked repository. */
export function computeDuplicateRunCollisions(
  overviewRuns: readonly ControlRoomRunDto[],
  checkedConnections: readonly ConnectionItemDto[],
): DuplicateRunCollision[] {
  const checked = new Map(checkedConnections.map((connection) => [connection.id, connection.repoId]));
  const grouped = new Map<string, ControlRoomRunDto[]>();
  for (const run of overviewRuns) {
    if (checked.get(run.connectionId) !== run.repoId || isRunTerminal(run.state) || run.state === 'stopping') {
      continue;
    }
    const key = JSON.stringify([run.repoId, run.workItemKey]);
    const entry = grouped.get(key) ?? [];
    entry.push(run);
    grouped.set(key, entry);
  }
  const items: DuplicateRunCollision[] = [];
  for (const [key, runs] of grouped) {
    const [a, b] = runs;
    if (runs.length !== 2 || !a?.ownership || !b?.ownership || !collisionModes(a.ownership.syncMode, b.ownership.syncMode) ||
        !a.runId || !b.runId || a.runId === b.runId ||
        a.connectionId !== b.connectionId || a.repoName !== b.repoName) continue;
    const reverse = b.ownership.syncMode === 'owned' || (a.ownership.syncMode === 'mirrored' && b.runId < a.runId);
    items.push({ key, first: reverse ? b : a, second: reverse ? a : b });
  }
  return items;
}

export async function readIssueQueue(
  scope: string | null, view: IssueStateFilter, edits: readonly EditedIssue[], signal: AbortSignal,
  depth?: ReadonlyMap<string, number>,
) {
  const { data, freshness, targets } = await fetchScopedIssuesSnapshot(scope, view, signal, depth);
  signal.throwIfAborted();
  const reconciled = view === 'open' && targets.length
    ? await reconcileOpenEditedIssues(edits, targets, { ...data, entries: data.rows }, signal)
    : [];
  return { data, freshness, reconciled };
}

/** Reconciles optimistic `editedRows` overlays against fresh snapshot rows and live issue reads. */
export function reconcileOpenEditedIssues(
  editedRows: readonly EditedIssue[],
  targets: readonly ConnectionItemDto[],
  loaded: {
    entries: readonly ScopedIssue[];
    unsynced: readonly ConnectionItemDto[];
    syncing: readonly ConnectionItemDto[];
    failed: readonly ConnectionItemDto[];
    truncated: readonly TruncatedSnapshot[];
  },
  signal: AbortSignal,
): Promise<Array<{ edited: EditedIssue; issue?: IssueRowDto; remove?: boolean }>> {
  return Promise.all(
    editedRows.map(async (edited) => {
      if (
        !targets.some((connection) => connection.id === edited.connection.id) ||
        loaded.unsynced.some((connection) => connection.id === edited.connection.id) ||
        loaded.syncing.some((connection) => connection.id === edited.connection.id) ||
        loaded.failed.some((connection) => connection.id === edited.connection.id)
      ) {
        return { edited };
      }
      const row = loaded.entries.find(
        (entry) =>
          issueRowId(entry.connection.id, entry.item.key) ===
          issueRowId(edited.connection.id, edited.item.key),
      );
      if (row?.item.revision != null && row.item.revision === edited.item.revision) {
        return { edited, remove: true };
      }
      try {
        const live = await fetchIssueDetail(
          edited.connection.id,
          edited.item.key,
          signal,
          '?limit=1',
        );
        if (live.issue.revision == null || live.issue.revision === edited.baselineRevision) {
          return { edited };
        }
        const complete = !loaded.truncated.some(
          (entry) => entry.connection.id === edited.connection.id,
        );
        const remove =
          live.issue.state === 'closed'
            ? !row && complete
            : row?.item.revision === live.issue.revision;
        return { edited, issue: live.issue, remove };
      } catch {
        return { edited };
      }
    }),
  );
}

/** Selects the user-facing failure reason for an automatic Sync attempt on `connection`. */
export function automaticSyncFailureMessage(
  connection: ConnectionItemDto,
  outcome: SyncConnectionsResult,
): string {
  const failure = outcome.outcomes.find(
    (item) => item.connectionId === connection.id && (!item.started || item.state !== 'completed'),
  );
  if (failure && !failure.started) return 'Automatic Sync could not be started.';
  return 'Automatic Sync did not complete successfully.';
}

/** Merges updated per-connection automatic Sync failure records restricted to checked scope. */
export function mergeAutomaticSyncFailures(
  current: readonly AutomaticSyncFailureEntry[],
  replacedTargets: readonly ConnectionItemDto[],
  nextFailures: readonly AutomaticSyncFailureEntry[],
  checkedConnections: readonly ConnectionItemDto[],
): { failures: AutomaticSyncFailureEntry[]; error: string; followedFailure: boolean } {
  const replacedIds = new Set(replacedTargets.map((connection) => connection.id));
  const failuresById = new Map(
    current
      .filter((failure) => !replacedIds.has(failure.connection.id))
      .map((failure) => [failure.connection.id, failure]),
  );
  for (const failure of nextFailures) failuresById.set(failure.connection.id, failure);
  const failures = [...failuresById.values()].filter((failure) =>
    checkedConnections.some((connection) => connection.id === failure.connection.id),
  );
  return {
    failures,
    error: failures[0]?.message ?? '',
    followedFailure: failures.some((failure) => failure.loadFailed),
  };
}

/** Mutable automatic-sync state machine snapshot evaluated on each `IssuesPage` load update. */
interface AutomaticSyncEpisodeState {
  recoveryEpisode: string;
  automaticSyncAttempted: string[];
  automaticSyncError: string;
  automaticSyncErrorFollowedFailure: boolean;
  automaticSyncFailures: AutomaticSyncFailureEntry[];
  automaticSyncTargets: ConnectionItemDto[];
  backgroundSyncObserved: string[];
}

/** Creates a fresh {@link AutomaticSyncEpisodeState} with optional field overrides. */
export function createAutomaticSyncState(
  overrides: Partial<AutomaticSyncEpisodeState> = {},
): AutomaticSyncEpisodeState {
  return {
    recoveryEpisode: '',
    automaticSyncAttempted: [],
    automaticSyncError: '',
    automaticSyncErrorFollowedFailure: false,
    automaticSyncFailures: [],
    automaticSyncTargets: [],
    backgroundSyncObserved: [],
    ...overrides,
  };
}

/** Evaluates the next automatic-sync state and optional recovery trigger for the current episode. */
export function evaluateAutomaticSyncEpisode(input: {
  episode: string;
  scope: string | null;
  data: IssuesData | null;
  loadError: string;
  activeSyncConnections: readonly string[];
  activeAutomaticSync: readonly string[];
  state: AutomaticSyncEpisodeState;
}): {
  next: AutomaticSyncEpisodeState;
  recover?: { targets: ConnectionItemDto[]; failures: SnapshotFailure[] };
} {
  const { episode, scope, data, loadError, activeSyncConnections, activeAutomaticSync } = input;
  const next: AutomaticSyncEpisodeState = {
    recoveryEpisode: input.state.recoveryEpisode,
    automaticSyncAttempted: [...input.state.automaticSyncAttempted],
    automaticSyncError: input.state.automaticSyncError,
    automaticSyncErrorFollowedFailure: input.state.automaticSyncErrorFollowedFailure,
    automaticSyncFailures: [...input.state.automaticSyncFailures],
    automaticSyncTargets: [...input.state.automaticSyncTargets],
    backgroundSyncObserved: [...input.state.backgroundSyncObserved],
  };

  if (episode !== next.recoveryEpisode) {
    next.recoveryEpisode = episode;
    next.automaticSyncAttempted = next.automaticSyncAttempted.filter((id) =>
      activeSyncConnections.includes(id),
    );
    next.automaticSyncError = '';
    next.automaticSyncErrorFollowedFailure = false;
    next.automaticSyncFailures = [];
    next.automaticSyncTargets = [];
    next.backgroundSyncObserved = [];
  }
  if (!data || data.episode !== episode) return { next };

  const aggregateFailed = loadError
    ? splitScopeConnections(data.connections, scope).checked
    : [];
  const recoveryFailed = [
    ...data.failed.filter(c => !data.failures.some(f => f.connection.id === c.id &&
      ['ACCESS_UNVERIFIED', 'ACCESS_DENIED'].includes(f.reasonCode))),
    ...aggregateFailed.filter((c) => !data.failed.some((f) => f.id === c.id)),
  ];
  const currentAutomaticSync = activeAutomaticSync.some((id) =>
    recoveryFailed.some((c) => c.id === id),
  );

  if (data.syncing.length > 0) {
    next.automaticSyncAttempted = [
      ...new Set([...next.automaticSyncAttempted, ...data.syncing.map((c) => c.id)]),
    ];
    next.backgroundSyncObserved = [
      ...new Set([...next.backgroundSyncObserved, ...data.syncing.map((c) => c.id)]),
    ];
    next.automaticSyncTargets = [
      ...data.syncing,
      ...recoveryFailed.filter((f) => !data.syncing.some((a) => a.id === f.id)),
    ];
  }

  if (recoveryFailed.length === 0 && !currentAutomaticSync) {
    if (next.automaticSyncError && next.automaticSyncErrorFollowedFailure) {
      const operationFailures = next.automaticSyncFailures.filter((f) => !f.loadFailed);
      if (operationFailures.length > 0) {
        next.automaticSyncFailures = operationFailures;
        next.automaticSyncError = operationFailures[0]!.message;
        next.automaticSyncErrorFollowedFailure = false;
        return { next };
      }
      next.automaticSyncError = '';
      next.automaticSyncTargets = [];
      next.automaticSyncErrorFollowedFailure = false;
      next.automaticSyncFailures = [];
    } else if (next.automaticSyncError || data.syncing.length > 0) {
      return { next };
    }
    next.automaticSyncAttempted = [];
    next.automaticSyncTargets = [];
    next.backgroundSyncObserved = [];
    return { next };
  }

  const failedBackground = recoveryFailed.filter((c) =>
    next.backgroundSyncObserved.includes(c.id),
  );
  if (
    failedBackground.length > 0 &&
    !failedBackground.some((c) => activeSyncConnections.includes(c.id))
  ) {
    next.automaticSyncError = 'Automatic Sync did not complete successfully.';
    next.automaticSyncErrorFollowedFailure = true;
    const failuresById = new Map(
      next.automaticSyncFailures
        .filter((f) => recoveryFailed.some((c) => c.id === f.connection.id))
        .map((f) => [f.connection.id, f]),
    );
    for (const connection of failedBackground) {
      failuresById.set(connection.id, {
        connection,
        message: next.automaticSyncError,
        loadFailed: true,
      });
    }
    next.automaticSyncFailures = [...failuresById.values()];
    return { next };
  }

  const unattemptedFailed = recoveryFailed.filter(
    (c) =>
      c.provider !== 'local_git' && !next.automaticSyncAttempted.includes(c.id) && !activeSyncConnections.includes(c.id),
  );
  if (unattemptedFailed.length === 0) return { next };

  const failures = data.failures.filter((f) =>
    unattemptedFailed.some((c) => c.id === f.connection.id),
  );
  return {
    next,
    recover: {
      targets: unattemptedFailed,
      failures: loadError
        ? [
            ...failures,
            ...unattemptedFailed
              .filter((c) => !failures.some((f) => f.connection.id === c.id))
              .map((connection) => ({ connection, reasonCode: 'SNAPSHOT_READ_FAILED' })),
          ]
        : failures,
    },
  };
}

/** Applies reconciled open-issue results to `createdRows` and `editedRows`. */
export function applyReconciledEdits(
  reconciled: ReadonlyArray<{ edited: EditedIssue; issue?: IssueRowDto; remove?: boolean }>,
  currentEdited: readonly EditedIssue[],
  currentCreated: readonly CreatedIssue[],
): { editedRows: EditedIssue[]; createdRows: CreatedIssue[] } {
  let editedRows = [...currentEdited];
  let createdRows = [...currentCreated];
  for (const result of reconciled) {
    if (!editedRows.includes(result.edited)) continue;
    if (result.issue || result.remove) {
      const targetId = issueRowId(result.edited.connection.id, result.edited.item.key);
      createdRows = createdRows.filter(
        (row) => issueRowId(row.connection.id, row.item.key) !== targetId,
      );
    }
    editedRows = editedRows.flatMap((row) =>
      row !== result.edited ? [row] : result.remove ? [] : [{ ...row, item: result.issue ?? row.item }],
    );
  }
  return { editedRows, createdRows };
}

/** Applies an `IssueEditDialog` saved work item across `rowsOverride`, `editedRows`, and `createdRows`. */
export function applySavedIssueOverlay(input: {
  entry: ScopedIssue;
  issue: IssueRowDto;
  baselineRevision: string;
  baseRows: readonly ScopedIssue[];
  editedRows: readonly EditedIssue[];
  createdRows: readonly CreatedIssue[];
}): { rowsOverride: ScopedIssue[]; editedRows: EditedIssue[]; createdRows: CreatedIssue[] } {
  const { entry, issue, baselineRevision, baseRows, editedRows, createdRows } = input;
  const id = issueRowId(entry.connection.id, issue.key);
  return {
    rowsOverride: baseRows.map((r) =>
      issueRowId(r.connection.id, r.item.key) === id ? { ...r, item: issue } : r,
    ),
    editedRows: [
      { connection: entry.connection, item: issue, baselineRevision },
      ...editedRows.filter((r) => issueRowId(r.connection.id, r.item.key) !== id),
    ],
    createdRows: createdRows.map((r) =>
      issueRowId(r.connection.id, r.item.key) === id ? { ...r, item: issue } : r,
    ),
  };
}

/** Evaluates which targets in `stillRelevant` failed after an automatic Sync reload. */
export function collectFailedRecoveryTargets(
  stillRelevant: readonly ConnectionItemDto[],
  result: SyncConnectionsResult,
  data: IssuesData | null,
  loadError: string,
): { failedTargets: ConnectionItemDto[]; entries: AutomaticSyncFailureEntry[] } {
  const failedTargets = stillRelevant.filter((c) => {
    const outcome = result.outcomes.find((item) => item.connectionId === c.id);
    const targetSyncing = data?.syncing.some((active) => active.id === c.id) ?? false;
    const targetFailed = Boolean(loadError) || (data?.failed.some((f) => f.id === c.id) ?? false);
    return !targetSyncing && (!outcome?.started || outcome.state !== 'completed' || targetFailed);
  });
  const entries = failedTargets.map((connection) => ({
    connection,
    message: automaticSyncFailureMessage(connection, result),
    loadFailed: Boolean(loadError) || (data?.failed.some((f) => f.id === connection.id) ?? false),
  }));
  return { failedTargets, entries };
}

/** Returns `true` when `IssuesPage` should continue background polling for settling snapshots or edits. */
export function shouldPollIssuesPage(
  data: IssuesData,
  scope: string | null,
  editedRows: readonly EditedIssue[],
  syncingConnections: readonly string[],
): boolean {
  const checked = splitScopeConnections(data.connections, scope).checked;
  return (
    (data.unsynced.length > 0 ||
      data.syncing.length > 0 ||
      data.failed.length > 0 ||
      editedRows.some((row) => checked.some((c) => c.id === row.connection.id))) &&
    !checked.some((connection) => syncingConnections.includes(connection.id))
  );
}

/** Formats the in-flight automatic Sync recovery banner label, or `null` when idle. */
export function formatAutomaticSyncProgressLabel(input: {
  automaticScopeSyncing: boolean;
  scopeSyncing: boolean;
  failedRepos: readonly ConnectionItemDto[];
  syncingRepos: readonly ConnectionItemDto[];
  automaticSyncAttempted: readonly string[];
  automaticSyncTargets: readonly ConnectionItemDto[];
  automaticScopeTargets: readonly ConnectionItemDto[];
}): string | null {
  const {
    automaticScopeSyncing,
    scopeSyncing,
    failedRepos,
    syncingRepos,
    automaticSyncAttempted,
    automaticSyncTargets,
    automaticScopeTargets,
  } = input;
  const active =
    automaticScopeSyncing ||
    (failedRepos.length > 0 &&
      (scopeSyncing ||
        syncingRepos.length > 0 ||
        failedRepos.some((c) => c.provider !== 'local_git' && !automaticSyncAttempted.includes(c.id))));
  if (!active) return null;
  const names = (
    automaticSyncTargets.length > 0
      ? automaticScopeTargets.length > 0
        ? automaticScopeTargets
        : automaticSyncTargets
      : failedRepos
  )
    .map((c) => c.name)
    .join(', ');
  return `Syncing ${names} to reload issues…`;
}
