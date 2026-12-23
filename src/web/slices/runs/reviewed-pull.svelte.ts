import { SvelteSet } from 'svelte/reactivity';
import type { RunDetailDto } from '../../../shared/slices/runs/schemas.js';
import { accessProblem, PortalReadError, requestVersion } from '../../shell/http/client.js';
import { readRunPull } from './api.js';
import type { LivePull } from './types.js';

export function createReviewedPull(
  runId: string,
  changed: (before: LivePull | null, after: LivePull | null, detail: RunDetailDto) => void,
) {
  const reads = requestVersion();
  let request: AbortController | undefined;
  let source: RunDetailDto | undefined;
  let pull = $state.raw<LivePull | null>(null);
  let error = $state('');
  let change = $state('');
  const viewed = new SvelteSet<string>();
  let viewedRevision: string | undefined;
  let binding: object | undefined;

  function readFailed(cause: unknown) {
    const access = accessProblem(cause);
    if (access === 'AUTH_REQUIRED' || access === 'ACCESS_DENIED' ||
        (cause instanceof PortalReadError && (cause.status === 404 || cause.code === 'SNAPSHOT_CHANGED' || cause.code === 'PULL_HEAD_CHANGED'))) {
      viewed.clear();
    }
  }

  function verifyViewed(detail: RunDetailDto, next: LivePull) {
    const owner = detail.ownership ?? detail.run.ownership;
    const revision = JSON.stringify([detail.meta?.repoId, owner?.deviceId, owner?.epoch, owner?.syncMode,
      next.number, next.baseSnapshot, next.baseRef, next.baseSha, next.headSha]);
    if (revision !== viewedRevision) viewed.clear();
    viewedRevision = revision;
    const available = new Set(next.files.filter((file) => file.fileProof).map((file) => file.fileId));
    for (const id of viewed) if (!available.has(id)) viewed.delete(id);
  }

  function replace(next: LivePull | null, message = '') {
    if (pull && !next) change = 'The previous comparison could not be verified.';
    else if (pull && next && pull.headSha !== next.headSha) {
      change = `Head changed from ${pull.headSha.slice(0, 8)} to ${next.headSha.slice(0, 8)}.`;
    } else if (pull && next && (pull.baseSnapshot !== next.baseSnapshot || pull.baseRef !== next.baseRef || pull.baseSha !== next.baseSha)) {
      change = pull.baseSha && next.baseSha && pull.baseSha !== next.baseSha
        ? `Base changed from ${pull.baseSha.slice(0, 8)} to ${next.baseSha.slice(0, 8)}.` : 'The comparison base changed.';
    }
    if (source) changed(pull, next, source);
    pull = next;
    error = message;
  }

  function suspend() {
    reads.next();
    request?.abort();
    replace(null);
    source = undefined;
  }

  function invalidate() {
    viewed.clear();
    suspend();
  }

  async function read(detail: RunDetailDto, signal: AbortSignal, connection: object) {
    if (signal.aborted) return;
    if (binding !== connection) viewed.clear();
    binding = connection;
    const previous = source;
    source = detail;
    if (!detail.pull) return invalidate();
    if (pull && (pull.number !== detail.pull.number || previous?.ownership?.epoch !== detail.ownership?.epoch ||
      previous?.meta?.connectionId !== detail.meta?.connectionId)) {
      viewed.clear();
      replace(null);
    }

    const ticket = reads.next();
    request?.abort();
    request = new AbortController();
    const combined = AbortSignal.any([signal, request.signal]);
    let next: LivePull | null = null;
    let message = '';
    try {
      const { pull: candidate } = await readRunPull(runId, combined);
      if (candidate?.headSha && candidate.number === detail.pull.number) next = candidate;
    } catch (cause) {
      if (!reads.current(ticket) || signal.aborted) return;
      readFailed(cause);
      message = 'Live pull request details are temporarily unavailable.';
    }
    if (!reads.current(ticket) || signal.aborted) return;
    if (next) verifyViewed(detail, next);
    else if (!message) viewed.clear();
    replace(next, message);
  }

  return {
    get change() { return change; },
    acknowledge() { change = ''; },
    get pull() { return pull; },
    get error() { return error; },
    viewed,
    readFailed,
    read,
    suspend,
    invalidate,
  };
}
