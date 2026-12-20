import type { CopilotAccountsDto, CopilotCatalogDto, MeDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { RunnersResponseDto } from '../../../shared/slices/runners/schemas.js';
import type { RunDefaultsDto } from '../../../shared/slices/runs/schemas.js';
import type { InstanceSettings, SetupStatus } from '../../../shared/slices/settings/schemas.js';
import type { Outcome } from '../../shell/http/pending.js';
import type { LoadoutRole } from '../loadouts/DefaultLoadouts.svelte';

export type SettingsSnapshot = {
  setup: SetupStatus | undefined;
  flow: DeviceApprovalFlow | undefined;
  unavailable: readonly string[];
} & ({ owner: undefined; refreshSession?: true } | { owner: null; expired?: true } | {
  owner: MeDto;
  settings: InstanceSettings;
  connections: ConnectionsDto['items'] | undefined;
  accounts?: CopilotAccountsDto | undefined;
  defaults?: Outcome<RunDefaults | 'unsupported'>;
  runners: Promise<Outcome<RunnersResponseDto>>;
});

/** Selectable role tab inside the Agentic Runs phase workspace. */
export type PhaseTab = LoadoutRole | 'merger';

/** Selectable managed-runtime tab inside the Managed Runtimes panel. */
export type RuntimeTab = 'github' | 'factory' | 'byoc';

/** Visual status chip family used across Settings tabs, lanes, and wire rails. */
export type StatusFamily = 'ready' | 'working' | 'action' | 'waiting' | 'failed';

/** Compact status badge descriptor pairing display text with a semantic {@link StatusFamily}. */
export interface StatusBadge {
  readonly text: string;
  readonly family: StatusFamily;
}

/** Active GitHub device authorization instructions displayed in the approval panel. */
export interface DeviceApprovalFlow {
  readonly flowId: string;
  readonly browserInstructions: {
    readonly userCode: string;
  };
}

/** Persisted default work-mode and per-phase model selections for new runs. */
export type RunDefaults = RunDefaultsDto;

/** Single Copilot model entry returned by `/api/copilot/accounts/:id/catalog`. */
export type CatalogModel = NonNullable<CopilotCatalogDto['models']>[number];

/** Loading/availability lifecycle state for the run-defaults model catalog dropdowns. */
export type RunModelsState = 'loading' | 'unlinked' | 'reauth' | 'failed' | 'ready';

/** Cached Copilot catalog and quota inspection result bound to a specific account ID. */
export interface CopilotCatalogInspection {
  readonly accountId: string;
  readonly data: CopilotCatalogDto;
  readonly checkedAt: number;
}

/** Supported artifact-branch mutation actions triggered from the Connections wire rail. */
export type ArtifactBranchAction = 'initialize' | 'recheck' | 'acknowledge-drift';

/** Selectable card descriptor for the `Team runs` runtime-allowance radio group. */
export interface RuntimeLaneOption {
  readonly value: InstanceSettings['teamRuns'];
  readonly title: string;
  readonly badge: string;
  readonly family: StatusFamily;
  readonly summary: string;
  readonly github: boolean;
  readonly factory: boolean;
  readonly byoc: boolean;
}
