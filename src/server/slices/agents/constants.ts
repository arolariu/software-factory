/** Anchored regex pattern matching positive integer `:version` route parameters (`1..999999999`). */
export const AGENT_VERSION_PARAM_PATTERN = '^[1-9][0-9]{0,8}$';

/** Default page size when `limit` is omitted on `GET /api/settings/agents`. */
export const DEFAULT_AGENT_PAGE_LIMIT = 50;

/** Maximum page size enforced on `GET /api/settings/agents`. */
export const MAX_AGENT_PAGE_LIMIT = 100;

/** Default timeout in milliseconds for AI `.agent.md` proposal generation. */
export const DEFAULT_AGENT_GENERATION_TIMEOUT_MS = 65_000;

/** Maximum shutdown wait in milliseconds when stopping a Copilot generation runtime. */
export const MAX_AGENT_GENERATION_STOP_TIMEOUT_MS = 20_000;

/** Timeout in milliseconds for local Git mirror subprocess commands. */
export const AGENT_GIT_EXEC_TIMEOUT_MS = 15_000;

/** Maximum commit message length written into the local `.agent.md` Git mirror. */
export const MAX_AGENT_GIT_COMMIT_MESSAGE_LENGTH = 200;

/** Platform-appropriate null device path disabling user/global Git hooks in mirror operations. */
export const AGENT_GIT_NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

/** Environment variable keys forwarded from the host process into local Git mirror commands. */
export const ALLOWED_AGENT_GIT_ENV_KEYS = [
  'PATH',
  'SystemRoot',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'PATHEXT',
] as const;

/** Anchored regex restricting Git mirror writes/deletes to `agents/defaults/*.agent.md` or `agents/*.agent.md`. */
export const SAFE_AGENT_GIT_RELATIVE_PATH_REGEX =
  /^(?:agents\/defaults\/|agents\/)[a-z0-9]+(?:-[a-z0-9]+)*\.agent\.md$/;

/** Canonical bundled Open Plugin packages defining the 4 factory-managed phase agents and their skills. */
export const CANONICAL_BUILT_IN_AGENT_PACKAGES = [
  {
    packageName: 'factory-planner',
    agentName: 'planner',
    phase: 'planning' as const,
    skillNames: ['factory-planner'] as const,
  },
  {
    packageName: 'factory-implementer',
    agentName: 'implementer',
    phase: 'implementation' as const,
    skillNames: ['factory-implementer', 'factory-visual-evidence'] as const,
  },
  {
    packageName: 'factory-reviewer',
    agentName: 'reviewer',
    phase: 'review' as const,
    skillNames: ['factory-reviewer'] as const,
  },
  {
    packageName: 'factory-merger',
    agentName: 'merger',
    phase: 'merging' as const,
    skillNames: ['factory-merger'] as const,
  },
] as const;
