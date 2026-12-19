import { untrack } from 'svelte';
import type { ShellPorts } from '../../shell/context.js';
import type { Connection } from '../workbench/scope-sync.js';
import { abandonAttachmentBatchInBackground } from './api.js';
import { composerSlotKey } from './model.js';
import { IssueDraft, type ComposerDraftState, type ComposerSnapshot, type LocalCreateRequestId } from './types.js';

export function hasDraftWork(c: ComposerDraftState): boolean {
  return Boolean(c.prompt || c.title || c.body || c.labels.length || c.receipts.length ||
    c.uploadsPending || c.recoveries.length);
}

interface Editor {
  key: string;
  id: string;
  name: string;
  store: ReturnType<ShellPorts['drafts']['forConnection']>;
}

export function createComposerDrafts(
  shell: ShellPorts, state: ComposerDraftState, reset: () => void, unsafe: () => boolean,
) {
  const owner = shell.drafts;
  let active = $state.raw<Editor | null>(null);

  $effect(() => active?.store.watch('Issues', () => hasDraftWork(state)));
  $effect(() => {
    // Clearing a reopened, minimized draft also supersedes its parked snapshot.
    if (active && !hasDraftWork(state)) active.store.drop(active.key);
  });

  let pendingCreate: ComposerSnapshot['pendingCreate'] = null;

  // Compare only the final submission, so edits undone before retry don't retire an uncertain write.
  const localCreateRequestId: LocalCreateRequestId = (payload) => {
    if (!pendingCreate || JSON.stringify(pendingCreate.payload) !== JSON.stringify(payload)) {
      pendingCreate = { id: crypto.randomUUID(), payload };
    }
    return pendingCreate.id;
  };

  function save() {
    if (!active) return;
    const { store, key } = active;
    if (unsafe() || !hasDraftWork(state)) {
      store.drop(key);
      return;
    }
    store.put(key, new IssueDraft({
      prompt: state.prompt, title: state.title, body: state.body, labels: [...state.labels],
      open: state.creating, batch: state.batch, receipts: $state.snapshot(state.receipts), pendingCreate,
      uploads: $state.snapshot(state.uploads.filter((item) => item.state === 'uploaded')),
    }), 'Issues');
  }

  function restore(snapshot?: ComposerSnapshot) {
    reset();
    state.createError = '';
    state.prompt = snapshot?.prompt ?? '';
    state.title = snapshot?.title ?? '';
    state.body = snapshot?.body ?? '';
    state.labels = snapshot?.labels ?? [];
    state.receipts = snapshot?.receipts ?? [];
    state.uploads = snapshot?.uploads ?? [];
    state.batch = snapshot?.batch ?? crypto.randomUUID();
    pendingCreate = snapshot?.pendingCreate ?? null;
    state.connectionId = state.receipts.length && active ? active.id : '';
    state.recoveries = [];
    state.uploadsPending = 0;
    if (snapshot?.open) state.creating = true;
  }

  function switchTo(connection: Connection) {
    const key = composerSlotKey(connection);
    if (!key || key === active?.key || unsafe()) return;
    untrack(() => {
      // Snapshot the old editor before resetting its AI requests or changing its destination.
      save();
      const store = owner.forConnection(connection.id);
      active = { key, store, id: connection.id, name: connection.name };
      restore(store.read(key, (value): value is IssueDraft => value instanceof IssueDraft)?.data);
    });
  }

  function clear() {
    if (active) active.store.drop(active.key);
    active = null;
    restore();
    state.creating = false;
  }

  function revision() {
    return JSON.stringify([
      state.targetConnectionId, state.connectionId, state.batch, state.prompt, state.title, state.body,
      state.labels, state.receipts.map((item) => item.id), state.recoveries.map((item) => [item.id, item.effectId]),
    ]);
  }

  async function discard(signal: AbortSignal) {
    const editor = active;
    if (!editor || !state.creating || signal.aborted || state.uploadsPending || state.createBusy) return;
    const uploads = state.receipts.length > 0 || state.recoveries.length > 0;
    if (hasDraftWork(state)) {
      const reviewed = revision(), scope = shell.scope, access = shell.accessVersion;
      const confirmed = await shell.confirm?.({
        title: 'Discard draft?',
        message: `You’ll lose your unpublished work item for ${editor.name}. This can’t be undone.`,
        ...(uploads && { detail: 'The factory will request cleanup of uploaded screenshots. They may still be visible on the artifact branch.' }),
        cancelLabel: 'Keep editing', confirmLabel: 'Discard draft', tone: 'danger',
      });
      if (!confirmed || signal.aborted || shell.drafts !== owner || owner.forConnection(editor.id) !== editor.store) return;
      if (active !== editor || shell.scope !== scope || shell.accessVersion !== access || !state.creating ||
          state.uploadsPending || state.createBusy || revision() !== reviewed) {
        shell.notifyToast({ kind: 'error', message: 'The draft or repository changed. Review the draft before discarding it.' });
        return;
      }
    }
    if (uploads && state.connectionId === editor.id) {
      abandonAttachmentBatchInBackground(editor.id, state.batch, signal, () => shell.notifyToast({
        kind: 'error', message: 'Draft discarded, but screenshot cleanup was not confirmed. Check the artifact branch for uploaded screenshots.',
      }));
    }
    clear();
  }

  return { save, switchTo, discard, get editingKey() { return active?.key ?? null; }, clear, localCreateRequestId };
}
