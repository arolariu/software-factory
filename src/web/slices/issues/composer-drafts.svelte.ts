import { untrack } from 'svelte';
import type { StartBrainstormDto } from '../../../shared/slices/issues/brainstorm.js';
import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import type { ShellPorts } from '../../shell/context.js';
import { sameConnectionBinding } from '../../shell/routing/scope.js';
import { abandonAttachmentBatchInBackground } from './api.js';
import { composerDraftFields, composerSlotKey } from './model.js';
import { IssueDraft, type ComposerDraftState, type ComposerSnapshot, type CreatedIssue, type LocalCreateRequestId, type ScopedIssue } from './types.js';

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

const isIssueDraft = (value: unknown): value is IssueDraft => value instanceof IssueDraft;

function brainstormSnapshot({ prompt, title, body, labels, batch }: ComposerDraftState | ComposerSnapshot) {
  return { seed: { prompt, title, body, labels: [...labels] }, batch };
}

export class BrainstormOrigin {
  readonly connection: ConnectionItemDto;
  readonly seed: ReturnType<typeof brainstormSnapshot>['seed'];
  readonly started: (id: string) => void;

  constructor(connection: ConnectionItemDto, state: ComposerDraftState, origins: Map<string, string>) {
    const origin = brainstormSnapshot(state);
    this.connection = connection;
    this.seed = origin.seed;
    this.started = id => origins.set(id, JSON.stringify(origin));
  }
}

class PendingStart {
  readonly input: StartBrainstormDto;
  readonly origin: BrainstormOrigin | undefined;

  constructor(input: StartBrainstormDto, origin: BrainstormOrigin | undefined) {
    this.input = input;
    this.origin = origin;
  }
}

export function brainstormStarts(shell: ShellPorts, connection: ConnectionItemDto) {
  const store = shell.drafts.forConnection(connection.id);
  const key = `brainstorm-start:${composerSlotKey(connection)}`;
  const read = () => store.read(key, (v): v is PendingStart => v instanceof PendingStart);
  return {
    pending: () => read()?.input,
    /** Whether the draft is still the one that the pending start came from. */
    isFrom: (origin: BrainstormOrigin | undefined) => JSON.stringify(read()?.origin?.seed) === JSON.stringify(origin?.seed),
    save(input: StartBrainstormDto, origin: BrainstormOrigin | undefined) {
      store.put(key, new PendingStart(input, origin), 'Issues');
    },
    settle(requestId: string, boardId?: string) {
      const attempt = read();
      if (attempt?.input.requestId !== requestId) return;
      if (boardId) attempt.origin?.started(boardId);
      store.drop(key);
    },
  };
}

class PublishedIssues extends Map<string, CreatedIssue> {}
const isPublished = (v: unknown): v is PublishedIssues => v instanceof PublishedIssues;

export function rememberPublication(shell: ShellPorts, connection: ConnectionItemDto, detail: IssueDetailDto) {
  const store = shell.drafts.forConnection(connection.id);
  const key = `brainstorm-created:${composerSlotKey(connection)}`;
  const rows = store.read(key, isPublished) ?? new PublishedIssues();
  rows.set(detail.issue.key, { connection, item: detail.issue, description: detail.description });
  store.put(key, rows);
}

export function pendingPublications(shell: ShellPorts, checked: readonly ConnectionItemDto[], snapshot: readonly ScopedIssue[]) {
  return checked.flatMap(connection => {
    const store = shell.drafts.forConnection(connection.id);
    const key = `brainstorm-created:${composerSlotKey(connection)}`;
    const rows = store.read(key, isPublished);
    if (!rows) return [];
    for (const row of snapshot) {
      if (sameConnectionBinding(row.connection, connection)) rows.delete(row.item.key);
    }
    if (!rows.size) store.drop(key);
    return [...rows.values()];
  });
}

export function retirePublishedDraft(shell: ShellPorts, connection: ConnectionItemDto, boardId: string) {
  const key = composerSlotKey(connection);
  if (!key) return;
  const store = shell.drafts.forConnection(connection.id);
  const saved = store.read(key, isIssueDraft)?.data;
  const origin = saved?.brainstormOrigins.get(boardId);
  if (!saved || !origin) return;
  saved.brainstormOrigins.delete(boardId);
  // A board receipt cannot confirm a separate pending Classic Git submission.
  if (!saved.pendingCreate && !saved.receipts.length && origin === JSON.stringify(brainstormSnapshot(saved))) {
    store.drop(key);
  }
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
  let brainstormOrigins = new Map<string, string>();

  function captureBrainstorm(connection: ConnectionItemDto) {
    owner.queues.put('brainstorm-origin', new BrainstormOrigin(connection, state, brainstormOrigins));
  }

  // Compare only the final submission, so edits undone before retry don't retire an uncertain write.
  const localCreateRequestId: LocalCreateRequestId = (payload) => {
    const key = active && `factory.publication:${active.key}`;
    if (!pendingCreate || JSON.stringify(pendingCreate.payload) !== JSON.stringify(payload)) {
      const previous = key && !pendingCreate ? sessionStorage.getItem(key) : null;
      pendingCreate = { id: previous ?? crypto.randomUUID(), payload };
      if (key) sessionStorage.setItem(key, pendingCreate.id);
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
      open: state.creating, batch: state.batch, receipts: $state.snapshot(state.receipts), pendingCreate, brainstormOrigins,
      uploads: $state.snapshot(state.uploads.filter((item) => item.state === 'uploaded')),
    }), 'Issues');
  }

  function restore(snapshot?: ComposerSnapshot) {
    reset();
    Object.assign(state, composerDraftFields(snapshot, active?.id));
    pendingCreate = snapshot?.pendingCreate ?? null;
    brainstormOrigins = snapshot?.brainstormOrigins ?? new Map();
    state.recoveries = [];
    state.uploadsPending = 0;
    if (snapshot?.open) state.creating = true;
  }

  function switchTo(connection: ConnectionItemDto) {
    const key = composerSlotKey(connection);
    if (!key || key === active?.key || unsafe()) return;
    untrack(() => {
      // Snapshot the old editor before resetting its AI requests or changing its destination.
      save();
      const store = owner.forConnection(connection.id);
      active = { key, store, id: connection.id, name: connection.name };
      restore(store.read(key, isIssueDraft)?.data);
    });
  }

  function clear() {
    if (active) sessionStorage.removeItem(`factory.publication:${active.key}`);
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

  return {
    save, switchTo, discard, get editingKey() { return active?.key ?? null; }, clear, localCreateRequestId,
    captureBrainstorm,
  };
}
