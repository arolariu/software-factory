import type { Context } from '@opentelemetry/api';
import { SvelteMap } from 'svelte/reactivity';
import { useShell, type ShellPorts } from '../../shell/context.js';
import { accessProblem } from '../../shell/http/client.js';
import { sameConnectionBinding, type Connection } from '../../shell/routing/scope.js';
import { runStartRefusal } from '../runs/api.js';
import type { RunLaunchControl } from '../runs/types.js';
import { launchPendingIssueRun, runTracedPendingStart, UnavailableRunOffer } from './api.js';
import { issueRowId } from './model.js';
import type { PendingRunStart, RefusedRunStart, ScopedIssue } from './types.js';

type Attempt = PendingRunStart & {
  origin: 'publication' | 'row';
  starting: boolean;
  binding: ReturnType<ShellPorts['drafts']['forConnection']>;
};

export function checkedBinding(connections: readonly Connection[], target: Connection) {
  return connections.some(current => current.access === 'checked' && sameConnectionBinding(current, target));
}

/** Row lifetimes own reads, but only the page can retire a dispatched start. */
export function createIssueRunStarts(
  loader: { readonly signal: AbortSignal; readonly signedOut: boolean; markSignedOut(): void },
  recordRun: (entry: ScopedIssue, runId: string, published: boolean) => void,
) {
  const shell = useShell(), owner = shell.drafts;
  const attempts = new SvelteMap<string, Attempt>();
  const refused = new SvelteMap<string, RefusedRunStart>();
  const publications = $derived([...attempts.values()].filter(start => start.origin === 'publication'));
  const busy = $derived(publications.some(start => start.starting));
  const inScope = (target: Connection) => shell.scope === null || shell.scope === target.repoId;
  // A scope switch clears the displayed page while the next connection read is in flight.
  let bindings: readonly Connection[] = [];

  function checked(connection: Connection) {
    return !loader.signal.aborted && !loader.signedOut && owner === shell.drafts &&
      checkedBinding(bindings, connection) &&
      (shell.connections === undefined || checkedBinding(shell.connections ?? [], connection));
  }

  function retain(connections: readonly Connection[]) {
    bindings = connections;
    for (const [key, row] of refused) if (!checkedBinding(connections, row.connection)) refused.delete(key);
    for (const [key, start] of attempts) {
      if (!checkedBinding(connections, start.connection) || start.binding !== owner.forConnection(start.connection.id)) attempts.delete(key);
    }
  }

  async function send(command: PendingRunStart, origin: Attempt['origin'], ctx: Context) {
    const { connection, issue } = command;
    const key = issueRowId(connection.id, issue.key);
    const binding = owner.forConnection(connection.id);
    const attempt = { ...command, origin, starting: true, binding };
    attempts.set(key, attempt);
    refused.delete(key);
    const retired = () => attempts.get(key) !== attempt || !checked(connection) || binding !== owner.forConnection(connection.id);
    let runId: string | null;
    try {
      runId = await launchPendingIssueRun(attempt, loader.signal, retired, ctx);
      if (!runId || retired()) return;
    } catch (error) {
      if (retired()) return;
      const reason = error instanceof UnavailableRunOffer ? error.reason : runStartRefusal(error);
      if (!reason) attempts.set(key, { ...attempt, starting: false, retry: true });
      else if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut();
      else {
        refused.set(key, { connection, item: issue, reason });
        shell.refreshSummary?.();
      }
      throw error;
    } finally {
      if (attempts.get(key) === attempt) attempts.delete(key);
    }
    recordRun({ connection, item: issue }, runId, origin === 'publication');
    if (origin === 'row' && inScope(connection)) {
      shell.showToast(`Run started · #${issue.key} ${issue.title}`, () => shell.navigate(`/runs/${encodeURIComponent(runId)}`));
    }
    shell.refreshSummary?.();
  }

  function retry(attempt: Attempt) {
    const { connection, issue, origin } = attempt;
    if (attempt.starting || (origin === 'publication' && busy) || !inScope(connection) || !checked(connection) ||
      attempt.binding !== owner.forConnection(connection.id) || attempts.get(issueRowId(connection.id, issue.key)) !== attempt) return;
    void runTracedPendingStart(attempt, ctx => send(attempt, origin, ctx));
  }

  function forRow({ connection, item: issue }: ScopedIssue): RunLaunchControl | null {
    const key = issueRowId(connection.id, issue.key);
    const attempt = attempts.get(key);
    if (attempt?.origin === 'publication') return null;
    return {
      state: attempt ? attempt.starting ? 'starting' : 'retry' : undefined,
      start(launch) {
        if (attempts.has(key) || !inScope(connection) || !checked(connection)) return;
        const command = { connection, issue, launch, requestId: crypto.randomUUID(), retry: false };
        void runTracedPendingStart(command, ctx => send(command, 'row', ctx));
      },
      retry() { if (attempt) retry(attempt); },
    };
  }

  return {
    get busy() { return busy; },
    get pending() { return attempts.size > 0; },
    get publications() { return publications; },
    refused, forRow, retry, retain,
    clear() { bindings = []; attempts.clear(); refused.clear(); },
    async afterPublication(command: PendingRunStart, ctx: Context) {
      if (!busy && checked(command.connection)) await send(command, 'publication', ctx);
    },
  };
}
