import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import {
  MAX_BROWSER_ATTR_KEY_LENGTH,
  MAX_BROWSER_ATTR_VALUE_LENGTH,
  MAX_SAFE_ERROR_FRAMES,
  MAX_SAFE_ERROR_FRAME_LENGTH,
  MAX_TELEMETRY_INGEST_RECORDS,
  MAX_TRACE_EVENTS,
  SAFE_ERROR_CODE_PATTERN,
  SAFE_ERROR_TYPE_PATTERN,
} from '../../../shared/core/constants.js';

/** OpenTelemetry tracer and `service.name` identifier used for all browser portal spans. */
export const BROWSER_TRACER_NAME = 'software-factory-web';

/** Default same-origin endpoint queried at startup for browser telemetry configuration. */
export const DEFAULT_CONFIG_URL = '/api/telemetry/config';

/** Default same-origin endpoint queried to mint or refresh the CSRF token before ingest POSTs. */
export const DEFAULT_CSRF_URL = '/api/auth/csrf';

/** Default same-origin endpoint receiving batched browser telemetry records. */
export const DEFAULT_INGEST_PATH = '/api/telemetry/ingest';

/** Default periodic flush interval in milliseconds before `/api/telemetry/config` overrides it. */
export const DEFAULT_FLUSH_INTERVAL_MS = 2_000;

/** Default maximum number of telemetry records sent in one `/api/telemetry/ingest` request. */
export const DEFAULT_MAX_BATCH = 20;

/** Hard upper bound on telemetry records per ingest request (`50`). */
export const MAX_INGEST_BATCH_RECORDS = MAX_TELEMETRY_INGEST_RECORDS;

/** Default maximum number of unsent telemetry records retained in the browser ring queue. */
export const DEFAULT_MAX_QUEUE = 200;

/** Default initial retry backoff in milliseconds after auth, rate-limit, or `5xx` ingest failures. */
export const DEFAULT_BACKOFF_BASE_MS = 5_000;

/** Default timeout in milliseconds when fetching `/api/auth/csrf` for telemetry ingest. */
export const DEFAULT_CSRF_TIMEOUT_MS = 5_000;

/** Default timeout in milliseconds for an `/api/telemetry/ingest` POST request. */
export const DEFAULT_INGEST_TIMEOUT_MS = 10_000;

/** Maximum exponential or `Retry-After` backoff ceiling in milliseconds (`60` seconds). */
export const MAX_BACKOFF_MS = 60_000;

/** Maximum UTF-16 JSON payload length in characters per `/api/telemetry/ingest` batch (`60,000`). */
export const MAX_BODY_BYTES = 60_000;

/** Maximum attribute key length accepted by browser attribute sanitization (`128` chars). */
export const MAX_ATTR_KEY_LENGTH = MAX_BROWSER_ATTR_KEY_LENGTH;

/** Maximum string attribute value length retained by browser attribute sanitization (`512` chars). */
export const MAX_ATTR_STRING_LENGTH = MAX_BROWSER_ATTR_VALUE_LENGTH;

/** Maximum sanitized stack frames retained on a browser `SafeErrorInfo` record (`6`). */
export const MAX_ERROR_FRAMES = MAX_SAFE_ERROR_FRAMES;

/** Maximum character length per sanitized browser stack frame (`200`). */
export const MAX_ERROR_FRAME_LENGTH = MAX_SAFE_ERROR_FRAME_LENGTH;

/** Maximum `error.cause` traversal depth when extracting a safe error code. */
export const MAX_ERROR_CAUSE_DEPTH = 4;

/** Maximum non-exception span events forwarded per sampled browser trace span (`64`). */
export const MAX_EVENTS = MAX_TRACE_EVENTS;

/** Compiled regex validating safe error constructor/type names. */
export const SAFE_ERROR_TYPE_REGEX = new RegExp(SAFE_ERROR_TYPE_PATTERN);

/** Compiled regex validating safe machine-readable error codes. */
export const SAFE_ERROR_CODE_REGEX = new RegExp(SAFE_ERROR_CODE_PATTERN);

/** Case-insensitive attribute key substrings stripped before queueing any browser telemetry record. */
export const HARD_BLOCKED_KEY_SUBSTRINGS = [
  'token',
  'secret',
  'password',
  'passwd',
  'cookie',
  'authorization',
  'auth_header',
  'apikey',
  'api_key',
  'credential',
  'private_key',
  'prompt',
  'transcript',
  'body',
  'content',
  'message_text',
  'diff',
  'patch',
  'stdout',
  'stderr',
  'sql_params',
  'query_string',
  'url.query',
  'url.full',
  'http.url',
  'http.target',
  'user_input',
  'issue_body',
  'pr_body',
  'custom_instructions',
] as const;

/** Value patterns redacted to `'[REDACTED]'` if present in a browser telemetry attribute or rejected from frames/codes. */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{10,}/,
  /github_pat_[A-Za-z0-9_]{10,}/,
  /\bBearer\s+\S+/i,
  /\bBasic\s+[A-Za-z0-9+/=]+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*\?/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]*@/,
];

/** Maps OpenTelemetry `SpanKind` enum values onto wire ingest kind strings. */
export const SPAN_KIND_TO_WIRE: Readonly<Record<SpanKind, 'server' | 'client' | 'internal' | 'producer' | 'consumer'>> = {
  [SpanKind.INTERNAL]: 'internal',
  [SpanKind.SERVER]: 'server',
  [SpanKind.CLIENT]: 'client',
  [SpanKind.PRODUCER]: 'producer',
  [SpanKind.CONSUMER]: 'consumer',
};

/** Maps OpenTelemetry `SpanStatusCode` enum values onto wire ingest status strings. */
export const SPAN_STATUS_TO_WIRE: Readonly<Record<SpanStatusCode, 'ok' | 'error' | 'unset'>> = {
  [SpanStatusCode.UNSET]: 'unset',
  [SpanStatusCode.OK]: 'ok',
  [SpanStatusCode.ERROR]: 'error',
};

/** Parameter-replacement rule for normalizing dynamic `/api/*` path segments in `http.route` attributes. */
export interface ApiRouteParamRule {
  /** Placeholder token substituted for dynamic child segments (for example `':id'`). */
  readonly param: string;
  /** Literal child segment names preserved verbatim instead of parameterized. */
  readonly staticSegments?: ReadonlySet<string>;
}

/** Lookup table mapping `/api/*` collection segment names to their child route parameter rules. */
export const API_PARAM_PARENTS: Readonly<Record<string, ApiRouteParamRule>> = {
  runs: { param: ':id' },
  connections: { param: ':id' },
  tasks: { param: ':id' },
  operations: { param: ':id' },
  accounts: { param: ':id', staticSegments: new Set(['default']) },
  flows: { param: ':id' },
  pairings: { param: ':id' },
  runners: { param: ':id', staticSegments: new Set(['pairings']) },
  skills: { param: ':id', staticSegments: new Set(['generate']) },
  agents: { param: ':id', staticSegments: new Set(['generate']) },
  plugins: { param: ':id', staticSegments: new Set(['import-zip']) },
  'mcp-servers': { param: ':id', staticSegments: new Set(['import']) },
  versions: { param: ':version' },
  secrets: { param: ':name' },
  'tool-listings': { param: ':listingId' },
  jobs: { param: ':jobId', staticSegments: new Set(['sync']) },
  drafts: { param: ':draftId' },
  issues: { param: ':key', staticSegments: new Set(['draft', 'draft-field', 'brainstorms']) },
  brainstorms: { param: ':key', staticSegments: new Set(['options']) },
  attachments: { param: ':key', staticSegments: new Set(['batches']) },
  batches: { param: ':key' },
  'copilot-grant': { param: ':flowId' },
};
