import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';
import {
  createPluginStore,
  type PluginMcpServerPort,
  type PluginStore,
  type PluginVaultPort,
} from './store.js';

export {
  buildLoadoutPreview,
  classifyPluginPart,
  computePluginTreeHash,
  mapPluginLoadoutFile,
  parsePlugin,
  PluginInvalid,
  pluginLimits,
  type ImportedServer,
  type ParsedPlugin,
  type PluginLoadoutFileMapping,
  type StoredPluginFile,
  type StrippedSecret,
} from './format.js';
export {
  createPluginStore,
  type LatestPluginVersion,
  type PluginMcpServerPort,
  type PluginStore,
  type PluginStoreDeps,
  type PluginVaultPort,
} from './store.js';

/** Configuration dependencies for {@link createPluginsModule}. */
export interface PluginsModuleOptions {
  /** Open SQLite database backing `plugins`, `plugin_versions`, and `plugin_files`. */
  readonly db: SQLite.Database;
  /** Encrypted credential vault storing stripped MCP server secrets. */
  readonly vault: PluginVaultPort;
  /** Narrow port synchronizing plugin-owned MCP server records inside plugin transactions. */
  readonly servers: PluginMcpServerPort;
  /** Owner authorization check invoked before reads and writes. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}

/** Public cross-slice domain module surface produced by {@link createPluginsModule}. */
export interface PluginsModule {
  readonly plugins: PluginStore;
}

/** Constructs the `plugins` domain module backed by `db`, `vault`, and `servers`. */
export function createPluginsModule(options: PluginsModuleOptions): PluginsModule {
  const plugins = createPluginStore(options.db, options.vault, options.servers, {
    assertOwner: options.assertOwner,
    clock: options.clock,
    newId: options.newId,
    audit: options.audit,
  });
  return { plugins };
}
