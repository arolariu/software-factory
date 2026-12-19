import { onMount, tick, untrack } from 'svelte';
import { useShell } from '../../shell/context.js';
import type { Connection } from '../workbench/scope-sync.js';
import { supportsBrainstorm } from './brainstorm-api.js';
import { createComposerDrafts } from './composer-drafts.svelte.js';
import { composerSlotKey } from './model.js';
import type { ComposerDraftState } from './types.js';

export function createComposerSession(view: {
  readonly composer: ComposerDraftState;
  readonly checked: readonly Connection[];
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
  const preferred = (targets: Connection[]) => targets.find(c => c.id === composer.targetConnectionId) ?? targets[0];
  const createTargets = $derived(view.checked.filter(c => c.provider === 'github' || c.provider === 'local_git'));
  const connection = $derived(preferred(createTargets) ?? null);
  const composerKey = $derived(composerSlotKey(connection));
  const brainstormTargets = $derived(createTargets.filter(supportsBrainstorm));
  const unsafeToLeave = $derived(Boolean(composer.uploadsPending || composer.recoveries.length ||
    composer.createBusy || view.runStartBusy));
  const drafts = createComposerDrafts(shell, composer, view.resetTransientState, () => unsafeToLeave);
  let brainstorm = $state.raw<{ connection: Connection; origin?: ReturnType<typeof drafts.captureBrainstorm> }>();

  $effect.pre(() => {
    if (view.signedOut) {
      untrack(drafts.clear);
      return;
    }
    const key = drafts.editingKey;
    if (key && view.connections && !view.connections.some(c => c.access === 'checked' && composerSlotKey(c) === key)) {
      untrack(drafts.clear);
    }
    if (connection) drafts.switchTo(connection);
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

  function browseBrainstorms(target = preferred(brainstormTargets)) {
    if (target) brainstorm = { connection: target };
  }

  function brainstormFromDraft() {
    if (connection && supportsBrainstorm(connection)) brainstorm = { connection, origin: drafts.captureBrainstorm() };
  }

  return {
    get connection() { return connection; },
    get createTargets() { return createTargets; },
    get brainstormTargets() { return brainstormTargets; },
    get brainstorm() { return brainstorm; },
    closeBrainstorm() { brainstorm = undefined; },
    browseBrainstorms, brainstormFromDraft, discardIfUnchanged: drafts.discardIfUnchanged,
    get composerKey() { return composerKey; },
    get editingKey() { return drafts.editingKey; },
    get unsafeToLeave() { return unsafeToLeave; },
    get discarding() { return discarding; },
    toggle, clear: drafts.clear, discard, localCreateRequestId: drafts.localCreateRequestId,
  };
}
