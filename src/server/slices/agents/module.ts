import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';
import { builtInAgents, type BuiltInAgent } from './builtins.js';
import { createAgentGenerator, type AgentGenerator, type AgentGeneratorOptions } from './generation.js';
import { createAgentGitMirror, type AgentGitMirror } from './git-mirror.js';
import { createAgentStore, type AgentStore } from './store.js';

export {
  builtInAgentPackages,
  builtInAgents,
  loadBuiltInAgentPackages,
  resolveBuiltInAgentsRoot,
  type BuiltInAgent,
  type BuiltInAgentPackage,
} from './builtins.js';
export {
  buildAgentGenerationPrompt,
  createAgentGenerator,
  type AgentGenerationClient,
  type AgentGenerator,
  type AgentGeneratorOptions,
  type CopilotAgentGenerationEvent,
} from './generation.js';
export {
  createAgentGitMirror,
  type AgentGitCommit,
  type AgentGitMirror,
} from './git-mirror.js';
export {
  createAgentStore,
  type AgentStore,
  type AgentStoreDeps,
} from './store.js';

/** Configuration dependencies for {@link createAgentsModule}. */
export interface AgentsModuleOptions {
  /** Open SQLite database backing `agents` and `agent_versions`. */
  readonly db: SQLite.Database;
  /** Owner authorization check invoked before reads and writes. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional release tag used to seed bundled factory-default agents on construction. */
  readonly release?: string | undefined;
  /** Optional custom built-in agent list override for seeding. */
  readonly builtIns?: readonly BuiltInAgent[] | undefined;
  /** Optional filesystem directory for the local `.agent.md` Git mirror. */
  readonly agentsGitDir?: string | undefined;
  /** Optional preconstructed local `.agent.md` Git mirror. */
  readonly agentsGit?: AgentGitMirror | undefined;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
  /** Optional Copilot token resolver enabling AI `.agent.md` proposal generation. */
  readonly generation?: AgentGeneratorOptions | undefined;
}

/** Public cross-slice domain module surface produced by {@link createAgentsModule}. */
export interface AgentsModule {
  readonly agents: AgentStore;
  readonly git: AgentGitMirror | undefined;
  readonly generateAgent: AgentGenerator | undefined;
}

/** Constructs the `agents` domain module, optionally seeding default phase agents and wiring Git mirroring & AI generation. */
export function createAgentsModule(options: AgentsModuleOptions): AgentsModule {
  const git =
    options.agentsGit ??
    (options.agentsGitDir ? createAgentGitMirror(options.agentsGitDir) : undefined);
  const agents = createAgentStore(options.db, {
    assertOwner: options.assertOwner,
    clock: options.clock,
    newId: options.newId,
    git,
    audit: options.audit,
  });
  if (options.release !== undefined) {
    agents.seedBuiltIns(options.builtIns ?? builtInAgents, options.release);
  }
  const generateAgent = options.generation ? createAgentGenerator(options.generation) : undefined;
  return { agents, git, generateAgent };
}
