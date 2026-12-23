import type { ActivityIngestPort } from '../../../activity/types.js';
import type { RunStore } from '../../../store/store.js';
import type { LocalFailureCategory, LocalPassKind } from '../../../types.js';
import type { PhaseCustomAgent, ResolvedPhaseAgent } from '../agent-binding.js';
import type { LocalToolContextInput } from '../factory-tools.js';
import type { GuardPermissionRequest, GuardPermissionResult } from '../permission-guard/guard.js';
import type { LocalSdkTool } from '../windows-shell-tool.js';

/** Event kinds the supervisor itself records in unified run activity, alongside normalized SDK events. */
export type SupervisorEventKind = 'status' | 'prompt' | 'permission' | 'retry' | 'usage' | 'error';

/** Raw Copilot SDK `SessionEvent` emitted by a `LocalSdkSession`. */
export interface LocalSdkEvent {
  id?: string;
  parentId?: string | null;
  type: string;
  agentId?: string;
  timestamp?: string;
  ephemeral?: boolean;
  data?: {
    parentToolCallId?: string;
    toolCallId?: string;
    toolName?: string;
    turnId?: string;
    success?: boolean;
    content?: unknown;
    arguments?: unknown;
    input?: unknown;
    command?: unknown;
    path?: unknown;
    result?: unknown;
    error?: unknown;
    toolRequests?: readonly unknown[];
    chunkCount?: number;
    chunkIndex?: number;
    [key: string]: unknown;
  };
}

/** Minimal Copilot SDK session contract consumed by the local session supervisor. */
export interface LocalSdkSession {
  sessionId: string;
  on(handler: (event: LocalSdkEvent) => void): () => void;
  sendAndWait(input: { prompt: string }, timeoutMs?: number): Promise<unknown>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
  rpc: { usage: { getMetrics(): Promise<unknown> } };
}

/** Options passed to `CopilotClient` when spawning an isolated factory-managed SDK child process. */
export interface LocalSdkClientOptions {
  gitHubToken: string;
  useLoggedInUser: false;
  mode: 'empty';
  workingDirectory: string;
  baseDirectory: string;
  env: NodeJS.ProcessEnv;
  logLevel: 'none';
}

/** Session creation config enforcing local-only phase agents, zero MCP servers, and workspace permission guard. */
export interface LocalSdkSessionConfig {
  model: string;
  reasoningEffort?: string;
  workingDirectory: string;
  onPermissionRequest: (request: GuardPermissionRequest) => GuardPermissionResult;
  customAgentsLocalOnly: true;
  mcpServers: Record<string, never>;
  enableConfigDiscovery: false;
  enableSkills: true;
  pluginDirectories: readonly string[];
  skillDirectories: readonly string[];
  agent: string;
  customAgents: readonly PhaseCustomAgent[];
  availableTools: readonly string[];
  excludedTools?: readonly string[];
  tools?: readonly LocalSdkTool[];
}

/** Minimal Copilot SDK client lifecycle contract. */
export interface LocalSdkClient {
  start(): Promise<void>;
  forceStop(): Promise<void>;
  createSession(config: LocalSdkSessionConfig): Promise<LocalSdkSession>;
}

/** Factory creating a {@link LocalSdkClient} for a single attempt. */
export type LocalClientFactory = (options: LocalSdkClientOptions) => Promise<LocalSdkClient>;

/** Enqueue payload describing a single factory-managed local SDK turn. */
export interface LocalTurnLaunch {
  runId: string;
  sessionRowId: string;
  pieceId: string | null;
  passKind: LocalPassKind;
  workspacePath: string;
  model: string;
  reasoningEffort: string | null;
  prompt: string;
  promptSummary?: string;
  agent?: ResolvedPhaseAgent;
  toolContext?: LocalToolContextInput;
  prepareRetry?: (signal: AbortSignal) => Promise<void>;
  copilotToken: () => Promise<string>;
}

/** Public supervisor interface managing queued and running local Copilot SDK turns. */
export interface LocalSessionSupervisor {
  enqueue(input: LocalTurnLaunch): void;
  isLive(sessionRowId: string): boolean;
  abortForRun(runId: string): Promise<void>;
  abortAll(): Promise<void>;
  recoverInterrupted(): number;
}

/** Configuration options for {@link createLocalSessionSupervisor}. */
export interface LocalSessionSupervisorOptions {
  store: RunStore;
  createClient?: LocalClientFactory;
  activityIngest: ActivityIngestPort;
  maxConcurrent?: number | (() => number);
  turnTimeoutMs?: number;
  stallTimeoutMs?: number;
  metricsTimeoutMs?: number;
  maxTransientRetries?: number;
  retryBackoffMs?: readonly number[];
  maxConsecutiveToolFailures?: number;
  maxConsecutivePermissionDenials?: number;
  platform?: NodeJS.Platform;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

/** Resolved turn launch with concrete phase agent attached. */
export type QueuedTurnLaunch = LocalTurnLaunch & { agent: ResolvedPhaseAgent };

/** Internal handle tracking an actively executing local SDK turn. */
export interface RunningTurn {
  runId: string;
  sessionRowId: string;
  controller: AbortController;
  aborted: boolean;
  timedOut: boolean;
  session: LocalSdkSession | null;
  client: LocalSdkClient | null;
  done: Promise<void>;
}

/** Structured circuit-breaker abort payload for tool-error or permission-denial loops. */
export interface CircuitBreakFailure {
  category: LocalFailureCategory;
  code: string;
  note: string;
  detail: string | null;
}

/** Normalized failure classification produced when an SDK attempt throws or aborts. */
export interface ClassifiedFailure {
  category: LocalFailureCategory;
  code: string;
  note: string;
  detail: string | null;
  retryable: boolean;
  exitCode: number | null;
  exitSignal: string | null;
}
