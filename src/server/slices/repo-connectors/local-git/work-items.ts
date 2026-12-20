import Value from 'typebox/value';
import { LocalComment, LocalIssue, LocalPull } from '../../../../shared/slices/artifacts/local-records.js';
import type { CreateIssueDto, IssueCommentDto, IssueDetailDto, UpdateIssueDto } from '../../../../shared/slices/issues/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { neutralizeGitHubText } from '../../../core/security/text-neutralizer.js';
import { validateIssueChanges } from '../../repositories/module.js';
import { validateIssueAttachments, type ArtifactEffectStore } from '../../artifacts/module.js';
import type { IssueEdit, IssueRow, PullRequestRow } from '../../repositories/types.js';
import type { LocalBinding } from './store.js';
import { decodeRecord, jsonEntry, listRecords, openTrackerView, readRecord, type LocalTracker, type TrackerView } from './tracker.js';

const issuePath = (key: string) => `work-items/${key}.json`;
const commentPath = (issue: string, key: string) => `comments/${issue}/${key}.json`;
const markdown = (content: string) => ({ format: 'markdown' as const, content });

function editFields(item: LocalIssue): IssueEdit {
  if (item.closedAt) return { available: false, reasonCode: 'ISSUE_CHANGED' };
  return { available: true, revision: String(item.revision), fields: [
    { name: 'title', value: item.title, required: true, generation: 'available' },
    { name: 'description', value: markdown(item.body), required: false, generation: 'available' },
    { name: 'labels', value: item.labels, options: item.labels, required: false, generation: 'available' },
  ] };
}

function issueEntry(item: LocalIssue) {
  if (!Value.Check(LocalIssue, item) || !item.title.trim() || item.labels.some((label) => !label.trim()) ||
    new Set(item.labels).size !== item.labels.length) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return jsonEntry(issuePath(item.key), item);
}

export function localWorkItems(binding: LocalBinding, tracker: LocalTracker, repoId: string, effects: ArtifactEffectStore) {
  async function find(head: string, key: string) {
    if (!/^[1-9]\d{0,15}$/.test(key)) throw new ApiFailure('INVALID_REQUEST');
    const { counters } = await tracker.readTracker(head);
    if (Number(key) >= counters.nextIssue) return null;
    const item = await readRecord(binding, head, issuePath(key), LocalIssue);
    if (item.key !== key) throw new ApiFailure('LOCAL_GIT_DRIFT');
    return item;
  }

  async function read(head: string, key: string) {
    const item = await find(head, key);
    if (!item) throw new ApiFailure('NOT_FOUND');
    return item;
  }

  function row(item: LocalIssue, pull?: LocalPull): IssueRow {
    return {
      key: item.key, title: item.title, url: `/issues?repo=${repoId}&issue=${item.key}`,
      state: item.closedAt ? 'closed' : 'open', ...(item.closedAt && { closeReason: 'completed' }),
      revision: String(item.revision), createdAt: item.createdAt, author: null, assignees: [],
      taskId: null, createdInFactory: true, launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
      linkedPr: pull ? { key: pull.key, url: `/runs/${pull.runId}` } : null,
    };
  }

  async function pulls(view: TrackerView) {
    const records = await listRecords(view, 'pull-requests/', LocalPull);
    return records.sort((a, b) => Number(b.key) - Number(a.key));
  }

  async function create(input: CreateIssueDto & { requestId: string }, onPrepared?: () => void) {
    const result = await tracker.write(`issue:${input.requestId}`, ['create', input], async (head) => {
      validateIssueAttachments({
        store: effects, requester: { id: binding.ownerId }, connectionId: binding.connectionId,
        repositoryId: binding.repositoryId, target: { host: 'local', scope: binding.repositoryId, name: 'local' },
        body: input.body, batchId: input.attachmentBatchId, receiptIds: input.attachmentReceiptIds,
      });
      const { counters } = await tracker.readTracker(head);
      const key = String(counters.nextIssue);
      const now = new Date().toISOString();
      const item: LocalIssue = {
        schemaVersion: 1, key, title: neutralizeGitHubText(input.title.trim()),
        body: neutralizeGitHubText(input.body ?? ''), labels: (input.labels ?? []).map(neutralizeGitHubText),
        createdAt: now, updatedAt: now, closedAt: null, revision: 1, nextComment: 1,
      };
      const entries = [issueEntry(item), jsonEntry('local/counters.json', { ...counters, nextIssue: counters.nextIssue + 1 })];
      return { value: key, entries, ...(onPrepared && { onPrepared }),
        ...(input.attachmentBatchId && { batch: { id: input.attachmentBatchId, issueUrl: row(item).url } }) };
    });
    return row(await read(result.head, result.value));
  }

  async function change(key: string, requestId: string, expected: string, command:
    | { kind: 'update'; changes: UpdateIssueDto['changes'] }
    | { kind: 'comment'; body: string } | { kind: 'close' }) {
    const result = await tracker.write(`issue:${requestId}`, [key, expected, command], async (head) => {
      const item = await read(head, key);
      if (item.closedAt || String(item.revision) !== expected) throw new ApiFailure('ISSUE_CHANGED');
      const now = new Date().toISOString();
      const entries = [];
      if (command.kind === 'close') {
        item.closedAt = now;
      } else if (command.kind === 'comment') {
        const body = neutralizeGitHubText(command.body);
        const comment = { schemaVersion: 1, key: String(item.nextComment++), issueKey: key, body, createdAt: now };
        if (!body.trim() || !Value.Check(LocalComment, comment)) throw new ApiFailure('INVALID_REQUEST');
        entries.push(jsonEntry(commentPath(key, comment.key), comment));
      } else {
        const edit = editFields(item);
        if (edit.available && command.changes.labels) {
          const field = edit.fields.find((f) => f.name === 'labels');
          if (field?.name === 'labels') field.options = [...new Set([...item.labels, ...command.changes.labels])];
        }
        const patch = validateIssueChanges(edit, expected, command.changes);
        if (patch.title !== undefined) item.title = neutralizeGitHubText(patch.title);
        if (patch.body !== undefined) item.body = neutralizeGitHubText(patch.body);
        if (patch.labels) item.labels = patch.labels.map(neutralizeGitHubText);
      }
      entries.push(issueEntry({ ...item, updatedAt: now, revision: item.revision + 1 }));
      return { value: key, entries };
    });
    return row(await read(result.head, key));
  }

  return {
    create,
    find,
    async confirmedCreation(requestId: string) {
      await tracker.reconcile();
      const receipt = tracker.settledReceipt(`issue:${requestId}`);
      if (receipt?.state === 'failed') throw new ApiFailure('ISSUE_NOT_CREATED');
      if (!receipt?.value) throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
      return row(await read(await tracker.currentHead(), receipt.value));
    },
    read,
    row,
    update: (key: string, input: UpdateIssueDto) =>
      change(key, input.requestId, input.expectedRevision, { kind: 'update', changes: input.changes }),
    close: (key: string, revision: string, requestId: string) => change(key, requestId, revision, { kind: 'close' }),
    async comment(key: string, input: IssueCommentDto) {
      await change(key, input.requestId, input.expectedRevision, { kind: 'comment', body: input.body });
    },
    async labels() {
      const view = await openTrackerView(binding, await tracker.currentHead());
      const items = await listRecords(view, 'work-items/', LocalIssue);
      return [...new Set(items.flatMap((item) => item.labels))].sort();
    },
    async issues() {
      const view = await openTrackerView(binding, await tracker.currentHead());
      const [items, requests] = await Promise.all([listRecords(view, 'work-items/', LocalIssue), pulls(view)]);
      return items.sort((a, b) => Number(b.key) - Number(a.key))
        .map((item) => row(item, requests.find((pull) => pull.issueKey === item.key)));
    },
    async pullRequests(): Promise<PullRequestRow[]> {
      const view = await openTrackerView(binding, await tracker.currentHead());
      return (await pulls(view)).map((pr) => ({
        key: pr.key, title: pr.title, url: `/runs/${pr.runId}`, sourceBranch: pr.headRef, targetBranch: pr.baseRef,
        state: pr.state === 'open' ? 'active' : pr.state, draft: pr.draft, author: null, origin: 'factory', session: null,
      }));
    },
    async issue(key: string, limit: number, cursor: string | null): Promise<IssueDetailDto> {
      const head = await tracker.currentHead();
      const item = await read(head, key);
      const view = await openTrackerView(binding, head);
      const pull = (await pulls(view)).find((pr) => pr.issueKey === key);
      let next = cursor === null ? item.nextComment - 1 : Number(cursor);
      if (cursor !== null && (!Number.isSafeInteger(next) || next < 1 || next >= item.nextComment)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const comments: IssueDetailDto['comments']['items'] = [];
      while (next > 0 && comments.length < limit) {
        const count = Math.min(4, next, limit - comments.length);
        const paths = Array.from({ length: count }, (_, i) => commentPath(key, String(next - i)));
        for (const bytes of await view.bytes(paths)) {
          const number = String(next--);
          const comment = decodeRecord(bytes, LocalComment);
          if (comment.issueKey !== key || comment.key !== number) throw new ApiFailure('LOCAL_GIT_DRIFT');
          comments.push({ id: number, author: null, createdAt: comment.createdAt, body: markdown(comment.body) });
        }
      }
      return {
        issue: row(item, pull), description: markdown(item.body), edit: editFields(item),
        fields: item.labels.map((value) => ({ label: 'Label', value })), related: [],
        comments: { items: comments, nextCursor: next > 0 ? String(next) : null },
      };
    },
  };
}
export type LocalWorkItems = ReturnType<typeof localWorkItems>;
