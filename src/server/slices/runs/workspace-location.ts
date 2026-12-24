import { existsSync } from 'node:fs';
import { resolveWorkspacePath } from './runtimes/factory-managed/context.js';
import { isTerminal } from './states.js';
import type { RunStore } from './store/store.js';
import type { RunRecord, RunWorkspace } from './types.js';

/** Finds the folder on this computer where a run's agents work. Null for a run that GitHub manages. */
export function locateWorkspace(store: Pick<RunStore, 'workspace'>, workspacesRoot: string, run: RunRecord): RunWorkspace | null {
  if (run.workMode !== 'factory_managed') return null;
  if (run.syncMode === 'mirrored') return { reasonCode: 'WORKSPACE_ELSEWHERE' };
  const workspace = store.workspace(run.id);
  if (workspace?.state === 'cleaned' || (!workspace && isTerminal(run.state))) return { reasonCode: 'WORKSPACE_GONE' };
  if (!workspace || workspace.state === 'provisioning') return { reasonCode: 'WORKSPACE_NOT_READY' };
  const path = resolveWorkspacePath({ workspacesRoot }, workspace.workspacePath);
  return existsSync(path) ? { path } : { reasonCode: 'WORKSPACE_GONE' };
}