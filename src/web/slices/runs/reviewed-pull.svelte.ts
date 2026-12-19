import { requestVersion } from '../../shell/http/client.js';
import { readRunPull } from './api.js';
import type { LivePull, RunDetail } from './types.js';

export function createReviewedPull(
  runId: string,
  changed: (before: LivePull | null, after: LivePull | null, detail: RunDetail) => void,
) {
  const reads = requestVersion();
  let request: AbortController | undefined;
  let source: RunDetail | undefined;
  let pull = $state.raw<LivePull | null>(null);
  let error = $state('');
  let change = $state('');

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

  function invalidate() {
    reads.next();
    request?.abort();
    replace(null);
    source = undefined;
  }

  async function read(detail: RunDetail, signal: AbortSignal) {
    if (signal.aborted) return;
    const previous = source;
    source = detail;
    if (!detail.pull) return invalidate();
    if (pull && (pull.number !== detail.pull.number || previous?.ownership?.epoch !== detail.ownership?.epoch ||
      previous?.meta?.connectionId !== detail.meta?.connectionId)) replace(null);

    const ticket = reads.next();
    request?.abort();
    request = new AbortController();
    const combined = AbortSignal.any([signal, request.signal]);
    let next: LivePull | null = null;
    let message = '';
    try {
      const { pull: candidate } = await readRunPull(runId, combined);
      if (candidate?.headSha && candidate.number === detail.pull.number) next = candidate;
    } catch {
      message = 'Live pull request details are temporarily unavailable.';
    }
    if (reads.current(ticket) && !signal.aborted) replace(next, message);
  }

  return {
    get change() { return change; },
    acknowledge() { change = ''; },
    get pull() { return pull; },
    get error() { return error; },
    read,
    invalidate,
  };
}
