/** OpenTelemetry meter scope name for active run-activity SSE stream gauges. */
export const SSE_SCOPE = 'software-factory.sse';

/** SDK event types mirrored onto active OpenTelemetry spans as structured span events. */
export const SPAN_MIRRORED_SDK_TYPES: ReadonlySet<string> = new Set([
  'subagent.started',
  'subagent.completed',
  'subagent.failed',
  'skill.invoked',
  'session.skills_loaded',
  'session.compaction_start',
  'session.compaction_complete',
]);

/** Default per-session event caps for `info`, `debug`, and `trace` activity tiers. */
export const DEFAULT_ACTIVITY_TIER_CAPS = {
  info: 2_000,
  debug: 2_000,
  trace: 1_000,
} as const;

/** Default maximum number of sessions tracked simultaneously in the in-memory tier-cap LRU map. */
export const DEFAULT_MAX_TRACKED_SESSIONS = 512;

/** Coalescing flush cadence (`500` ms) for streaming shell output chunks. */
export const SHELL_OUTPUT_FLUSH_MS = 500;

/** Maximum hold duration (`5,000` ms) when holding a potential incomplete credential span across chunks. */
export const SHELL_OUTPUT_MAX_HOLD_MS = 5_000;

/** Character threshold (`4,000`) triggering immediate coalesced shell output flush. */
export const SHELL_OUTPUT_FLUSH_CHARS = 4_000;

/** Maximum number of coalesced shell output chunks emitted per `toolCallId` (`20`). */
export const MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL = 20;

/** Maximum carry-over tail length (`256` chars) retained across streaming shell chunks for boundary redaction. */
export const MAX_STREAM_CARRY_CHARS = 256;

/** Maximum character length for normalized `eventId` and `sourceVersion` strings (`256`). */
export const MAX_EVENT_ID_CHARS = 256;

/** Maximum character length for normalized `sdkType` identifiers (`128`). */
export const MAX_SDK_TYPE_CHARS = 128;

/** Maximum character length for persisted activity event `title` strings (`300`). */
export const MAX_TITLE_CHARS = 300;

/** Maximum character length for single-line message and result summaries (`240`). */
export const SUMMARY_MAX_CHARS = 240;

/** Maximum number of coalesced chunk origin keys tracked for deduplication (`10,000`). */
export const MAX_SEEN_COALESCED_ORIGINS = 10_000;

/** Maximum number of file edit entries preserved per `tool.execution_complete` payload (`50`). */
export const MAX_FILE_EDITS_PER_TOOL = 50;

/** Maximum number of unknown top-level keys recorded on unrecognized SDK events (`32`). */
export const MAX_UNKNOWN_TOP_LEVEL_KEYS = 32;

/** Trailing patterns indicating an incomplete credential or secret span at the end of a streaming chunk. */
export const INCOMPLETE_SENSITIVE_TAIL_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s;,({])(?:export\s+)?(?:[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|secret(?:[_-]?key)?|password|passwd|passphrase|private[_-]?key|token|signing[_-]?key|credentials?))\s*=\s*(?:["'][^"'\r\n]*|[^\s"'`,;)}\]\\]*)$/i,
  /(?:\\?["'])?\b(?:Authorization|x-api-key|api-key|x-auth-token|x-access-token|proxy-authorization|set-cookie|cookie)(?:\\?["'])?\s*:\s*[^\r\n]*$/i,
  /(?:\\?")(?:[a-z0-9_-]{0,64}(?:password|passwd|passphrase|secret|secret[_-]?key|api[_-]?key|private[_-]?key|token)|pwd|signing[_-]?key|client[_-]?assertion|credentials?|set[_-]?cookie|cookie|authorization)(?:\\?")\s*:\s*(?:\\?")?(?:\\.|[^"\r\n\\])*$/i,
  /[?&](?:token|access_token|refresh_token|oauth_token|auth_token|id_token|client_secret|key|api_key|apikey|secret|password|passwd|passphrase|private_key|sig|signature|auth|credential)=[^&\s\r\n]*$/i,
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s@:?#]+:[^/\s@\r\n]*$/i,
  /\b(?:gh[pousr]_[A-Za-z0-9_]*|github_pat_[A-Za-z0-9_]*|eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){0,2})$/,
];
