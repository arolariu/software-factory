import { createHash } from 'node:crypto';
import type { Static } from 'typebox';
import {
  LocalBranch, LocalCheckpoint, LocalComment, LocalIssue, LocalPull, type LocalEntry, type LocalRunArchive,
} from '../../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { RunRecord } from '../../runs/types.js';
import { branchHead } from './refs.js';
import type { LocalBinding } from './store.js';
import {
  decodeRecord, jsonEntry, openTrackerView, readRecord, trackerEntries, trackerPaths, type LocalTracker, type TrackerView,
} from './tracker.js';

const blobId = (bytes: Uint8Array) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

export function validateCheckpointLinks(
  snapshot: LocalCheckpoint, issue: LocalIssue, pull: LocalPull | null, branch: Static<typeof LocalBranch> | null,
): void {
  if (issue.key !== snapshot.issueKey || snapshot.issueRevision > issue.revision) throw new ApiFailure('LOCAL_GIT_DRIFT');
  if (pull && (pull.runId !== snapshot.runId || pull.key !== String(snapshot.status.pull?.number) ||
    pull.issueKey !== issue.key || pull.headRef !== snapshot.runRef || pull.baseRef !== snapshot.targetRef ||
    branch?.head !== pull.headSha)) throw new ApiFailure('LOCAL_GIT_DRIFT');
  if (branch && (branch.ref !== snapshot.runRef || branch.epoch > snapshot.ownership.epoch)) {
    throw new ApiFailure('LOCAL_GIT_DRIFT');
  }
}

export function localCheckpoints(binding: LocalBinding, tracker: LocalTracker) {
  async function write(run: RunRecord, build: (source: { issueRevision: number; baseSha: string }) => {
    summary: LocalCheckpoint; history: LocalEntry[];
  }) {
    const path = `runs/${run.id}.json`;
    const operationId = (version: number) => `checkpoint:${run.id}:${run.ownershipEpoch}:${version}`;
    const result = await tracker.write(operationId(run.snapshotVersion), [run.id, run.ownershipEpoch, run.snapshotVersion], async (head) => {
      const paths = await trackerPaths(binding, head);
      const published = paths.get(path) ?? null;
      const previous = published ? await readRecord(binding, head, path, LocalCheckpoint) : null;
      // Recovery may bump the version before the run store acknowledges the last Git receipt.
      if (published !== run.remoteBlobSha && (!previous || previous.snapshotVersion <= run.syncedSnapshotVersion ||
        tracker.confirmedValue(operationId(previous.snapshotVersion)) !== published)) throw new ApiFailure('RUN_STATE_CHANGED');
      if (previous && (previous.ownership.epoch !== run.ownershipEpoch || previous.runId !== run.id ||
        previous.repositoryId !== binding.repositoryId || previous.ownership.deviceId !== run.ownerDeviceId ||
        previous.snapshotVersion >= run.snapshotVersion)) throw new ApiFailure('RUN_STATE_CHANGED');
      const baseSha = previous?.baseSha ?? await branchHead(binding, binding.targetBranch);
      if (!baseSha) throw new ApiFailure('LOCAL_GIT_CHANGED');
      const issueRevision = previous?.issueRevision ??
        (await readRecord(binding, head, `work-items/${run.workItemKey}.json`, LocalIssue)).revision;
      const { summary, history } = build({ issueRevision, baseSha });
      const checkpoint = jsonEntry(path, summary);
      const entries = [checkpoint];
      const remaining = new Set([...paths.keys()].filter((p) => p.startsWith(`history/${run.id}/`)));
      for (const entry of history) {
        if (remaining.delete(entry.path)) {
          if (paths.get(entry.path) !== blobId(entry.bytes)) throw new ApiFailure('LOCAL_GIT_DRIFT');
        } else {
          if (previous?.history.some((item) => item.path === entry.path)) throw new ApiFailure('LOCAL_GIT_DRIFT');
          entries.push(entry);
        }
      }
      if (remaining.size) throw new ApiFailure('LOCAL_GIT_DRIFT');
      return { entries, value: blobId(checkpoint.bytes),
        refs: previous ? [] : [{ ref: binding.targetBranch, expected: baseSha }] };
    });
    if ((await trackerPaths(binding, await tracker.currentHead())).get(path) !== result.value) {
      throw new ApiFailure('RUN_STATE_CHANGED');
    }
    return result.value;
  }

  async function read(head: string, runId: string, view: TrackerView): Promise<LocalRunArchive> {
    const { paths } = view;
    const path = `runs/${runId}.json`;
    const blobSha = paths.get(path);
    if (!blobSha) throw new ApiFailure('LOCAL_GIT_DRIFT');
    const snapshot = await readRecord(binding, head, path, LocalCheckpoint);
    const prefix = `history/${runId}/`;
    if (snapshot.runId !== runId || snapshot.repositoryId !== binding.repositoryId ||
      snapshot.targetRef !== binding.targetBranch || snapshot.history.length !==
        [...paths.keys()].filter((key) => key.startsWith(prefix)).length) throw new ApiFailure('LOCAL_GIT_DRIFT');
    const issuePath = `work-items/${snapshot.issueKey}.json`;
    const pullPath = snapshot.status.pull && `pull-requests/${snapshot.status.pull.number}.json`;
    if (!paths.has(issuePath) || (pullPath && !paths.has(pullPath))) throw new ApiFailure('LOCAL_GIT_DRIFT');
    const branchPath = `local/branches/${runId}.json`;
    const links = [issuePath];
    if (pullPath) links.push(pullPath);
    if (paths.has(branchPath)) links.push(branchPath);
    const bytes = await view.bytes(links);
    const issue = decodeRecord(bytes[0]!, LocalIssue);
    const pull = pullPath ? decodeRecord(bytes[1]!, LocalPull) : null;
    const branch = paths.has(branchPath) ? decodeRecord(bytes.at(-1)!, LocalBranch) : null;
    validateCheckpointLinks(snapshot, issue, pull, branch);
    const history: LocalEntry[] = [];
    const historyPaths = snapshot.history.map(ref => ref.path);
    if (historyPaths.some(path => !path.startsWith(prefix) || !paths.has(path))) throw new ApiFailure('LOCAL_GIT_DRIFT');
    for await (const entry of trackerEntries(view, historyPaths)) history.push(entry);
    return { snapshot, blobSha, headSha: head, history, pull };
  }

  return {
    write,
    async readAll(head: string, root?: string) {
      const view = await openTrackerView(binding, head);
      const { paths } = view;
      if (root) {
        const first = root === head ? view : await openTrackerView(binding, root);
        if (first.paths.size !== 2 || !first.paths.has('local/counters.json') ||
          first.paths.get('manifest.json') !== paths.get('manifest.json')) throw new ApiFailure('LOCAL_GIT_DRIFT');
        if (root !== head) {
          const initial = await tracker.readTracker(first);
          if (initial.counters.nextIssue !== 1 || initial.counters.nextPull !== 1) throw new ApiFailure('LOCAL_GIT_DRIFT');
        }
      }
      const { counters } = await tracker.readTracker(view);
      const issues = new Map<string, number>();
      const pulls = new Set<string>();
      const pullRuns = new Set<string>();
      const comments = new Map<string, number>();
      const archives: LocalRunArchive[] = [];
      const records: string[] = [];
      for (const path of paths.keys()) {
        if (path.startsWith('runs/')) archives.push(await read(head, path.slice(5, -5), view));
        if (path.startsWith('history/') && !paths.has(`runs/${path.split('/')[1]}.json`)) {
          throw new ApiFailure('LOCAL_GIT_DRIFT');
        }
        if (path.startsWith('local/branches/') && !paths.has(`runs/${path.slice('local/branches/'.length)}`)) {
          throw new ApiFailure('LOCAL_GIT_DRIFT');
        }
        if (/^(work-items|pull-requests|comments)\//.test(path)) records.push(path);
      }
      for await (const { path, bytes } of trackerEntries(view, records)) {
        if (path.startsWith('work-items/')) {
          const item = decodeRecord(bytes, LocalIssue);
          if (`work-items/${item.key}.json` !== path || Number(item.key) >= counters.nextIssue ||
            item.nextComment > item.revision) throw new ApiFailure('LOCAL_GIT_DRIFT');
          issues.set(item.key, item.nextComment);
        }
        if (path.startsWith('pull-requests/')) {
          const pull = decodeRecord(bytes, LocalPull);
          if (`pull-requests/${pull.key}.json` !== path || Number(pull.key) >= counters.nextPull ||
            !paths.has(`work-items/${pull.issueKey}.json`) || !paths.has(`runs/${pull.runId}.json`) ||
            pullRuns.has(pull.runId) || (pull.state === 'merged') !== (pull.mergedSha !== null)) {
            throw new ApiFailure('LOCAL_GIT_DRIFT');
          }
          pullRuns.add(pull.runId);
          pulls.add(pull.key);
        }
        if (path.startsWith('comments/')) {
          const comment = decodeRecord(bytes, LocalComment);
          if (`comments/${comment.issueKey}/${comment.key}.json` !== path ||
            !paths.has(`work-items/${comment.issueKey}.json`)) throw new ApiFailure('LOCAL_GIT_DRIFT');
          comments.set(comment.issueKey, (comments.get(comment.issueKey) ?? 0) + 1);
        }
      }
      if (issues.size + 1 !== counters.nextIssue || pulls.size + 1 !== counters.nextPull) {
        throw new ApiFailure('LOCAL_GIT_DRIFT');
      }
      for (const [key, next] of issues) {
        if ((comments.get(key) ?? 0) + 1 !== next) throw new ApiFailure('LOCAL_GIT_DRIFT');
        for (let n = 1; n < next; n++) {
          if (!paths.has(`comments/${key}/${n}.json`)) throw new ApiFailure('LOCAL_GIT_DRIFT');
        }
      }
      return archives;
    },
    async read(runId: string) {
      const head = await tracker.currentHead();
      return read(head, runId, await openTrackerView(binding, head));
    },
    async hadPullMarker(head: string, pull: LocalPull, tag: string) {
      const path = `pull-requests/${pull.key}.json`;
      // Replacing evidence removes its old marker. Git pickaxe finds both additions
      // and removals, so verify the actual record in each matching commit.
      const commits = await tracker.recordCommits(head, path, ['--diff-filter=AM', `-S${tag}`]);
      for (const commit of commits) {
        const old = await readRecord(binding, commit, path, LocalPull);
        if (old.key === pull.key && old.runId === pull.runId && old.issueKey === pull.issueKey &&
          old.headRef === pull.headRef && old.baseRef === pull.baseRef && old.body.includes(tag)) return true;
      }
      return false;
    },
    async claim(runId: string, expectedHead: string, bytes: Buffer, targetSha: string, runRef: string, runSha: string | null) {
      const value = blobId(bytes);
      const result = await tracker.write(`claim:${runId}:${value}`, [expectedHead, value, targetSha, runSha], async (old) => {
        if (old !== expectedHead) throw new ApiFailure('RUN_STATE_CHANGED');
        return { value, entries: [{ path: `runs/${runId}.json`, bytes }], refs: [
          { ref: binding.targetBranch, expected: targetSha }, { ref: runRef, expected: runSha },
        ] };
      });
      return { commitSha: result.head, blobSha: result.value };
    },
  };
}
