import { createHash } from 'node:crypto';
import {
  LocalCheckpoint, LocalIssue, type LocalEntry,
} from '../../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { RunRecord } from '../../runs/types.js';
import { branchHead } from './refs.js';
import type { LocalBinding } from './store.js';
import { jsonEntry, readRecord, trackerPaths, type LocalTracker } from './tracker.js';

const blobId = (bytes: Uint8Array) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

export function localCheckpoints(binding: LocalBinding, tracker: LocalTracker) {
  async function write(run: RunRecord, build: (source: { issueRevision: number; baseSha: string }) => {
    summary: LocalCheckpoint; history: LocalEntry[];
  }) {
    const path = `runs/${run.id}.json`;
    const operationId = `checkpoint:${run.id}:${run.ownershipEpoch}:${run.snapshotVersion}`;
    const result = await tracker.write(operationId, [run.id, run.ownershipEpoch, run.snapshotVersion], async (head) => {
      const paths = await trackerPaths(binding, head);
      if ((paths.get(path) ?? null) !== run.remoteBlobSha) throw new ApiFailure('RUN_STATE_CHANGED');
      const previous = run.remoteBlobSha ? await readRecord(binding, head, path, LocalCheckpoint) : null;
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

  return { write };
}
