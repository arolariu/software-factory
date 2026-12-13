import type SQLite from 'better-sqlite3';
import { ATTACHMENT_MAX_COUNT } from '../../shared/attachments.js';
import { opaqueIdSegment } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';

export type IssueComposerDraftInput = {
  title?: string;
  body?: string;
  labels?: readonly string[];
  prompt?: string | null;
  attachmentBatchId?: string | null;
  attachmentReceiptIds?: readonly string[];
};

export type IssueComposerDraft = {
  userId: string;
  connectionId: string;
  title: string;
  body: string;
  labels: string[];
  prompt: string | null;
  attachmentBatchId: string | null;
  attachmentReceiptIds: string[];
  createdAt: number;
  updatedAt: number;
};

export interface IssueDraftStore {
  get(requester: Requester, connectionId: string): IssueComposerDraft | undefined;
  upsert(
    requester: Requester,
    connectionId: string,
    input: IssueComposerDraftInput,
  ): IssueComposerDraft | undefined;
  delete(requester: Requester, connectionId: string): boolean;
}

type DraftRow = {
  user_id: string;
  connection_id: string;
  title: string;
  body: string;
  labels_json: string;
  prompt: string | null;
  attachment_batch_id: string | null;
  attachment_receipt_ids_json: string;
  created_at: number;
  updated_at: number;
};

type NormalizedDraft = {
  title: string;
  body: string;
  labels: string[];
  prompt: string | null;
  attachmentBatchId: string | null;
  attachmentReceiptIds: string[];
};

const opaqueIdPattern = new RegExp(`^${opaqueIdSegment}$`);
const invalid = (): never => { throw new ApiFailure('INVALID_REQUEST'); };

function normalize(input: IssueComposerDraftInput): NormalizedDraft {
  if (
    (input.labels !== undefined && !Array.isArray(input.labels)) ||
    (input.attachmentReceiptIds !== undefined && !Array.isArray(input.attachmentReceiptIds))
  ) {
    invalid();
  }
  const title = input.title ?? '';
  const body = input.body ?? '';
  const labels = [...(input.labels ?? [])];
  const prompt = input.prompt ?? null;
  const attachmentBatchId = input.attachmentBatchId ?? null;
  const attachmentReceiptIds = [...(input.attachmentReceiptIds ?? [])];

  if (
    typeof title !== 'string' || title.length > 256 ||
    typeof body !== 'string' || body.length > 65536 ||
    (prompt !== null && (typeof prompt !== 'string' || prompt.length > 4000)) ||
    !Array.isArray(labels) || labels.length > 20 ||
    labels.some((label) => typeof label !== 'string' || label.length < 1 || label.length > 50) ||
    (attachmentBatchId !== null &&
      (typeof attachmentBatchId !== 'string' || !opaqueIdPattern.test(attachmentBatchId))) ||
    !Array.isArray(attachmentReceiptIds) || attachmentReceiptIds.length > ATTACHMENT_MAX_COUNT ||
    attachmentReceiptIds.some((id) => typeof id !== 'string' || !opaqueIdPattern.test(id)) ||
    new Set(attachmentReceiptIds).size !== attachmentReceiptIds.length
  ) {
    invalid();
  }

  return { title, body, labels, prompt, attachmentBatchId, attachmentReceiptIds };
}

function isMeaningful(input: NormalizedDraft): boolean {
  return input.title.trim().length > 0 ||
    input.body.trim().length > 0 ||
    input.labels.some((label) => label.trim().length > 0) ||
  (input.prompt !== null && input.prompt.trim().length > 0) ||
    input.attachmentBatchId !== null;
}

function parseStringArray(value: string, label: string): string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`Invalid stored issue draft ${label}.`);
  }
  return parsed;
}

function toDraft(row: DraftRow): IssueComposerDraft {
  return {
    userId: row.user_id,
    connectionId: row.connection_id,
    title: row.title,
    body: row.body,
    labels: parseStringArray(row.labels_json, 'labels'),
    prompt: row.prompt,
    attachmentBatchId: row.attachment_batch_id,
    attachmentReceiptIds: parseStringArray(row.attachment_receipt_ids_json, 'attachment receipt ids'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createIssueDraftStore(db: SQLite.Database, now: () => number = Date.now): IssueDraftStore {
  const activeConnection = db.prepare<[string, string], { id: string }>(
    `SELECT id FROM repo_connections
      WHERE id = ? AND user_id = ? AND retired_at IS NULL AND removal_requested_at IS NULL`,
  );
  const getOwnedActive = db.prepare<[string, string], DraftRow>(
    `SELECT d.* FROM issue_composer_drafts d
      JOIN repo_connections c ON c.id = d.connection_id AND c.user_id = d.user_id
      WHERE d.user_id = ? AND d.connection_id = ?
        AND c.retired_at IS NULL AND c.removal_requested_at IS NULL`,
  );
  const getOwned = db.prepare<[string, string], DraftRow>(
    'SELECT * FROM issue_composer_drafts WHERE user_id = ? AND connection_id = ?',
  );
  const getBatch = db.prepare<[string, string, string], { state: string }>(
    `SELECT state FROM attachment_batches
      WHERE user_id = ? AND connection_id = ? AND batch_id = ?`,
  );
  const getReceipt = db.prepare<[string], {
    user_id: string;
    connection_id: string;
    scope_id: string;
    namespace: string;
    operation: string;
    state: string;
  }>(
    `SELECT user_id, connection_id, scope_id, namespace, operation, state
      FROM artifact_effects WHERE id = ?`,
  );
  const upsertDraft = db.prepare<[
    string,
    string,
    string,
    string,
    string,
    string | null,
    string | null,
    string,
    number,
    number,
  ], DraftRow>(
    `INSERT INTO issue_composer_drafts (
      user_id, connection_id, title, body, labels_json, prompt, attachment_batch_id,
      attachment_receipt_ids_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, connection_id) DO UPDATE SET
      title = excluded.title,
      body = excluded.body,
      labels_json = excluded.labels_json,
      prompt = excluded.prompt,
      attachment_batch_id = excluded.attachment_batch_id,
      attachment_receipt_ids_json = excluded.attachment_receipt_ids_json,
      updated_at = excluded.updated_at
    RETURNING *`,
  );
  const deleteDraft = db.prepare<[string, string]>(
    'DELETE FROM issue_composer_drafts WHERE user_id = ? AND connection_id = ?',
  );
  const abandonActiveBatch = db.prepare<[number, string, string, string]>(
    `UPDATE attachment_batches SET state = 'abandoned', updated_at = ?
      WHERE user_id = ? AND connection_id = ? AND batch_id = ? AND state = 'active'`,
  );

  function remove(userId: string, connectionId: string): boolean {
    const current = getOwned.get(userId, connectionId);
    if (!current) return false;
    const at = now();
    deleteDraft.run(userId, connectionId);
    if (current.attachment_batch_id !== null) {
      abandonActiveBatch.run(at, userId, connectionId, current.attachment_batch_id);
    }
    return true;
  }

  const removeTx = db.transaction(remove).immediate;

  function validateAttachments(userId: string, connectionId: string, input: NormalizedDraft): void {
    const { attachmentBatchId, attachmentReceiptIds } = input;
    if (attachmentBatchId === null) {
      if (attachmentReceiptIds.length !== 0) invalid();
      return;
    }
    const batch = getBatch.get(userId, connectionId, attachmentBatchId);
    if (!batch || batch.state !== 'active') invalid();
    for (const id of attachmentReceiptIds) {
      const receipt = getReceipt.get(id);
      if (
        !receipt ||
        receipt.user_id !== userId ||
        receipt.connection_id !== connectionId ||
        receipt.scope_id !== attachmentBatchId ||
        receipt.namespace !== 'attachments' ||
        receipt.operation !== 'put_artifact' ||
        receipt.state !== 'confirmed'
      ) {
        invalid();
      }
    }
  }

  const saveTx = db.transaction((
    requester: Requester,
    connectionId: string,
    draft: NormalizedDraft,
  ): IssueComposerDraft | undefined => {
    if (!activeConnection.get(connectionId, requester.id)) throw new ApiFailure('NOT_FOUND');
    validateAttachments(requester.id, connectionId, draft);
    if (!isMeaningful(draft)) {
      remove(requester.id, connectionId);
      return undefined;
    }
    const at = now();
    const current = getOwned.get(requester.id, connectionId);
    const row = upsertDraft.get(
      requester.id,
      connectionId,
      draft.title,
      draft.body,
      JSON.stringify(draft.labels),
      draft.prompt,
      draft.attachmentBatchId,
      JSON.stringify(draft.attachmentReceiptIds),
      at,
      at,
    )!;
    if (
      current?.attachment_batch_id !== null &&
      current?.attachment_batch_id !== undefined &&
      current.attachment_batch_id !== draft.attachmentBatchId
    ) {
      abandonActiveBatch.run(at, requester.id, connectionId, current.attachment_batch_id);
    }
    return toDraft(row);
  }).immediate;

  return {
    get(requester, connectionId) {
      const row = getOwnedActive.get(requester.id, connectionId);
      return row && toDraft(row);
    },
    upsert(requester, connectionId, input) {
      return saveTx(requester, connectionId, normalize(input));
    },
    delete(requester, connectionId) {
      return removeTx(requester.id, connectionId);
    },
  };
}
