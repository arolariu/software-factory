import { onMount, tick, untrack } from 'svelte';
import { useShell } from '../../shell/context.js';
import type { Connection } from '../workbench/scope-sync.js';
import { createComposerDrafts } from './composer-drafts.svelte.js';
import { composerSlotKey } from './model.js';
import type { ComposerDraftState } from './types.js';

export function createComposerSession(view: {
  readonly composer: ComposerDraftState;
  readonly connection: Connection | null;
  readonly connections: readonly Connection[] | undefined;
  readonly signedOut: boolean;
  readonly runStartBusy: boolean;
  readonly hasPendingStarts: boolean;
  readonly signal: AbortSignal;
  readonly toggleButton: HTMLButtonElement | undefined;
  resetTransientState(): void;
  clearAiRequest(): void;
}) {
  const shell = useShell();
  const composer = untrack(() => view.composer);
  let discarding = $state(false);
  const composerKey = $derived(composerSlotKey(view.connection));
  const unsafeToLeave = $derived(Boolean(composer.uploadsPending || composer.recoveries.length ||
    composer.createBusy || view.runStartBusy));
  const drafts = createComposerDrafts(shell, composer, view.resetTransientState, () => unsafeToLeave);

  $effect.pre(() => {
    if (view.signedOut) {
      untrack(drafts.clear);
      return;
    }
    const key = drafts.editingKey;
    if (key && view.connections && !view.connections.some(c => c.access === 'checked' && composerSlotKey(c) === key)) {
      untrack(drafts.clear);
    }
    if (view.connection) drafts.switchTo(view.connection);
  });

  onMount(() => {
    const release = shell.guardLeave?.(() => composer.recoveries.length || composer.uploadsPending
      ? 'Stay to recheck screenshots. Leaving discards local recovery and cannot undo an upload already sent to the repository.'
      : unsafeToLeave || view.hasPendingStarts);
    return () => { release?.(); drafts.save(); view.clearAiRequest(); };
  });

  function toggle() {
    composer.creating = !composer.creating;
    if (!composer.creating) {
      drafts.save();
      view.clearAiRequest();
    }
    composer.createError = '';
  }

  async function discard(trigger: HTMLButtonElement) {
    if (discarding) return;
    discarding = true;
    try { await drafts.discard(view.signal); }
    finally {
      discarding = false;
      await tick();
      if (!view.signal.aborted && document.activeElement === document.body) {
        (composer.creating ? trigger : view.toggleButton)?.focus();
      }
    }
  }

  function capture() {
    const { prompt, title, body, labels, batch } = composer;
    return { seed: { prompt, title, body, labels: [...labels] }, batch };
  }

  function discardIfUnchanged(connection: Connection, origin: ReturnType<typeof capture>) {
    if (drafts.editingKey !== composerSlotKey(connection) || unsafeToLeave || composer.receipts.length) return;
    const current = capture();
    if (origin.batch === current.batch && JSON.stringify(origin.seed) === JSON.stringify(current.seed)) drafts.clear();
  }

  return {
    get composerKey() { return composerKey; },
    get editingKey() { return drafts.editingKey; },
    get unsafeToLeave() { return unsafeToLeave; },
    get discarding() { return discarding; },
    capture, toggle, clear: drafts.clear, discard, discardIfUnchanged, localCreateRequestId: drafts.localCreateRequestId,
  };
}
