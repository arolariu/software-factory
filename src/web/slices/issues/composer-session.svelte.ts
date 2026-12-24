import { onMount, tick, untrack } from 'svelte';
import { useShell } from '../../shell/context.js';
import { brainstormingPath, narrowed } from '../../shell/routing/routes.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { supportsBrainstorm } from './brainstorm-api.js';
import { createComposerDrafts, hasDraftWork } from './composer-drafts.svelte.js';
import { composerSlotKey } from './model.js';
import type { ComposerDraftState } from './types.js';

export function createComposerSession(view: {
  readonly composer: ComposerDraftState;
  readonly checked: readonly ConnectionItemDto[];
  readonly connections: readonly ConnectionItemDto[] | undefined;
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
  const preferred = (targets: ConnectionItemDto[]) => targets.find(c => c.id === composer.targetConnectionId) ?? targets[0];
  const createTargets = $derived(view.checked.filter(c => c.provider === 'github' || c.provider === 'local_git'));
  const connection = $derived(preferred(createTargets) ?? null);
  const composerKey = $derived(composerSlotKey(connection));
  const brainstormTargets = $derived(createTargets.filter(supportsBrainstorm));
  const unsafeToLeave = $derived(Boolean(composer.uploadsPending || composer.recoveries.length ||
    composer.createBusy || view.runStartBusy));
  const drafts = createComposerDrafts(shell, composer, view.resetTransientState, () => unsafeToLeave);
  const previous = shell.drafts.queues.read('issue-target', (value): value is string => typeof value === 'string');
  if (previous) {
    composer.targetConnectionId = previous;
    if (shell.drafts.queues.has('empty-issue-composer')) composer.creating = true;
    shell.drafts.queues.drop('empty-issue-composer');
    shell.drafts.queues.drop('issue-target');
  }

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

  function rememberComposer() {
    if (connection) shell.drafts.queues.put('issue-target', connection.id);
    if (composer.creating && !hasDraftWork(composer)) shell.drafts.queues.put('empty-issue-composer', true);
  }

  function browseBrainstorms() {
    rememberComposer();
    shell.navigate(narrowed(brainstormingPath, shell.scope));
  }

  function brainstormFromDraft() {
    if (!connection || !supportsBrainstorm(connection)) return;
    drafts.captureBrainstorm(connection);
    rememberComposer();
    const target = new URL(narrowed(brainstormingPath, shell.scope), location.origin);
    target.searchParams.set('new', '1');
    shell.navigate(target.pathname + target.search);
  }

  return {
    get connection() { return connection; },
    get createTargets() { return createTargets; },
    get brainstormTargets() { return brainstormTargets; },
    browseBrainstorms, brainstormFromDraft,
    get composerKey() { return composerKey; },
    get editingKey() { return drafts.editingKey; },
    get unsafeToLeave() { return unsafeToLeave; },
    get discarding() { return discarding; },
    toggle, clear: drafts.clear, discard, localCreateRequestId: drafts.localCreateRequestId,
  };
}
