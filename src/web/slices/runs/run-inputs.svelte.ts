import { onMount, untrack } from 'svelte';
import type { ShellPorts } from '../../shell/context.js';
import { isRunTerminal, type RunDetail } from './control-room-client.js';
import { RunDraft } from './model.js';

function conflictKey(detail: RunDetail) {
  const owner = detail.ownership ?? detail.run.ownership;
  const latest = detail.conflictAttempts?.toSorted((a, b) => b.attempt - a.attempt)[0];
  const stage = detail.conflictStage;
  return JSON.stringify([detail.meta?.connectionId, detail.meta?.repoId, detail.run.runId, detail.pull?.number,
    owner?.syncMode, owner?.deviceId, owner?.epoch, stage?.attempts, latest?.attempt,
    stage?.expectedBaseSha, stage?.expectedHeadSha, latest?.expectedBaseSha, latest?.expectedHeadSha]);
}

export function createRunInputs(shell: ShellPorts, runId: string, current: () => RunDetail | null) {
  const key = `run-feedback:${runId}`;
  const detail = $derived(current());
  const connection = $derived(detail?.meta?.connectionId);
  const store = $derived(connection ? shell.drafts.forConnection(connection) : null);
  const empty = (): RunDraft['fields'] => ({ feedback: '', answers: {}, pieces: {}, reviews: {}, planning: '', visual: '' });
  let fields = $state(empty());
  let requesting = $state(false);
  let revision = $state<number>();
  let retiredFeedback = $state.raw<{ from: number; to: number | null } | null>(null);
  const draft = $derived(new RunDraft(revision, fields));
  const dirty = $derived(!!draft.unsentText || !!fields.conflict?.pending);

  $effect.pre(() => {
    const owner = store;
    // A late account read can enable persistence, but must not overwrite active typing.
    const saved = untrack(() => owner?.read(key, (value): value is RunDraft => value instanceof RunDraft));
    revision = saved?.revision;
    retiredFeedback = null;
    fields = saved?.fields ?? empty();
    requesting = !!saved?.fields.feedback;
  });

  $effect.pre(() => {
    const next = detail;
    if (!next) return;
    const pending = next.pendingItems ?? [];
    untrack(() => {
      if (next.run.runId !== runId || (next.ownership ?? next.run.ownership)?.syncMode === 'mirrored') {
        retiredFeedback = null;
        fields = empty();
        requesting = false;
        return;
      }
      if (isRunTerminal(next.run.state) || revision !== next.plan?.revision || !pending.some((item) => item.type === 'plan_approval') ||
          !next.actions.requestChanges.available) {
        if (fields.feedback && revision !== undefined) {
          retiredFeedback = { from: revision, to: next.plan && next.plan.revision !== revision ? next.plan.revision : null };
        }
        requesting = false;
        fields.feedback = '';
      }
      revision = next.plan?.revision;
      if (isRunTerminal(next.run.state)) { fields = empty(); return; }
      if (!pending.some((item) => item.type === 'retry_planning')) fields.planning = '';
      if (!pending.some((item) => item.id === 'visual-evidence')) fields.visual = '';
      for (const id of Object.keys(fields.answers)) {
        if (!next.byocQuestions?.some((q) => q.id === id && q.state === 'open')) delete fields.answers[id];
      }
      for (const id of Object.keys(fields.pieces)) {
        if (!pending.some((item) => item.type === 'retry_piece' && item.pieceId === id)) delete fields.pieces[id];
      }
      for (const id of Object.keys(fields.reviews)) {
        if (!pending.some((item) => item.type === 'retry_review' && item.pieceId === id)) delete fields.reviews[id];
      }
      const attempt = conflictKey(next);
      if (fields.conflict?.key !== attempt) delete fields.conflict;
      if (next.run.state === 'needs_attention' && next.attention?.code.startsWith('CONFLICT_') &&
          next.pull && next.actions.retryConflicts?.available) {
        fields.conflict ??= { key: attempt, guidance: '', pending: null };
      } else if (!fields.conflict?.pending) delete fields.conflict;
    });
  });

  function persist() {
    if (dirty) store?.put(key, new RunDraft(revision, $state.snapshot(fields)), 'Runs');
    else store?.drop(key);
  }
  $effect(persist);
  function clear() {
    const command = fields.conflict?.pending ? fields.conflict : undefined;
    fields = empty();
    if (command) fields.conflict = command;
    requesting = false;
    persist();
    shell.pulse?.dismissAuthRescue();
  }
  onMount(() => shell.guardLeave?.(() => dirty && (fields.conflict?.pending
    ? 'An unconfirmed conflict request will be kept for the same attempt.'
    : fields.conflict?.guidance ? 'unsent conflict instructions' : 'unsent run feedback or question answer'), clear));

  return {
    get fields() { return fields; },
    get requesting() { return requesting; },
    set requesting(value: boolean) { requesting = value; if (value) retiredFeedback = null; },
    get retiredFeedback() { return retiredFeedback; },
    get guidance() { return fields.conflict?.guidance ?? ''; },
    set guidance(value: string) { if (fields.conflict && !fields.conflict.pending) fields.conflict.guidance = value; },
    get dirty() { return dirty; },
    get unsentText() { return draft.unsentText; },
    clear,
  };
}
