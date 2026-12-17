import type {
  LinkPath,
  PairingState,
  RelayMode,
  RunnerArch,
  RunnerPlatform,
  RunnerState,
} from '../../../shared/slices/runners/schemas.js';
import type {
  RunnerCopilotGrantState,
  RunnerCopilotGrantStore,
  Tokens,
} from '../identity/module.js';
import type { RunLoadoutRole } from '../loadouts/module.js';
import type {
  LocalFailureCategory,
  LocalPassKind,
  LocalSessionEventKind,
  RawSdkEvent,
} from '../runs/types.js';

export {
  MAX_AUDIT_ERROR_CODE_LENGTH,
  MAX_AUDIT_SERVER_ID_LENGTH,
  MAX_AUDIT_TOOL_NAME_LENGTH,
} from '../../../shared/slices/runners/constants.js';
export type {
  LinkPath,
  PairingState,
  RelayMode,
  RunnerArch,
  RunnerCopilotGrantState,
  RunnerPlatform,
  RunnerState,
};

/** Narrow cross-slice port into `identity` managing `runner_copilot_grants` and vault secrets. */
export type RunnerGrantsPort = RunnerCopilotGrantStore;

/** Lifecycle state of a runner's GitHub Copilot device authorization flow. */
export type RunnerCopilotFlowState =
  | 'pending'
  | 'ready'
  | 'complete'
  | 'cancelled'
  | 'expired'
  | 'failed';

/** Persisted singleton BYOC gateway and session-limit settings record (`byoc_settings`). */
export interface ByocSettingsRecord {
  version: number;
  gatewayKeyRef: string | null;
  gatewayPort: number | null;
  relayMode: RelayMode;
  relayUrl: string | null;
  accountSessionLimit: number;
  updatedAt: number;
}

/** Hydrated BYOC runner record (`runners` joined with `runner_copilot_grants` state). */
export interface RunnerRecord {
  id: string;
  userId: string;
  publicKey: string;
  name: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  version: string;
  protocolVersion: number;
  state: RunnerState;
  isDefault: boolean;
  metadataRevision: number;
  capacity: number;
  runningSessions: number;
  parkedSessions: number;
  engineAvailable: boolean;
  copilotTokenLent: boolean;
  linkPath: LinkPath | null;
  connectedAt: number | null;
  lastHeartbeatAt: number | null;
  createdAt: number;
  updatedAt: number;
  unpairedAt: number | null;
  copilotGrantState: RunnerCopilotGrantState | null;
}

/** Persisted runner pairing ticket record (`runner_pairings`). */
export interface PairingRecord {
  id: string;
  userId: string;
  secretHash: string;
  state: PairingState;
  expiresAt: number;
  runnerId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Persisted runner Copilot device-flow record (`runner_copilot_flows`). */
export interface RunnerCopilotFlowRecord {
  id: string;
  runnerId: string;
  userId: string;
  sessionHash: string;
  state: RunnerCopilotFlowState;
  credentialRef: string | null;
  expiresAt: number;
  nextPoll: number;
  intervalMs: number;
}

/** Vault secret payload for an in-progress (`pending`) runner Copilot device flow. */
export type PendingCopilotFlowSecret =
  | { userCode: string; deviceCode: string }
  | { userCode: string; tokens: Tokens };

/** Vault secret payload for an authorized (`ready`) runner Copilot device flow awaiting completion. */
export interface ReadyCopilotFlowSecret {
  userCode: string;
  tokens: Tokens;
  identity: { subject: string; host: string };
}

/** Discriminated outcome of claiming a pairing secret over `pair.claim`. */
export type ClaimPairingResult =
  | { kind: 'revoked_key' }
  | { kind: 'duplicate_key' }
  | { kind: 'invalid_or_expired' }
  | { kind: 'already_claimed'; runner: RunnerRecord; pairingId: string }
  | { kind: 'claimed'; runner: RunnerRecord; pairingId: string };

/** Machine-readable detail explaining why a lease is no longer current on a runner. */
export type LeaseNotCurrentDetail = 'LAPSED' | 'REVOKED' | 'MOVED' | 'EPOCH_STALE';

/** Structured `error.data` payload attached to `RPC_LEASE_NOT_CURRENT` JSON-RPC errors. */
export interface LeaseNotCurrentErrorData {
  code: 'LEASE_NOT_CURRENT';
  detail: LeaseNotCurrentDetail;
}

/** Gateway iroh QUIC endpoint identity, direct socket addresses, and optional relay URL. */
export interface LinkAddr {
  id: string;
  direct: string[];
  relay: string | null;
}

/** Decoded JSON payload inside an `sf-pair-1.` pairing ticket. */
export interface PairingTicketPayload {
  v: 1;
  gateway: LinkAddr;
  secret: string;
  instanceName?: string;
}

/** JSON-RPC 2.0 request/response identifier (`string` or safe integer `number`). */
export type RpcId = string | number;

/** JSON-RPC 2.0 error object carried in error responses. */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** Parameters for inbound `pair.claim` requests. */
export interface PairClaimParams {
  secret: string;
  runnerName: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  version: string;
  protocolVersions: number[];
}

/** Summary of a held session reported by a reconnecting runner in `hello`. */
export interface HeldSessionSummary {
  leaseId: string;
  epoch: number;
  sessionId: string;
  state: string;
  lastAckedSeq: number;
}

/** Parameters for inbound `hello` handshake requests. */
export interface HelloParams {
  runnerId: string;
  runnerName?: string;
  version: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  protocolVersions: number[];
  capacity: number;
  capabilities?: string[];
  engineAvailable?: boolean;
  heldSessions?: HeldSessionSummary[];
}

/** Readopted lease epoch entry returned in `hello` welcome replies. */
export interface ReadoptedSession {
  leaseId: string;
  epoch: number;
}

/** Result payload returned by `hello`. */
export interface WelcomeResult {
  protocolVersion: number;
  pairingState: 'needs_copilot' | 'paired';
  heartbeatIntervalSecs: number;
  runnerId?: string;
  capabilities?: string[];
  gatewayAddr?: LinkAddr;
  readoptedSessions?: ReadoptedSession[];
}

/** Parameters for inbound `heartbeat` requests. */
export interface HeartbeatParams {
  capacity: number;
  runningSessions?: number;
  parkedSessions?: number;
  path?: LinkPath | null;
  engineAvailable?: boolean;
}

/** Parameters for inbound runner-initiated `runner.unpair` requests. */
export interface RunnerUnpairParams {
  runnerId: string;
}

/** Git commit author identity delivered in `lease.offer`. */
export interface CommitAuthor {
  name: string;
  email: string;
}

/** Parameters for outbound `lease.offer` requests sent from factory to runner. */
export interface LeaseOfferParams {
  leaseId: string;
  epoch: number;
  runId: string;
  sessionId: string;
  role: string;
  passKind: string;
  repoUrl: string;
  defaultBranch: string;
  branchName: string;
  baseSha: string;
  expectedHeadSha: string | null;
  headMustExist: boolean;
  allowedWritePrefixes?: string[];
  model: string;
  reasoningEffort: string;
  instructions: string;
  prompt: string;
  loadoutDigest: string;
  author: CommitAuthor;
  commitMessage: string;
  pushBranch: boolean;
  timeoutSecs: number;
}

/** Runner reply payload to an outbound `lease.offer` request. */
export type LeaseOfferResult =
  | { accepted: true }
  | { accepted: false; reason: string };

/** Parameters for outbound `lease.revoke` requests. */
export interface LeaseRevokeParams {
  leaseId: string;
  epoch: number;
  reason: string;
}

/** Parameters for outbound `question.answer` requests. */
export interface QuestionAnswerParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  questionId: string;
  answer: string;
}

/** Parameters for outbound `token.rotated` notifications. */
export interface TokenRotatedParams {
  kind: 'copilot';
}

/** Parameters for outbound `gateway.relay_updated` notifications. */
export interface GatewayRelayUpdatedParams {
  relay: string | null;
}

/** Parameters for inbound `loadout.get` requests. */
export interface LoadoutGetParams {
  leaseId: string;
  epoch: number;
  loadoutDigest: string;
}

/** File descriptor entry in a pinned BYOC loadout manifest. */
export interface LoadoutFileEntry {
  path: string;
  sha256: string;
  size: number;
  mode: string;
}

/** Remote MCP tool descriptor entry in a pinned BYOC loadout manifest. */
export interface LoadoutMcpToolEntry {
  name: string;
  description: string;
  inputSchema: unknown;
  schemaHash: string;
}

/** Pinned BYOC loadout manifest returned by `loadout.get`. */
export interface LoadoutManifest {
  digest?: string;
  files: LoadoutFileEntry[];
  mcpTools: LoadoutMcpToolEntry[];
  builtinTools: string[];
}

/** Result payload for `loadout.get`. */
export interface LoadoutGetResult {
  digest: string;
  manifest: LoadoutManifest;
}

/** Parameters for inbound `blob.get` requests. */
export interface BlobGetParams {
  leaseId: string;
  epoch: number;
  sha256: string;
  offset: number;
  length: number;
}

/** Result payload for `blob.get`. */
export interface BlobGetResult {
  dataBase64: string;
  totalSize: number;
  eof: boolean;
}

/** Credential kind requested via `token.get`. */
export type TokenKind = 'copilot' | 'repository';

/** Operation purpose declared on `token.get`. */
export type TokenPurpose = 'initial' | 'refresh' | 'clone' | 'push';

/** Parameters for inbound `token.get` requests. */
export interface TokenGetParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  kind: TokenKind;
  purpose?: TokenPurpose;
  branch?: string;
  headSha?: string;
}

/** Result payload for `token.get`. */
export interface TokenGetResult {
  token: string;
  expiresInSecs: number;
}

/** Parameters for inbound `session.state` transitions reported by a runner. */
export interface SessionStateParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  state: string;
  headSha?: string;
  baseSha?: string;
  resultSha?: string;
  errorCode?: string;
  errorCategory?: string;
  errorNote?: string;
  exitCode?: number;
}

/** Single console/session event item inside `session.events`. */
export interface SessionEventItem {
  seq: number;
  kind: string;
  payload: unknown;
  occurredAt: string;
  sdkType?: string;
  eventId?: string;
  parentEventId?: string;
}

/** Parameters for inbound `session.events` requests. */
export interface SessionEventsParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  events: SessionEventItem[];
}

/** Result payload acknowledging processed sequence numbers for `session.events`. */
export interface SessionEventsResult {
  ackedSeq: number;
}

/** Parameters for inbound `usage.report` requests. */
export interface UsageReportParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  aiCredits?: number;
  premiumRequests?: number;
  source: 'sdk';
}

/** Parameters for inbound `tool.call` requests (built-in and remote MCP tools). */
export interface ToolCallParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

/** Wire outcome classification for a `tool.call` response. */
export type ToolCallOutcome = 'ok' | 'tool_error' | 'refused' | 'failed';

/** Lease-scoped content-addressed blob descriptor for oversized MCP tool results (`> 768 KiB`). */
export interface ToolCallResultBlob {
  sha256: string;
  size: number;
}

/** Result payload returned for `tool.call`. */
export interface ToolCallResult {
  callId: string;
  outcome: ToolCallOutcome;
  code?: string;
  message?: string;
  content?: unknown;
  structuredContent?: unknown;
  resultBlob?: ToolCallResultBlob;
}

/** Parameters for inbound `question.ask` requests. */
export interface QuestionAskParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  questionId: string;
  question: string;
  choices?: string[];
}

/** Changed repository path and status entry reported in `git.pushed`. */
export interface GitChangedFile {
  path: string;
  status: string;
}

/** Parameters for inbound `git.pushed` notifications/requests. */
export interface GitPushedParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  branch: string;
  baseSha: string;
  headSha: string;
  changedFiles: GitChangedFile[];
}

/** Standard `{ ok: true }` acknowledgement payload. */
export interface OkResult {
  ok: true;
}

/** Parameters for inbound `session.activity_batch` requests. */
export interface SessionActivityBatchParams {
  runId: string;
  sessionRowId: string;
  pieceId: string | null;
  events: RawSdkEvent[];
}

/** Result counters returned after ingesting a `session.activity_batch` payload. */
export interface ByocActivityIngestResult {
  accepted: number;
  deduped: number;
}

/** Handler signature processing validated `session.activity_batch` payloads. */
export type ByocActivityIngestHandler = (params: SessionActivityBatchParams) => ByocActivityIngestResult;

/** Discriminated union produced by `parseJsonRpcMessage`. */
export type ParsedRpc =
  | { kind: 'request'; id: RpcId; method: 'pair.claim'; params: PairClaimParams }
  | { kind: 'request'; id: RpcId; method: 'hello'; params: HelloParams }
  | { kind: 'request'; id: RpcId; method: 'heartbeat'; params: HeartbeatParams }
  | { kind: 'request'; id: RpcId; method: 'runner.unpair'; params: RunnerUnpairParams }
  | { kind: 'request'; id: RpcId; method: 'loadout.get'; params: LoadoutGetParams }
  | { kind: 'request'; id: RpcId; method: 'blob.get'; params: BlobGetParams }
  | { kind: 'request'; id: RpcId; method: 'token.get'; params: TokenGetParams }
  | { kind: 'request'; id: RpcId; method: 'session.state'; params: SessionStateParams }
  | { kind: 'request'; id: RpcId; method: 'session.events'; params: SessionEventsParams }
  | { kind: 'request'; id: RpcId; method: 'usage.report'; params: UsageReportParams }
  | { kind: 'request'; id: RpcId; method: 'tool.call'; params: ToolCallParams }
  | { kind: 'request'; id: RpcId; method: 'question.ask'; params: QuestionAskParams }
  | { kind: 'request'; id: RpcId; method: 'git.pushed'; params: GitPushedParams }
  | { kind: 'request'; id: RpcId; method: 'session.activity_batch'; params: SessionActivityBatchParams }
  | { kind: 'response'; id: RpcId; result: unknown }
  | { kind: 'error_response'; id: RpcId | null; error: JsonRpcErrorObject }
  | { kind: 'error'; id: RpcId | null; code: number; message: string };

/** Agent role executing a BYOC lease (`planner`, `implementer`, `reviewer`, `resolver`). */
export type ByocLeaseRole = RunLoadoutRole;

/** Pass kind executing a BYOC lease. */
export type ByocLeasePassKind = LocalPassKind;

/** Persisted lifecycle state of a BYOC lease (`byoc_leases`). */
export type ByocLeaseState =
  | 'queued'
  | 'offered'
  | 'active'
  | 'waiting_owner'
  | 'lapsed'
  | 'completed'
  | 'failed'
  | 'revoked';

/** Failure category recorded on failed/revoked BYOC leases. */
export type ByocErrorCategory = LocalFailureCategory;

/** Persisted lifecycle state of a runner-asked owner question (`byoc_questions`). */
export type ByocQuestionState = 'open' | 'answered' | 'expired' | 'cancelled';

/** Immutable execution offer payload persisted on a BYOC lease. */
export interface ByocLeaseOfferPayload {
  repoUrl: string;
  defaultBranch: string;
  branchName: string;
  baseSha: string;
  expectedHeadSha: string | null;
  headMustExist: boolean;
  allowedWritePrefixes?: string[] | undefined;
  model: string;
  reasoningEffort: string;
  instructions: string;
  prompt: string;
  loadoutDigest: string;
  author: CommitAuthor;
  commitMessage: string;
  pushBranch: boolean;
  timeoutSecs: number;
}

/** Input required to enqueue a new BYOC lease (`queued`, `epoch = 1`). */
export interface NewByocLeaseInput {
  id?: string | undefined;
  runId: string;
  sessionRowId: string;
  runnerId: string;
  role: ByocLeaseRole;
  passKind: ByocLeasePassKind;
  offer: ByocLeaseOfferPayload;
}

/** Hydrated BYOC lease record (`byoc_leases`). */
export interface ByocLeaseRecord {
  id: string;
  runId: string;
  sessionRowId: string;
  runnerId: string;
  epoch: number;
  role: ByocLeaseRole;
  passKind: ByocLeasePassKind;
  state: ByocLeaseState;
  offer: ByocLeaseOfferPayload;
  lastAckedSeq: number;
  resultSha: string | null;
  errorCode: string | null;
  errorCategory: ByocErrorCategory | null;
  errorNote: string | null;
  consecutiveDeclines: number;
  offeredAt: number | null;
  acceptedAt: number | null;
  lapsedAt: number | null;
  lapseDeadlineAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Hydrated owner question record (`byoc_questions`). */
export interface ByocQuestionRecord {
  id: string;
  runId: string;
  leaseId: string;
  sessionRowId: string;
  question: string;
  choices: string[] | null;
  state: ByocQuestionState;
  answer: string | null;
  delivered: boolean;
  createdAt: number;
  answeredAt: number | null;
}

/** Result of checking whether `(runnerId, leaseId, epoch)` is the active current lease. */
export type LeaseValidationResult =
  | { ok: true; lease: ByocLeaseRecord }
  | { ok: false; detail: LeaseNotCurrentDetail };

/** Persisted outcome classification in `byoc_tool_audit`. */
export type ToolAuditOutcome = 'ok' | 'refused' | 'error' | 'timeout';

/** Strictly metadata-only MCP tool call audit record persisted in `byoc_tool_audit`. */
export interface ToolAuditEntry {
  id: string;
  runId: string;
  sessionRowId: string;
  role: RunLoadoutRole;
  serverId: string;
  toolName: string;
  outcome: ToolAuditOutcome;
  errorCode: string | null;
  durationMs: number;
  requestBytes: number;
  responseBytes: number;
  occurredAt: number;
}

/** Narrow write-only port consumed by SQL-free `mcp-gateway` to record `byoc_tool_audit` rows via `runners` (ADR 0021). */
export interface ToolAuditSink {
  record(entry: ToolAuditEntry): void;
}

/** Finding payload submitted via the built-in `report_finding` BYOC tool. */
export interface ByocFindingInput {
  path: string;
  summary: string;
  suggestion: string;
  severity?: 'high' | 'medium' | 'low' | undefined;
  line?: number | undefined;
}

/** Sanitized console/activity session event forwarded from `runners` to `runs`. */
export interface ByocSessionEventInput {
  runId: string;
  sessionRowId: string;
  seq: number;
  kind: LocalSessionEventKind;
  payload: Record<string, unknown>;
  occurredAt: number;
  sdkType?: string;
  eventId?: string;
  parentEventId?: string;
}

/** SDK usage telemetry forwarded from `runners` to `runs`. */
export interface ByocUsageReportInput {
  runId: string;
  sessionRowId: string;
  role: ByocLeaseRole;
  aiCredits: number | null;
  premiumRequests: number | null;
  source: 'sdk';
}

/** Verified Git branch push confirmation forwarded from `runners` to `runs`. */
export interface ByocGitPushedInput {
  runId: string;
  leaseId: string;
  sessionRowId: string;
  branch: string;
  baseSha: string;
  headSha: string;
  changedFiles: GitChangedFile[];
}

/** Runner availability projection surfaced in `/api/connections/:id/run-options`. */
export interface ByocRunOptionRunner {
  id: string;
  name: string;
  online: boolean;
  linkPath: LinkPath | null;
  capacity: number;
  runningSessions: number;
  engineAvailable: boolean;
  isDefault: boolean;
  state: 'needs_copilot' | 'paired';
  copilotGrantState: RunnerCopilotGrantState | null;
}

/** Narrow callback ports connecting `runners` session execution events back to `runs` without direct table writes. */
export interface ByocRunPorts {
  isRunActive?(runId: string): boolean;
  getRunContext?(runId: string, sessionRowId: string, role: ByocLeaseRole): Record<string, unknown> | null;
  recordProgress?(runId: string, sessionRowId: string, status: string): void;
  recordFinding?(runId: string, sessionRowId: string, finding: ByocFindingInput): void;
  runInTransaction?<T>(fn: () => T): T;
  appendSessionEvent?(input: ByocSessionEventInput): void;
  recordUsage?(input: ByocUsageReportInput): void;
  confirmPush?(input: ByocGitPushedInput): void;
  onLeaseChanged?(lease: ByocLeaseRecord): void;
  onRunnerLost?(runId: string, runnerId: string, leaseIds: string[]): void;
  onQuestionAsked?(question: ByocQuestionRecord): void;
}
