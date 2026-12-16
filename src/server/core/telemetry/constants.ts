import { SeverityNumber, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { constants as fsConstants } from 'node:fs';
import type { LogTelemetryRecord, TraceTelemetryRecord } from '../../../shared/core/telemetry-schemas.js';

/** Default OpenTelemetry `service.name` when `OTEL_SERVICE_NAME` is unset or invalid. */
export const DEFAULT_TELEMETRY_SERVICE_NAME = 'software-factory';

/** Fallback `service.version` reported when `package.json` has no version string. */
export const DEFAULT_TELEMETRY_SERVICE_VERSION = 'development';

/** Default `deployment.environment.name` reported when no environment variable is set. */
export const DEFAULT_DEPLOYMENT_ENVIRONMENT = 'development';

/** Default `OTEL_TRACES_SAMPLER` strategy preserving parent correlation at 100% sampling. */
export const DEFAULT_TRACE_SAMPLER = 'parentbased_always_on';

/** Default trace sampling ratio (`1.0` = 100%) when `OTEL_TRACES_SAMPLER_ARG` is omitted. */
export const DEFAULT_SAMPLING_RATIO = 1;

/** Default periodic metric export interval in milliseconds (`10s`). */
export const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 10_000;

/** Minimum allowed periodic metric export interval in milliseconds (`1s`). */
export const MIN_METRIC_EXPORT_INTERVAL_MS = 1_000;

/** Maximum per-export OTLP metric timeout in milliseconds (`30s`). */
export const MAX_METRIC_EXPORT_TIMEOUT_MS = 30_000;

/** OpenTelemetry tracer/meter scope name for domain operations and business metrics. */
export const DOMAIN_TELEMETRY_SCOPE = 'software-factory.domain';

/** Closed tuple of all bounded domain operation span/metric names. */
export const DOMAIN_OPERATIONS = [
  'run.advance', 'run.phase', 'run.session', 'run.hydrate_costs', 'run.finalize_activity',
  'effect.reserve', 'effect.perform', 'effect.confirm',
  'job.tick', 'job.schedule', 'job.execute', 'job.draft_publish', 'job.sync',
  'provider.github.request', 'provider.azure.request', 'artifact_branch.cas',
  'merge.execute',
  'byoc.pairing', 'byoc.copilot_grant', 'byoc.gateway.spawn', 'byoc.gateway.restart', 'byoc.artifact.publish',
  'byoc.lease', 'byoc.token', 'byoc.mcp_call',
  'capability.operation', 'mcp.list_tools', 'capability.ai_generate',
  'auth.oauth', 'auth.device_flow', 'copilot.catalog', 'work_item.draft', 'work_item.draft_field',
  'repo.sync', 'repo.access_check', 'metadata.sync', 'attachment.upload', 'attachment.recheck',
  'desktop.sidecar.ipc',
] as const;

/** Specialized histogram instrument names recorded alongside `factory.domain.duration`. */
export const SPECIALIZED_DOMAIN_DURATION_HISTOGRAMS: Readonly<Record<string, string>> = {
  'run.phase': 'factory.run.phase.duration',
  'provider.github.request': 'factory.provider.request.duration',
  'provider.azure.request': 'factory.provider.request.duration',
  'mcp.list_tools': 'factory.mcp.probe.duration',
  'work_item.draft': 'factory.draft.duration',
  'work_item.draft_field': 'factory.draft.duration',
  'copilot.catalog': 'factory.copilot.catalog.duration',
  'repo.sync': 'factory.repo.sync.duration',
};

/** Fallback machine-readable error code when an exception carries no safe code. */
export const DEFAULT_SAFE_ERROR_CODE = 'INTERNAL_ERROR';

/** Structured log event identifier emitted when an operation records a safe failure. */
export const OPERATION_FAILED_LOG_EVENT = 'OPERATION_FAILED';

/** Fallback structured log event identifier substituted when a caller supplies an unsafe event name. */
export const UNSAFE_LOG_EVENT_FALLBACK = 'UNSAFE_LOG_EVENT';

/** Anchored pattern matching valid structured log event identifiers (`1..80` chars). */
export const SAFE_LOG_EVENT_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

/** Mapping from application log level to OpenTelemetry `SeverityNumber`. */
export const LOG_LEVEL_SEVERITY: Readonly<Record<LogTelemetryRecord['level'], SeverityNumber>> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

/** AsyncLocalStorage context key name marking self-excluded telemetry routes and probes. */
export const TELEMETRY_SUPPRESSED_CONTEXT_KEY_NAME = 'software-factory.telemetry.suppressed';

/** Maximum Fastify route template character length accepted as an `http.route` label. */
export const MAX_FASTIFY_ROUTE_TEMPLATE_LENGTH = 160;

/** Canonical HTTP methods preserved verbatim in `http.request.method` attributes. */
export const ALLOWED_HTTP_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);

/** Redaction placeholder substituted for secret-matching telemetry attribute values. */
export const TELEMETRY_REDACTED_VALUE = '[REDACTED]';

/** Maximum character length for sanitized scalar string attributes and span names. */
export const MAX_TELEMETRY_STRING_LENGTH = 160;

/** Maximum stack frames retained when normalizing an `Error` into `SafeErrorInfo`. */
export const MAX_TELEMETRY_ERROR_FRAMES = 6;

/** Maximum character length allowed for a single normalized stack frame location. */
export const MAX_TELEMETRY_ERROR_FRAME_LENGTH = 200;

/** Maximum `error.cause` recursion depth inspected when extracting safe error codes. */
export const MAX_ERROR_CAUSE_DEPTH = 5;

/** Substrings (case- and hyphen/underscore-insensitive) whose telemetry attribute keys are dropped outright. */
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

/** Value patterns identifying leaked credentials, PEM blocks, or query/userinfo URLs in telemetry strings. */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{10,}/,
  /github_pat_[A-Za-z0-9_]{10,}/,
  /\bBearer\s+\S+/i,
  /\bBasic\s+[A-Za-z0-9+/=]+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*\?/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]*@/,
];

/** High-cardinality correlation identifier attribute keys allowed on traces/logs and stripped from metrics. */
export const CORRELATION_ID_KEYS = new Set([
  'run.id',
  'session.id',
  'session.row_id',
  'piece.id',
  'job.id',
  'execution.id',
  'runner.id',
  'pairing.id',
  'flow.id',
  'connection.id',
  'operation.id',
  'draft.id',
  'attachment.key',
  'agent.id',
  'skill.id',
  'plugin.id',
  'mcp.id',
  'request.id',
]);

/** High/unbounded-cardinality keys allowed on spans and logs but never emitted as metric labels. */
export const NON_METRIC_KEYS = new Set([
  'byoc.restart_attempt',
  'activity.sdk_type',
]);

/** Explicit allowlist of telemetry attribute keys permitted across server and browser signals. */
export const ALLOWED_ATTRIBUTE_KEYS = new Set([
  ...CORRELATION_ID_KEYS,
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'http.response.status_class',
  'server.address',
  'http.aborted',
  'db.system',
  'db.instance',
  'db.operation',
  'db.table',
  'db.rows_changed',
  'db.slow',
  'git.subcommand',
  'git.exit_code',
  'git.timed_out',
  'run.mode',
  'run.phase',
  'run.state',
  'run.pass_kind',
  'effect.kind',
  'effect.state',
  'session.role',
  'session.outcome',
  'session.attempt',
  'session.retry_count',
  'session.failure_category',
  'session.tool_name',
  'session.tool_success',
  'session.permission_kind',
  'session.permission_decision',
  'session.model',
  'job.runtime',
  'job.outcome',
  'job.trigger',
  'conflict.outcome',
  'conflict.trigger',
  'provider.name',
  'provider.operation',
  'provider.rate_limited',
  'provider.retry_after_s',
  'byoc.event',
  'byoc.state',
  'byoc.restart_attempt',
  'mcp.outcome',
  'capability.kind',
  'capability.action',
  'auth.provider',
  'auth.flow_state',
  'sse.state',
  'sse.replayed_count',
  'activity.category',
  'activity.level',
  'activity.runtime_source',
  'activity.tier',
  'activity.sdk_type',
  'operation.name',
  'operation.outcome',
  'reason.code',
  'error.code',
  'error.type',
  'error.category',
  'count',
  'duration_ms',
  'cache',
  'ui.route',
  'ui.route.from',
  'ui.route.to',
  'ui.nav.trigger',
  'ui.action',
  'ui.component',
  'ui.scope_kind',
  'ui.visibility',
  'ui.sse.state',
  'ui.sse.reconnects',
  'ui.load.phase',
  'ui.load.dns_ms',
  'ui.load.connect_ms',
  'ui.load.ttfb_ms',
  'ui.load.dom_interactive_ms',
  'ui.load.total_ms',
  'code',
  'reasonCode',
  'statusCode',
  'durationMs',
  'selected',
  'captured',
  'unavailable',
  'failed',
  'timedOut',
  'characters',
  'outcome',
  'category',
  'phase',
  'attempts',
]);

/** Route attribute keys whose values are redacted if they contain `?` or `#`. */
export const ROUTE_ATTRIBUTE_KEYS = new Set(['http.route', 'ui.route', 'ui.route.from', 'ui.route.to']);

/** Closed allowlist of Git subcommands permitted on `git.subcommand` telemetry attributes. */
export const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'add', 'branch', 'cat-file', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'config',
  'diff', 'fetch', 'for-each-ref', 'fsck', 'gc', 'hash-object', 'init', 'log', 'ls-remote',
  'merge', 'merge-base', 'merge-tree', 'mv', 'other', 'probe', 'pull', 'push', 'rebase', 'remote',
  'reset', 'rev-list', 'rev-parse', 'rm', 'show', 'stash', 'status', 'symbolic-ref', 'tag',
  'update-ref', 'version', 'worktree',
]);

/** Anchored pattern validating correlation opaque ID attribute values. */
export const TELEMETRY_OPAQUE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Anchored pattern validating SQLite table identifier attributes (`1..64` chars). */
export const DB_TABLE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Anchored pattern validating `server.address` host[:port] attribute values. */
export const SERVER_ADDRESS_PATTERN = /^[A-Za-z0-9.-]{1,128}(?::\d{1,5})?$/;

/** Anchored pattern validating sanitized `SafeErrorInfo.type` class names. */
export const SAFE_ERROR_TYPE_REGEX = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

/** Anchored pattern validating sanitized `SafeErrorInfo.code` identifiers. */
export const SAFE_ERROR_CODE_REGEX = /^[A-Z0-9_:-]{1,64}$/;

/** Anchored pattern matching parameterized Fastify HTTP route span names. */
export const HTTP_ROUTE_SPAN_PATTERN = /^(?:DELETE|GET|HEAD|OPTIONS|PATCH|POST|PUT) (?:\/[A-Za-z0-9_.:/-]{0,140}|unmatched)$/;

/** Anchored pattern matching structured subsystem dot-delimited span names. */
export const STRUCTURED_SPAN_PATTERN = /^(?:server|db|sqlite|git|provider|artifact_branch|run|effect|merge|job|byoc|capability|mcp|auth|vault|copilot|work_item|repo|metadata|attachment|desktop|sse|console_bus|http|ui|application)(?:\.[a-z0-9_-]+)+$/;

/** Anchored pattern validating OpenTelemetry resource attribute keys (`1..80` chars). */
export const RESOURCE_ATTR_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

/** Pattern detecting key=value credential segments inside connection-string values. */
export const CONNECTION_STRING_SECRET_PATTERN = /(?:^|;)\s*(?:password|pwd|accountkey|sharedaccesskey|sharedaccesssignature|secret|token)\s*=\s*[^;\s]+/i;

/** Maximum character length for sanitized OpenTelemetry resource attribute values and `service.name`. */
export const MAX_RESOURCE_ATTR_VALUE_LENGTH = 120;

/** Maximum character length for the base `service.name` prefix before appending `-web` (`116 + 4 = 120`). */
export const MAX_BROWSER_BASE_SERVICE_NAME_LENGTH = 116;

/** Maximum number of custom OpenTelemetry resource attributes retained from `OTEL_RESOURCE_ATTRIBUTES`. */
export const MAX_RESOURCE_ATTRS = 64;

/** Maximum character length for `deployment.environment.name` and `service.version` values. */
export const MAX_DEPLOYMENT_ENV_LENGTH = 64;

/** Successful OTLP exporter result code (`ExportResultCode.SUCCESS`). */
export const OTLP_EXPORT_SUCCESS = { code: 0 } as const;

/** Maximum span events retained per span during privacy and NDJSON export sanitization. */
export const MAX_SANITIZED_SPAN_EVENTS = 64;

/** Maximum causal span links retained per span during NDJSON/browser export sanitization. */
export const MAX_SANITIZED_SPAN_LINKS = 32;

/** Maximum explicit histogram bucket boundaries retained on a metric record. */
export const MAX_HISTOGRAM_BOUNDARIES = 64;

/** Maximum explicit histogram bucket counts retained on a metric record (`boundaries.length + 1`). */
export const MAX_HISTOGRAM_COUNTS = 65;

/** Maximum character length for sanitized metric unit strings. */
export const MAX_METRIC_UNIT_CHARS = 32;

/** Anchored pattern matching valid metric instrument names (`1..160` chars). */
export const SAFE_METRIC_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,159}$/;

/** Anchored pattern matching valid span event names (`1..120` chars). */
export const SAFE_SPAN_EVENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,119}$/;

/** Anchored pattern matching structured server span event names allowed through the privacy processor. */
export const SAFE_STRUCTURED_SPAN_EVENT_PATTERN =
  /^(?:[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+|[a-z][a-z0-9]*_[a-z0-9_]+|[A-Z][A-Z0-9_]{1,79})$/;

/** Anchored pattern matching sanitized repo-relative or `node:` stack frame strings. */
export const SAFE_STACK_FRAME_PATTERN =
  /^(?:node:[A-Za-z0-9_./-]+|(?:assets|src|dist)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):\d+(?::\d+)?$/;

/** Anchored pattern matching lowercase 32-hex-character OpenTelemetry trace IDs. */
export const TRACE_ID_HEX_PATTERN = /^[0-9a-f]{32}$/;

/** Anchored pattern matching lowercase 16-hex-character OpenTelemetry span IDs. */
export const SPAN_ID_HEX_PATTERN = /^[0-9a-f]{16}$/;

/** Anchored pattern matching unsigned nanosecond epoch strings (`1..22` digits). */
export const UNIX_NANO_DIGITS_PATTERN = /^\d{1,22}$/;

/** Minimum valid epoch timestamp in milliseconds (`1970-01-01T00:00:00.000Z`). */
export const MIN_ISO_DATE_MS = 0;

/** Maximum valid 4-digit-year ISO-8601 epoch timestamp in milliseconds (`9999-12-31T23:59:59.999Z`). */
export const MAX_ISO_DATE_MS = 253_402_300_799_999;

/** Maximum valid 4-digit-year epoch timestamp in whole seconds (`9999-12-31T23:59:59Z`). */
export const MAX_EPOCH_SECONDS = 253_402_300_799n;

/** Mapping from OpenTelemetry `SpanKind` enum to wire `TraceTelemetryRecord['kind']`. */
export const SPAN_KIND_TO_WIRE: Readonly<Record<SpanKind, TraceTelemetryRecord['kind']>> = {
  [SpanKind.INTERNAL]: 'internal',
  [SpanKind.SERVER]: 'server',
  [SpanKind.CLIENT]: 'client',
  [SpanKind.PRODUCER]: 'producer',
  [SpanKind.CONSUMER]: 'consumer',
};

/** Mapping from wire `TraceTelemetryRecord['kind']` to OpenTelemetry `SpanKind` enum. */
export const WIRE_KIND_TO_SPAN_KIND: Readonly<Record<TraceTelemetryRecord['kind'], SpanKind>> = {
  internal: SpanKind.INTERNAL,
  server: SpanKind.SERVER,
  client: SpanKind.CLIENT,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};

/** Mapping from OpenTelemetry `SpanStatusCode` enum to wire `TraceTelemetryRecord['status']`. */
export const SPAN_STATUS_TO_WIRE: Readonly<Record<SpanStatusCode, TraceTelemetryRecord['status']>> = {
  [SpanStatusCode.UNSET]: 'unset',
  [SpanStatusCode.OK]: 'ok',
  [SpanStatusCode.ERROR]: 'error',
};

/** Mapping from wire `TraceTelemetryRecord['status']` to OpenTelemetry `SpanStatusCode` enum. */
export const WIRE_STATUS_TO_SPAN_STATUS: Readonly<Record<TraceTelemetryRecord['status'], SpanStatusCode>> = {
  unset: SpanStatusCode.UNSET,
  ok: SpanStatusCode.OK,
  error: SpanStatusCode.ERROR,
};

/** Default maximum distinct metric series retained in the browser cumulative OTLP aggregator. */
export const DEFAULT_MAX_BROWSER_METRIC_SERIES = 2_000;

/** Default explicit latency bucket boundaries in milliseconds (`ms`) for browser histograms. */
export const DEFAULT_HISTOGRAM_MS_BOUNDARIES: readonly number[] = [
  5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
];

/** Default explicit latency bucket boundaries in seconds (`s`) for server and browser histograms. */
export const DEFAULT_HISTOGRAM_S_BOUNDARIES: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
];

/** Maximum time in milliseconds given to NDJSON file sink flushing during SDK shutdown. */
export const SHUTDOWN_FLUSH_TIMEOUT_MS = 1_000;

/** Scheduled delay in milliseconds for the local NDJSON `BatchSpanProcessor`. */
export const NDJSON_BATCH_DELAY_MS = 50;

/** Maximum export batch size for the local NDJSON `BatchSpanProcessor`. */
export const NDJSON_BATCH_MAX_EXPORT_SIZE = 512;

/** Maximum in-memory span queue size for the local NDJSON `BatchSpanProcessor`. */
export const NDJSON_BATCH_MAX_QUEUE_SIZE = 2_048;

/** Meter names whose histograms use {@link DEFAULT_HISTOGRAM_S_BOUNDARIES}. */
export const SERVER_HISTOGRAM_METERS = [
  'software-factory',
  'software-factory.sqlite',
  'software-factory.domain',
  'software-factory.git',
] as const;

/** Sensitive URL span attributes scrubbed in HTTP/Undici/Fastify request hooks before span export. */
export const SENSITIVE_URL_SPAN_ATTRIBUTES = [
  'http.target',
  'http.url',
  'url.full',
  'url.path',
  'url.query',
] as const;

/** Anchored pattern matching W3C Trace Context `traceparent` header values. */
export const W3C_TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-(.+))?$/;

/** All-zero invalid W3C `traceId` rejected during `traceparent` extraction. */
export const ZERO_TRACE_ID = '00000000000000000000000000000000';

/** All-zero invalid W3C `spanId` rejected during `traceparent` extraction. */
export const ZERO_SPAN_ID = '0000000000000000';

/** Default in-memory ring-buffer capacity (records) for `TelemetrySink`. */
export const DEFAULT_RING_CAPACITY = 2_000;

/** Default maximum active NDJSON file size in bytes (`10 MiB`) before rotating to `otel.1.ndjson`. */
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Maximum queued NDJSON file lines retained in memory while disk I/O is in flight. */
export const DEFAULT_MAX_PENDING_FILE_LINES = 1_000;

/** Maximum queued stdout NDJSON lines retained in memory while `process.stdout` is backpressured. */
export const DEFAULT_MAX_PENDING_STDOUT_LINES = 1_000;

/** Directory permissions (`0700`) enforced on `<dataDir>/telemetry`. */
export const TELEMETRY_DIR_MODE = 0o700;

/** File permissions (`0600`) enforced on `otel.ndjson` and `otel.1.ndjson`. */
export const TELEMETRY_FILE_MODE = 0o600;

/** POSIX open flags (`O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW`) used when appending telemetry files. */
export const TELEMETRY_OPEN_APPEND_FLAGS =
  fsConstants.O_WRONLY
  | fsConstants.O_APPEND
  | fsConstants.O_CREAT
  | (fsConstants.O_NOFOLLOW ?? 0);

/** OpenTelemetry tracer/meter scope name for instrumented `better-sqlite3` databases. */
export const SQLITE_TELEMETRY_SCOPE = 'software-factory.sqlite';

/** Default SQLite query duration threshold in milliseconds (`50ms`) triggering `DB_SLOW_QUERY`. */
export const DEFAULT_SLOW_QUERY_MS = 50;

/** SQLite `OR <action>` conflict resolution keywords recognized by `parseSqlSummary`. */
export const SQLITE_CONFLICT_ACTIONS = new Set(['ABORT', 'FAIL', 'IGNORE', 'REPLACE', 'ROLLBACK']);

/** Canonical HTTP route path accepting batched browser telemetry records. */
export const TELEMETRY_INGEST_PATH = '/api/telemetry/ingest';

/** Maximum JSON payload size in bytes (`64 KiB`) accepted by `/api/telemetry/ingest`. */
export const TELEMETRY_INGEST_BODY_LIMIT_BYTES = 65_536;

/** Sliding-window browser telemetry ingest rate limit (records per window). */
export const TELEMETRY_INGEST_RATE_LIMIT_RECORDS = 600;

/** Sliding-window duration in milliseconds (`60s`) for browser telemetry ingest rate limiting. */
export const TELEMETRY_INGEST_RATE_WINDOW_MS = 60_000;

/** Default browser telemetry batch flush interval in milliseconds advertised by `/api/telemetry/config`. */
export const DEFAULT_BROWSER_FLUSH_INTERVAL_MS = 2_000;

/** Maximum number of buffered records returned by `/api/telemetry/recent`. */
export const MAX_TELEMETRY_QUERY_LIMIT = 500;

/** Anchored pattern validating numeric `Last-Event-ID` SSE resume headers (`0` or up to 15 digits). */
export const SSE_LAST_EVENT_ID_PATTERN = /^(?:0|[1-9][0-9]{0,14})$/;
