import type { Requester } from '../../../shared/core/types.js';
import { runPendingItems } from './control-room.js';
import type { RunReadsDeps } from './reads.js';
import type { RunDesktopReads, RunRecord } from './types.js';
import { locateWorkspace } from './workspace-location.js';

const headline = ({ id, connectionId, workItemKey, title }: RunRecord) => ({ runId: id, connectionId, workItemKey, title });

/** Builds the reads behind the desktop app's tray, badge and notifications. */
export function createRunDesktopReads(
  { store, access, workspacesRoot }: Pick<RunReadsDeps, 'store' | 'access'> & { workspacesRoot: string },
): RunDesktopReads {
  // The run page's rule. The pulse hides unverified runs too, but then notifications would come and go with each recheck.
  const visible = (run: RunRecord, requester: Requester) => access(run.connectionId, requester) !== 'denied';

  return {
    active(requester) {
      return store.runs(requester.id, { active: true }).filter((run) => visible(run, requester)).map((run) => {
        const [first] = runPendingItems(run, store.revisions(run.id), store.pieces(run.id), store.sessions(run.id));
        return {
          ...headline(run),
          pending: first ? { id: first.id, decision: first.kind === 'decision', label: first.label, since: first.since } : null,
        };
      });
    },
    known: store.known,
    addedSince: (requester, known) => store.addedSince(requester.id, known),
    ended(runId) {
      const run = store.run(runId);
      if (run?.state !== 'completed' && run?.state !== 'failed') return null;
      if (!visible(run, { id: run.requesterId })) return null;
      // A run has no end time of its own. Ending is its last change.
      return {
        ...headline(run), outcome: run.state === 'failed' ? 'failed' : 'finished', endedAt: new Date(run.updatedAt).toISOString(),
      };
    },
    localSessions: () => store.activeLocalTurns().length,
    workspace(requester, runId) {
      const run = store.run(runId);
      if (run?.requesterId !== requester.id || !visible(run, requester)) return null;
      return locateWorkspace(store, workspacesRoot, run);
    },
  };
}
