import type { CreateIssueDto, DraftedIssueDto, IssueDetailDto, IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type { AttachmentUploadResponse } from '../../../shared/slices/artifacts/attachments.js';
import type { ControlRoomRunDto } from '../../../shared/slices/runs/schemas.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import type { RunLaunch as RunLaunchInput } from '../runs/api.js';
import type {
  SnapshotEntry,
  SnapshotFailure,
  SnapshotTimes,
  SyncConnectionsResult,
  TruncatedSnapshot,
} from '../../shell/queue/scope-sync.js';

/** Issue view filter tab states on `IssuesPage.svelte`. */
export type IssueStateFilter = 'open' | 'closed' | 'archived';

/** Remembered queue filter and expansion state persisted across History navigation. */
export type IssueSortKey = 'newest' | 'oldest' | 'active_run' | 'title';
export interface IssueQueueState {
  sort: IssueSortKey;
  stateFilter: IssueStateFilter;
  query: string;
  factoryOnly: boolean;
  hasRunOnly: boolean;
  unassignedOnly: boolean;
  expandedKey: string | null;
}

export type LocalCreateRequestId = (payload: Readonly<CreateIssueDto>) => string;

/** Atomic composer draft snapshot stored per `(repoId, connectionId)` in shell draft memory. */
export interface ComposerSnapshot {
  prompt: string;
  title: string;
  body: string;
  labels: string[];
  open: boolean;
  batch: ReturnType<typeof crypto.randomUUID>;
  receipts: AttachmentUploadResponse[];
  uploads: UploadView[];
  pendingCreate: { id: string; payload: Readonly<CreateIssueDto> } | null;
  brainstormOrigins: Map<string, string>;
}

/** Nominal wrapper stored in `ownerDrafts.forConnection(id)` for type-safe composer draft recovery. */
export class IssueDraft {
  readonly data: ComposerSnapshot;
  constructor(data: ComposerSnapshot) {
    this.data = data;
  }
}

/** Work-item row paired with its owning repository connection. */
export interface ScopedIssue {
  connection: ConnectionItemDto;
  item: IssueRowDto;
}

/** Optimistically overlaid edited work-item row awaiting snapshot convergence. */
export interface EditedIssue extends ScopedIssue {
  baselineRevision: string | null;
}

/** Newly created work-item row with its immediate description cached prior to Sync completion. */
export interface CreatedIssue extends ScopedIssue {
  description: IssueDetailDto['description'];
}

/** Loaded snapshot aggregate rendered by `IssuesPage.svelte`. */
export interface IssuesData {
  fetched?: SnapshotTimes;
  episode: string;
  connections: ConnectionItemDto[];
  rows: SnapshotEntry<IssueRowDto>[];
  unsynced: ConnectionItemDto[];
  syncing: ConnectionItemDto[];
  failed: ConnectionItemDto[];
  failures: SnapshotFailure[];
  truncated: TruncatedSnapshot[];
}

/** One owner command, retained until a receipt or a definite refusal. */
export interface PendingRunStart {
  connection: ConnectionItemDto;
  issue: IssueRowDto;
  requestId: string;
  launch: RunLaunchInput | undefined;
  retry: boolean;
}

/** Publication succeeded, but a new runtime choice is required before starting. */
export interface RefusedRunStart extends ScopedIssue {
  reason: string;
}

/** Individual composer field names supporting single-field AI generation. */
export type ComposerDraftField = 'title' | 'description' | 'labels';

/** Unsettled screenshot upload command retained for Recheck or Cancel recovery. */
export interface AttachmentRecovery {
  id: string;
  connectionId: string;
  batch: string;
  displayName: string;
  mimeType: string;
  contentBase64: string;
  effectId?: string;
  busy: boolean;
}

/** Per-connection automatic Sync failure banner entry. */
export interface AutomaticSyncFailureEntry {
  connection: ConnectionItemDto;
  message: string;
  loadFailed: boolean;
}

/** Active attempts on the same issue. An owned attempt comes first; both can be mirrors. */
export interface DuplicateRunCollision {
  key: string;
  first: ControlRoomRunDto;
  second: ControlRoomRunDto;
}

/** Scoped status banner note displayed after Sync, issue creation, or issue update. */
export type SyncNote =
  | { message: string; connection: ConnectionItemDto }
  | { message: string; view: object; result?: SyncConnectionsResult };

type UploadView = {
  id: string; name: string; state: 'uploading' | 'uploaded' | 'failed' | 'uncertain'; receiptId?: string;
};

/** Mutable reactive composer state shared between `IssuesPage`, `IssueComposerPanel`, and `AttachmentStrip`. */
export interface ComposerDraftState {
  creating: boolean;
  targetConnectionId: string;
  prompt: string;
  title: string;
  body: string;
  labels: string[];
  receipts: AttachmentUploadResponse[];
  uploads: UploadView[];
  recoveries: AttachmentRecovery[];
  uploadsPending: number;
  batch: ReturnType<typeof crypto.randomUUID>;
  connectionId: string;
  createBusy: boolean;
  createError: string;
}

/** Validated whole-draft AI generation result ready to apply to composer state. */
export interface WholeDraftAppliedResult {
  drafted: DraftedIssueDto;
  before: { title: string; body: string; labels: string[] };
  mode: 'generate' | 'enhance';
  labelsUnavailable?: boolean;
}
