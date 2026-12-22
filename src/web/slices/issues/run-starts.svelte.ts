import type { Context } from '@opentelemetry/api';
import { SvelteMap } from 'svelte/reactivity';
import { useShell, type ShellPorts } from '../../shell/context.js';
import { accessProblem } from '../../shell/http/client.js';
import { sameConnectionBinding, type Connection } from '../../shell/routing/scope.js';
import { runStartRefusal, runStartRetryHint } from '../runs/api.js';
import type { RunLaunchControl } from '../runs/types.js';
import { launchPendingIssueRun, runTracedPendingStart, UnavailableRunOffer } from './api.js';
import { issueRowId } from './model.js';
import type { IssueRow, PendingRunStart, RefusedRunStart, ScopedIssue } from './types.js';

type Attempt = PendingRunStart & {
  origin: 'publication' | 'row';
  starting: boolean;
  retryHint?: string | undefined;
  binding: ReturnType<ShellPorts['drafts']['forConnection']>;
};

type StartOwner = {
  readonly signal: AbortSignal;
  readonly signedOut?: boolean;
  markSignedOut?(): void;
  clearAccess?(error: unknown, connection: Connection): boolean;
};

export function checkedBinding(connections: readonly Connection[], target: Connection) {
  return connections.some(current => current.access === 'checked' && sameConnectionBinding(current, target));
}

/** Row lifetimes own reads, but only the page can retire a dispatched start. */
export function createIssueRunStarts(
  loader: StartOwner,
  recordRun?: (entry: ScopedIssue, runId: string, published: boolean) => void,
) {
  const shell = useShell(), owner = shell.drafts;
  const component = recordRun ? 'IssuesPage' : 'RunLaunch';
  const attempts = new SvelteMap<string, Attempt>();
  const refused = new SvelteMap<string, RefusedRunStart>();
  const receipts = new SvelteMap<string, Pick<Attempt, 'connection' | 'binding'> & { runId: string }>();
  const publications = $derived([...attempts.values()].filter(start => start.origin === 'publication'));
  const busy = $derived(publications.some(start => start.starting));
  const inScope = (target: Connection) => shell.scope === null || shell.scope === target.repoId;
  const shellChecked = (target: Connection) => shell.connections === undefined || checkedBinding(shell.connections ?? [], target);
  // A scope switch clears the displayed page while the next connection read is in flight.
  let bindings: readonly Connection[] = [];

  function current(connection: Connection) {
    return !loader.signal.aborted && !loader.signedOut && owner === shell.drafts &&
      checkedBinding(bindings, connection);
  }

  function checked(connection: Connection) {
    return current(connection) && shellChecked(connection);
  }

  function canStart(connection: Connection, issue: IssueRow) {
    if (!current(connection)) return false;
    if (shellChecked(connection)) return true;
    // A newer queue read cannot authorize a command against another shell binding.
    if (shell.connections?.some(repo => repo.id === connection.id && !sameConnectionBinding(repo, connection))) {
      refused.set(issueRowId(connection.id, issue.key), { connection, item: issue, reason: 'GENERATION_ADVANCED' });
    } else void shell.refreshSession?.();
    return false;
  }

  function retain(connections: readonly Connection[]) {
    bindings = connections;
    for (const [key, row] of refused) {
      if (!checkedBinding(connections, row.connection) ||
          (row.reason === 'GENERATION_ADVANCED' && shellChecked(row.connection))) refused.delete(key);
    }
    for (const records of [attempts, receipts]) {
      for (const [key, start] of records) {
        if (!checkedBinding(connections, start.connection) || start.binding !== owner.forConnection(start.connection.id)) records.delete(key);
      }
    }
  }

  async function send(command: PendingRunStart, origin: Attempt['origin'], ctx: Context, panel?: AbortSignal) {
    const { connection, issue } = command;
    const key = issueRowId(connection.id, issue.key);
    const binding = owner.forConnection(connection.id);
    const attempt: Attempt = { ...command, origin, starting: true, binding };
    const previousRefusal = refused.get(key);
    attempts.set(key, attempt);
    refused.delete(key);
    const retired = () => attempts.get(key) !== attempt || !checked(connection) || binding !== owner.forConnection(connection.id);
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
      runId = await launchPendingIssueRun(attempt, loader.signal, retired, ctx, detach);
      if (!runId || retired()) return;
    } catch (error) {
      if (retired() || loader.clearAccess?.(error, connection)) return;
      const reason = error instanceof UnavailableRunOffer ? error.reason : runStartRefusal(error, command.retry);
      if (!reason) attempts.set(key, { ...attempt, starting: false, retry: true, retryHint: runStartRetryHint(error) ?? attempt.retryHint });
      else if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut?.();
      else {
        refused.set(key, { connection, item: issue, reason });
        shell.refreshSummary?.();
      }
      throw error;
    } finally {
      detach();
      if (attempts.get(key) === attempt) attempts.delete(key);
    }
    if (recordRun) recordRun({ connection, item: issue }, runId, origin === 'publication');
    else receipts.set(key, { connection, binding, runId });
    if (origin === 'row' && inScope(connection)) {
      shell.showToast(`Run started · #${issue.key} ${issue.title}`, () => shell.navigate(`/runs/${encodeURIComponent(runId)}`));
    }
    shell.refreshSummary?.();
  }

  function retry(attempt: Attempt, panel?: AbortSignal) {
    const { connection, issue, origin } = attempt;
    if (panel?.aborted || attempt.starting || (origin === 'publication' && busy) || !inScope(connection) || !checked(connection) ||
      attempt.binding !== owner.forConnection(connection.id) || attempts.get(issueRowId(connection.id, issue.key)) !== attempt) return;
    void runTracedPendingStart(attempt, ctx => send(attempt, origin, ctx, panel), component);
  }

  function stateFor(key: string): RunLaunchControl['state'] {
    const attempt = attempts.get(key);
    return attempt?.starting ? 'starting' : attempt?.launch ? 'retry' : undefined;
  }

  function observeReceipts() {
    const before = new Map(receipts);
    return (connectionId: string, items: readonly { key: string }[]) => {
      for (const item of items) {
        const key = issueRowId(connectionId, item.key);
        // A read begun before the start completed cannot supersede its receipt.
        if (before.has(key) && receipts.get(key) === before.get(key)) receipts.delete(key);
      }
    };
  }

  function forRow({ connection, item: issue }: ScopedIssue, panel?: AbortSignal): RunLaunchControl | null {
    const key = issueRowId(connection.id, issue.key);
    const attempt = attempts.get(key);
    if (attempt?.origin === 'publication') return null;
    return {
      state: stateFor(key),
      retryHint: attempt?.retryHint,
      start(launch) {
        if (panel?.aborted || attempts.has(key) || receipts.has(key) || !inScope(connection) || !canStart(connection, issue)) return;
        const command = { connection, issue, launch, requestId: crypto.randomUUID(), retry: false };
        void runTracedPendingStart(command, ctx => send(command, 'row', ctx, panel), component);
      },
      retry() { if (attempt) retry(attempt, panel); },
    };
  }

  return {
    get busy() { return busy; },
    get pending() { return attempts.size > 0; },
    get publications() { return publications; },
    refused, receipts, observeReceipts, forRow, stateFor, retry, retain,
    clear() { bindings = []; attempts.clear(); refused.clear(); receipts.clear(); },
    async afterPublication(command: PendingRunStart, ctx: Context) {
      if (!busy && canStart(command.connection, command.issue)) await send(command, 'publication', ctx);
    },
  };
}
