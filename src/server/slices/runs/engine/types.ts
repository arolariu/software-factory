import type { ActivityIngestPort } from '../activity/types.js';
import type { EffectsRunner } from '../effects-runner.js';
import type { FiledPieceIssue, Phase, PhaseContext, WorkModeStrategy } from '../phase.js';
import type { ByocPhaseContext, ByocRuntimePort } from '../runtimes/byoc/context.js';
import type { LocalPhaseContext } from '../runtimes/factory-managed/context.js';
import type { LocalSessionSupervisor } from '../runtimes/factory-managed/sessions/supervisor.js';
import type { VisualEvidenceUploader } from '../runtimes/factory-managed/visual-evidence.js';
import type { GitWorkspacePort } from '../runtimes/factory-managed/workspace/workspace.js';
import type { RunEffects } from '../store/run-effects.js';
import type { RunStore } from '../store/store.js';
import type { MergeMethod, RunAccess, RunRecord, RunState, WorkMode } from '../types.js';

/** Factory-managed local runtime dependencies injected into {@link createRunEngine}. */
export interface LocalEngineDeps {
  workspace: GitWorkspacePort;
  supervisor: LocalSessionSupervisor;
  workspacesRoot: string;
  visualUploader?: VisualEvidenceUploader | null;
}

/** BYOC runner runtime dependencies injected into {@link createRunEngine}. */
export interface ByocEngineDeps {
  byoc: ByocRuntimePort;
  instructionPin: ByocPhaseContext['instructionPin'];
  onTerminal?: (runId: string) => void;
  timeoutSecs?: number;
}

/** Input payload for `engine.mergeRun(...)`. */
export interface MergeRunInput {
  requestId: string;
  method: MergeMethod;
  expectedHeadSha: string;
  expectedBaseSha?: string;
  expectedEpoch?: number;
}

/** Result returned by `engine.mergeRun(...)`. */
export interface MergeRunResult {
  status: 'merged' | 'uncertain';
}

export type PhaseName = 'githubPlanning' | 'githubPieces' | 'githubConflicts' | 'githubWatch';
export type LocalPhaseName =
  | 'factoryPlanning'
  | 'factoryWatch'
  | 'factoryPieces'
  | 'factoryConflicts'
  | 'recoverFactoryVisual';
export type LocalPhase = (ctx: LocalPhaseContext) => Promise<void>;
export type ByocPhaseName = 'byocPlanning' | 'byocWatch' | 'byocPieces' | 'byocConflicts';
export type ByocPhase = (ctx: ByocPhaseContext) => Promise<void>;

/** Opened phase contexts and settlement status returned when opening provider grants for a run. */
export interface OpenedRunContext {
  ctx: PhaseContext;
  localCtx?: LocalPhaseContext;
  byocCtx?: ByocPhaseContext;
  settled: boolean;
}

/** Snapshot fingerprint diffed before and after an engine tick to classify milestone vs routine changes. */
export interface RunChangeFingerprint {
  state: RunState;
  snapshotVersion: number;
  milestone: string;
  routine: string;
}

/** Pre-tick activity finalization cursor. */
export interface EngineActivityCursor {
  wasFinalized: boolean;
}

/** Retry state for post-terminal GitHub task-observation draining. */
export interface FinalizationRetryState {
  attempts: number;
  backoffOffset: number;
  nextAttemptAt: number;
  startedAt: number;
}

/** Complete dependency bag accepted by `createRunEngine`. */
export interface RunEngineDeps {
  store: RunStore;
  effects: RunEffects;
  access: RunAccess;
  workModes?: (mode: WorkMode) => WorkModeStrategy;
  offered?: (run: RunRecord) => boolean;
  currentBinding?: (run: RunRecord) => boolean;
  visualEvidenceEnabled?: () => boolean;
  activityIngest?: ActivityIngestPort;
  local?: LocalEngineDeps;
  byoc?: ByocEngineDeps;
  onRunChanged?: (
    runId: string,
    change: { urgent: boolean; stateChanged: boolean; versionBumped?: boolean },
  ) => void;
  onPieceIssueFiled?: (run: RunRecord, issue: FiledPieceIssue) => void;
  verifyOwnershipBeforeWrite?: (
    run: RunRecord,
    signal?: AbortSignal,
    requireFresh?: boolean,
  ) => Promise<'owned' | 'stepped_down' | 'unverified'>;
  requestKey?: Uint8Array;
  now?: () => number;
  newId?: () => string;
  phases?: Partial<Record<PhaseName, Phase>>;
  localPhases?: Partial<Record<LocalPhaseName, LocalPhase>>;
  byocPhases?: Partial<Record<ByocPhaseName, ByocPhase>>;
}

/** Public run-engine controller interface. */
export interface RunEngine {
  runNext(signal?: AbortSignal): Promise<void>;
  refreshRun(runId: string, signal?: AbortSignal, expectedState?: RunState): Promise<void>;
  withCurrentRun<T>(runId: string, work: (ctx: PhaseContext) => Promise<T>, replay?: () => T | undefined): Promise<T>;
  mergeRun(
    requesterId: string,
    runId: string,
    input: MergeRunInput,
    signal?: AbortSignal,
  ): Promise<MergeRunResult>;
  advanceFinalizations(signal?: AbortSignal): Promise<void>;
  cancelRun(runId: string): void;
  recoverInterrupted(): void;
  cleanupWorkspace(runId: string): Promise<void>;
}

/** Shared resolved state passed across `reconcile`, `dispatch`, and `completion` engine helpers. */
export interface EngineSharedState {
  readonly store: RunStore;
  readonly effects: RunEffects;
  readonly runner: EffectsRunner;
  readonly access: RunAccess;
  readonly workModes: (mode: WorkMode) => WorkModeStrategy;
  readonly offered: (run: RunRecord) => boolean;
  readonly currentBinding: RunEngineDeps['currentBinding'];
  readonly visualEvidenceEnabled: () => boolean;
  readonly activityIngest: ActivityIngestPort | undefined;
  readonly local: LocalEngineDeps | undefined;
  readonly byoc: ByocEngineDeps | undefined;
  readonly onRunChanged: RunEngineDeps['onRunChanged'];
  readonly onPieceIssueFiled: RunEngineDeps['onPieceIssueFiled'];
  readonly verifyOwnershipBeforeWrite: RunEngineDeps['verifyOwnershipBeforeWrite'];
  readonly requestKey: Uint8Array;
  readonly now: () => number;
  readonly newId: () => string;
  readonly phases: Record<PhaseName, Phase>;
  readonly localPhase: Record<LocalPhaseName, LocalPhase>;
  readonly byocPhase: Record<ByocPhaseName, ByocPhase>;
  readonly activeRunControllers: Map<string, Set<AbortController>>;
  readonly localWorkspaceFailures: Map<string, number>;
  readonly pendingImmediateFinalize: Set<string>;
}
