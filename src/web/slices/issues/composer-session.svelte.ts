import { untrack } from 'svelte';
import { useShell } from '../../shell/context.js';
import type { Connection } from '../workbench/scope-sync.js';
import { abandonAttachmentBatchInBackground } from './api.js';
import { composerSlotKey } from './model.js';
import { IssueDraft, type ComposerDraftState, type ComposerSnapshot } from './types.js';

export function createComposerSession(view: {
  readonly composer: ComposerDraftState;
  readonly connection: Connection | null;
  readonly signedOut: boolean;
  readonly runStartBusy: boolean;
  readonly signal: AbortSignal;
  resetTransientState(): void;
}) {
  const shell = useShell();
  let drafts: ReturnType<typeof shell.drafts.forConnection>;
  let editingKey = $state<string | null>(null);
  const composerKey = $derived(composerSlotKey(view.connection));
  const unsafeToLeave = $derived(Boolean(view.composer.uploadsPending || view.composer.recoveries.length ||
    view.composer.createBusy || view.runStartBusy));

  function capture() {
    const { prompt, title, body, labels, batch } = view.composer;
    return { seed: { prompt, title, body, labels: [...labels] }, batch };
  }

  function drop() {
    if (editingKey) drafts.drop(editingKey);
  }

  function save() {
    if (!editingKey) return;
    const { prompt, title, body, labels, receipts, creating, batch } = view.composer;
    if (unsafeToLeave || !(prompt || title || body || labels.length || receipts.length)) return drop();
    drafts.put(editingKey, new IssueDraft({
      prompt, title, body, labels: [...labels], open: creating, batch, receipts: $state.snapshot(receipts),
    }));
  }

  function restore(snapshot?: ComposerSnapshot) {
    const { composer } = view;
    view.resetTransientState();
    composer.createError = '';
    composer.prompt = snapshot?.prompt ?? '';
    composer.title = snapshot?.title ?? '';
    composer.body = snapshot?.body ?? '';
    composer.labels = snapshot?.labels ?? [];
    composer.receipts = snapshot?.receipts ?? [];
    composer.batch = snapshot?.batch ?? crypto.randomUUID();
    composer.connectionId = composer.receipts.length && view.connection ? view.connection.id : '';
    if (snapshot?.open) composer.creating = true;
  }

  $effect.pre(() => {
    if (view.signedOut) {
      drop();
      editingKey = null;
      untrack(() => restore());
      return;
    }
    const key = composerKey, connection = view.connection;
    if (!connection || !key || key === editingKey || unsafeToLeave) return;
    untrack(() => {
      save();
      editingKey = key;
      drafts = shell.drafts.forConnection(connection.id);
      restore(drafts.read(key, (value): value is IssueDraft => value instanceof IssueDraft)?.data);
    });
  });

  function discard() {
    drop();
    const { composer } = view;
    if (composer.connectionId && (composer.receipts.length || composer.recoveries.length)) {
      const { connectionId, batch } = composer;
      composer.recoveries = [];
      abandonAttachmentBatchInBackground(connectionId, batch, view.signal, () => shell.notifyToast({
        kind: 'error', message: 'Draft discarded, but screenshot cleanup was not confirmed. Check the artifact branch for uploaded screenshots.',
      }));
    }
    restore();
    composer.creating = false;
  }

  function discardIfUnchanged(connection: Connection, origin: ReturnType<typeof capture>) {
    if (editingKey !== composerSlotKey(connection) || unsafeToLeave || view.composer.receipts.length) return;
    const current = capture();
    if (origin.batch === current.batch && JSON.stringify(origin.seed) === JSON.stringify(current.seed)) discard();
  }

  return {
    get composerKey() { return composerKey; },
    get editingKey() { return editingKey; },
    get unsafeToLeave() { return unsafeToLeave; },
    capture, save, drop, discard, discardIfUnchanged,
  };
}
