import type { Context } from '@opentelemetry/api';
import { SvelteMap } from 'svelte/reactivity';
import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { useShell, type ShellPorts } from '../../shell/context.js';
import { accessProblem } from '../../shell/http/client.js';
import { currentAccessTarget } from '../../shell/routing/access.js';
import { sameConnectionBinding } from '../../shell/routing/scope.js';
import { runStartRefusal, runStartRetryHint } from '../runs/api.js';
import type { RunLaunchControl } from '../runs/types.js';
import { launchPendingIssueRun, runTracedPendingStart, UnavailableRunOffer } from './api.js';
import { issueRowId } from './model.js';
import type { PendingRunStart, RefusedRunStart, ScopedIssue } from './types.js';

type Attempt = PendingRunStart & {
  origin: 'publication' | 'row';
  starting: boolean;
  retryHint?: string | undefined;
  binding: ReturnType<ShellPorts['drafts']['forConnection']>;
};

type StartOwner = {
  readonly signal: AbortSignal;
  readonly signedOut: boolean;
  markSignedOut(): void;
};

type IssueQueue = {
  readonly access: AbortSignal | undefined;
  rowStarted(key: string): void;
  recordRun(entry: ScopedIssue, runId: string, published: boolean): void;
};

export function checkedBinding(connections: readonly ConnectionItemDto[], target: ConnectionItemDto) {
  const current = currentAccessTarget(target, connections);
  return current?.state === 'connected' && current.access === 'checked';
}

/** Row lifetimes own reads, but only the page can retire a dispatched start. */
export function createIssueRunStarts(loader: StartOwner, queue: IssueQueue) {
  const shell = useShell(), owner = shell.drafts;
  const attempts = new SvelteMap<string, Attempt>();
  const refused = new SvelteMap<string, RefusedRunStart & Pick<Attempt, 'binding'>>();
  const receipts = new SvelteMap<string, Pick<Attempt, 'connection' | 'binding'> & { runId: string }>();
  const publications = $derived([...attempts.values()].filter(start => start.origin === 'publication'));
  const busy = $derived(publications.some(start => start.starting));
  const inScope = (target: ConnectionItemDto) => shell.scope === null || shell.scope === target.repoId;
  const sameOwner = () => !loader.signal.aborted && !loader.signedOut && owner === shell.drafts;
  const bindingFor = (connection: ConnectionItemDto) => owner.forConnection(connection.id);
  const shellChecked = (target: ConnectionItemDto) => shell.connections === undefined || checkedBinding(shell.connections ?? [], target);
  // A scope switch clears the displayed page while the next connection read is in flight.
  let bindings: readonly ConnectionItemDto[] = [];

  function current(connection: ConnectionItemDto) {
    return sameOwner() && !!queue.access && checkedBinding(bindings, connection);
  }

  function checked(connection: ConnectionItemDto) {
    return current(connection) && shellChecked(connection);
  }

  function canStart(connection: ConnectionItemDto, issue: IssueRowDto) {
    if (!current(connection)) return false;
    if (shellChecked(connection)) return true;
    // A newer queue read cannot authorize a command against another shell binding.
    if (shell.connections?.some(repo => repo.id === connection.id && !sameConnectionBinding(repo, connection))) {
      refused.set(issueRowId(connection.id, issue.key), {
        connection, binding: bindingFor(connection), item: issue, reason: 'GENERATION_ADVANCED',
      });
    } else void shell.refreshSession?.();
    return false;
  }

  function retain(connections: readonly ConnectionItemDto[]) {
    bindings = connections;
    for (const records of [attempts, receipts, refused]) {
      for (const [key, start] of records) {
        if (!sameOwner() || !checkedBinding(connections, start.connection) || start.binding !== bindingFor(start.connection) ||
          ('reason' in start && start.reason === 'GENERATION_ADVANCED' && shellChecked(start.connection))) records.delete(key);
      }
    }
  }

  async function send(command: PendingRunStart, origin: Attempt['origin'], ctx: Context, panel = queue.access) {
    const { connection, issue } = command;
    const key = issueRowId(connection.id, issue.key);
    const binding = bindingFor(connection);
    const attempt: Attempt = { ...command, origin, starting: true, binding };
    const previousRefusal = refused.get(key);
    attempts.set(key, attempt);
    refused.delete(key);
    let dispatched = false;
    const retired = () => attempts.get(key) !== attempt || binding !== bindingFor(connection) ||
      !(dispatched ? sameOwner() && shellChecked(connection) : checked(connection));
    // Losing the panel or access observation can cancel a CSRF read, never a POST or an earlier attempt.
    const cancel = () => {
      if (attempts.get(key) !== attempt) return;
      if (command.retry) attempts.set(key, { ...attempt, starting: false });
      else attempts.delete(key);
      if (previousRefusal) refused.set(key, previousRefusal);
    };
    const detach = () => panel?.removeEventListener('abort', cancel);
    panel?.addEventListener('abort', cancel, { once: true });
    let runId: string | null;
    try {
      runId = await launchPendingIssueRun(attempt, loader.signal, retired, ctx, () => { dispatched = true; detach(); });
      if (!runId || retired()) return;
    } catch (error) {
      if (retired()) return;
      const reason = error instanceof UnavailableRunOffer ? error.reason : runStartRefusal(error, command.retry);
      if (!reason) attempts.set(key, { ...attempt, starting: false, retry: true, retryHint: runStartRetryHint(error) ?? attempt.retryHint });
      else if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut();
      else {
        refused.set(key, { connection, binding, item: issue, reason });
        shell.refreshSummary?.();
      }
      throw error;
    } finally {
      detach();
      if (attempts.get(key) === attempt) attempts.delete(key);
    }
    receipts.set(key, { connection, binding, runId });
    queue.recordRun({ connection, item: issue }, runId, origin === 'publication');
    if (origin === 'row' && inScope(connection) && checked(connection)) {
      shell.showToast(`Run started · #${issue.key} ${issue.title}`, () => shell.navigate(`/runs/${encodeURIComponent(runId)}`));
    }
    shell.refreshSummary?.();
  }

  function retry(attempt: Attempt, panel?: AbortSignal) {
    const { connection, issue, origin } = attempt;
    if (panel?.aborted || attempt.starting || (origin === 'publication' && busy) || !inScope(connection) || !checked(connection) ||
      attempt.binding !== bindingFor(connection) || attempts.get(issueRowId(connection.id, issue.key)) !== attempt) return;
    void runTracedPendingStart(attempt, ctx => send(attempt, origin, ctx, panel));
  }

  function stateFor(key: string): RunLaunchControl['state'] {
    const attempt = attempts.get(key);
    return attempt?.starting ? 'starting' : attempt?.launch ? 'retry' : undefined;
  }

  function observeReceipts() {
    const before = new Map(receipts);
    return (connectionId: string, issueKey: string) => {
      const key = issueRowId(connectionId, issueKey);
      // A read begun before the start completed cannot supersede its receipt.
      if (before.has(key) && receipts.get(key) === before.get(key)) receipts.delete(key);
    };
  }

  function withReceipt(row: ScopedIssue): ScopedIssue {
    const receipt = receipts.get(issueRowId(row.connection.id, row.item.key));
    if (!receipt || row.item.run || !sameConnectionBinding(receipt.connection, row.connection)) return row;
    return { ...row, item: { ...row.item, run: { runId: receipt.runId, relation: 'parent' } } };
  }

  function forRow({ connection, item: issue }: ScopedIssue, panel?: AbortSignal): RunLaunchControl | null {
    const key = issueRowId(connection.id, issue.key);
    const attempt = attempts.get(key);
    if (attempt?.origin === 'publication') return null;
    return {
      state: stateFor(key),
      retryHint: attempt?.retryHint,
      accessUnverified() {
        if (!current(connection) || attempts.has(key) || receipts.has(key)) return;
        refused.set(key, { connection, binding: bindingFor(connection), item: issue, reason: 'ACCESS_UNVERIFIED' });
      },
      start(launch) {
        if (panel?.aborted || attempts.has(key) || receipts.has(key) || !inScope(connection)) return;
        // Even a choice that needs a shell refresh supersedes the publication's older intent.
        queue.rowStarted(key);
        if (!canStart(connection, issue)) return;
        const command = { connection, issue, launch, requestId: crypto.randomUUID(), retry: false };
        void runTracedPendingStart(command, ctx => send(command, 'row', ctx, panel));
      },
      retry() { if (attempt) retry(attempt, panel); },
    };
  }

  return {
    get busy() { return busy; },
    get pending() { return attempts.size > 0; },
    get publications() { return publications; },
    refused, receipts, observeReceipts, withReceipt, forRow, stateFor, retry, retain, checked,
    clear() { bindings = []; attempts.clear(); refused.clear(); receipts.clear(); },
    async afterPublication(command: PendingRunStart, ctx: Context) {
      if (!busy && canStart(command.connection, command.issue)) await send(command, 'publication', ctx);
    },
  };
}
