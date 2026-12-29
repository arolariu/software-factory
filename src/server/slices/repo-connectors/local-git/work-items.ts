import Value from 'typebox/value';
import { LocalComment, LocalIssue, type LocalPull, TrackerPull } from '../../../../shared/slices/artifacts/local-records.js';
import type {
  CreateIssueDto,
  IssueCommentDto,
  IssueDetailDto,
  IssueRowDto,
  UpdateIssueDto,
} from '../../../../shared/slices/issues/schemas.js';
import type { PullRequestRowDto } from '../../../../shared/slices/pull-requests/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { neutralizeGitHubText } from '../../../core/security/text-neutralizer.js';
import { validateIssueChanges } from '../../repositories/module.js';
import { validateIssueAttachments, type ArtifactEffectStore } from '../../artifacts/module.js';
import type { IssueEdit } from '../../repositories/types.js';
import type { LocalBinding } from './store.js';
import { jsonEntry, listRecords, readRecord, type LocalTracker } from './tracker.js';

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
  async function read(head: string, key: string) {
    if (!/^[1-9]\d{0,15}$/.test(key)) throw new ApiFailure('INVALID_REQUEST');
    const { counters } = await tracker.readTracker(head);
    if (Number(key) >= counters.nextIssue) throw new ApiFailure('NOT_FOUND');
    const item = await readRecord(binding, head, issuePath(key), LocalIssue);
    if (item.key !== key) throw new ApiFailure('LOCAL_GIT_DRIFT');
    return item;
  }

  function row(item: LocalIssue, pull?: LocalPull): IssueRowDto {
    return {
      key: item.key, title: item.title, url: `/issues?repo=${repoId}&issue=${item.key}`,
      state: item.closedAt ? 'closed' : 'open', ...(item.closedAt && { closeReason: 'completed' }),
      revision: String(item.revision), createdAt: item.createdAt, author: null, assignees: [],
      createdInFactory: true, launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
      linkedPr: pull ? { key: pull.key, url: `/runs/${pull.runId}` } : null,
    };
  }

  async function pulls(head: string) {
    const records = await listRecords(binding, head, 'pull-requests/', TrackerPull);
    return records.sort((a, b) => Number(b.key) - Number(a.key));
  }

  async function issueRows(head: string, pending: ReturnType<typeof pulls>) {
    const [items, requests] = await Promise.all([listRecords(binding, head, 'work-items/', LocalIssue), pending]);
    return items.sort((a, b) => Number(b.key) - Number(a.key))
      .map((item) => row(item, requests.find((pull): pull is LocalPull => pull.schemaVersion === 1 && pull.issueKey === item.key)));
  }

  function pullRows(requests: Awaited<ReturnType<typeof pulls>>): PullRequestRowDto[] {
    return requests.map((pr) => ({
      key: pr.key, title: pr.title, sourceBranch: pr.headRef, targetBranch: pr.baseRef,
      url: pr.schemaVersion === 1 ? `/runs/${pr.runId}` : `/pull-requests?repo=${repoId}&pull=${pr.key}`,
      state: pr.state === 'open' ? 'active' : pr.state, draft: pr.draft, author: null, origin: 'factory', session: null,
    }));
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
    | { kind: 'comment'; body: string } | { kind: 'close' } | { kind: 'reopen' }) {
    const result = await tracker.write(`issue:${requestId}`, [key, expected, command], async (head) => {
      const item = await read(head, key);
      if (Boolean(item.closedAt) !== (command.kind === 'reopen') || String(item.revision) !== expected) {
        throw new ApiFailure('ISSUE_CHANGED');
      }
      const now = new Date().toISOString();
      const entries = [];
      if (command.kind === 'close' || command.kind === 'reopen') {
        item.closedAt = command.kind === 'close' ? now : null;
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
    reopen: (key: string, revision: string, requestId: string) => change(key, requestId, revision, { kind: 'reopen' }),
    async comment(key: string, input: IssueCommentDto) {
      await change(key, input.requestId, input.expectedRevision, { kind: 'comment', body: input.body });
    },
    async labels() {
      const items = await listRecords(binding, await tracker.currentHead(), 'work-items/', LocalIssue);
      return [...new Set(items.flatMap((item) => item.labels))].sort();
    },
    async issues() {
      const head = await tracker.currentHead();
      return issueRows(head, pulls(head));
    },
    async pullRequests(): Promise<PullRequestRowDto[]> {
      return pullRows(await pulls(await tracker.currentHead()));
    },
    snapshot(head: string) {
      const pending = pulls(head);
      return Promise.allSettled([issueRows(head, pending), pending.then(pullRows)]);
    },
    async issue(key: string, limit: number, cursor: string | null): Promise<IssueDetailDto> {
      const head = await tracker.currentHead();
      const item = await read(head, key);
      const pull = (await pulls(head)).find((pr): pr is LocalPull => pr.schemaVersion === 1 && pr.issueKey === key);
      let next = cursor === null ? item.nextComment - 1 : Number(cursor);
      if (cursor !== null && (!Number.isSafeInteger(next) || next < 1 || next >= item.nextComment)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const comments: IssueDetailDto['comments']['items'] = [];
      while (next > 0 && comments.length < limit) {
        const number = String(next--);
        const comment = await readRecord(binding, head, commentPath(key, number), LocalComment);
        if (comment.issueKey !== key || comment.key !== number) throw new ApiFailure('LOCAL_GIT_DRIFT');
        comments.push({ id: number, author: null, createdAt: comment.createdAt, body: markdown(comment.body) });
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
