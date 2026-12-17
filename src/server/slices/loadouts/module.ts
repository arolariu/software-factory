import type SQLite from 'better-sqlite3';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';
import {
  createLoadoutStore,
  type LoadoutPluginsPort,
  type LoadoutServersPort,
  type LoadoutSkillsPort,
  type LoadoutStore,
} from './default-store.js';
import {
  createRunLoadoutStore,
  type RunLoadoutPluginsPort,
  type RunLoadoutSkillsPort,
  type RunLoadoutStore,
} from './run-store.js';

export {
  createLoadoutStore,
  resolveRole,
  type LoadoutPluginsPort,
  type LoadoutServersPort,
  type LoadoutSkillsPort,
  type LoadoutStore,
  type LoadoutStoreDeps,
} from './default-store.js';
export {
  createRunLoadoutStore,
  type BlobChunk,
  type PinnedLoadoutFile,
  type PinnedLoadoutManifest,
  type PinnedLoadoutMcpTool,
  type PinnedMcpToolItem,
  type RunLoadoutDefaultsPort,
  type RunLoadoutDeps,
  type RunLoadoutPluginsPort,
  type RunLoadoutRole,
  type RunLoadoutServersPort,
  type RunLoadoutSkillsPort,
  type RunLoadoutStore,
} from './run-store.js';

/** Configuration dependencies for {@link createLoadoutsModule}. */
export interface LoadoutsModuleOptions {
  /** Open SQLite database backing `default_loadout_*` and `run_loadout*` tables. */
  readonly db: SQLite.Database;
  /** Narrow port reading standalone skill latest versions and version files. */
  readonly skills: LoadoutSkillsPort & RunLoadoutSkillsPort;
  /** Narrow port reading plugin latest versions and version files. */
  readonly plugins: LoadoutPluginsPort & RunLoadoutPluginsPort;
  /** Narrow port reading MCP server snapshots. */
  readonly servers: LoadoutServersPort;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}

/** Public cross-slice domain module surface produced by {@link createLoadoutsModule}. */
export interface LoadoutsModule {
  /** Per-requester default role loadout persistence and preview store. */
  readonly loadouts: LoadoutStore;
  /** Immutable per-run pinned loadout manifest and content-addressed blob store. */
  readonly runLoadouts: RunLoadoutStore;
}

/** Constructs the `loadouts` domain module (`LoadoutStore` + `RunLoadoutStore`) over narrow structural ports. */
export function createLoadoutsModule(options: LoadoutsModuleOptions): LoadoutsModule {
  const loadouts = createLoadoutStore(
    options.db,
    options.skills,
    options.servers,
    options.plugins,
    { clock: options.clock, audit: options.audit },
  );
  const runLoadouts = createRunLoadoutStore(options.db, {
    skills: options.skills,
    plugins: options.plugins,
    servers: options.servers,
    loadouts,
    now: options.clock,
  });
  return { loadouts, runLoadouts };
}
