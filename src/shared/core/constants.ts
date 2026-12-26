/** Unanchored regex character class and repetition for a URL-safe opaque identifier segment (`1..128` chars). */
export const OPAQUE_ID_SEGMENT = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';

/** Anchored full-string regex pattern matching a single {@link OPAQUE_ID_SEGMENT}. */
export const OPAQUE_ID_PATTERN = `^${OPAQUE_ID_SEGMENT}$`;

/** Anchored regex pattern matching HTTPS URLs without embedded credentials, whitespace, or backslashes. */
export const HTTPS_URL_PATTERN = '^https://[^\\s/@\\\\?#]+(?:[/?#][^\\s\\\\]*)?$';

/** Same-origin tracker image bound to the repository, commit, blob and content digest. */
export const LOCAL_IMAGE_URL_PATTERN = '^/api/connectors/local/attachments/[0-9a-f-]{36}/[0-9a-f]{40}/[0-9a-f]{40}/[0-9a-f]{64}\\.(?:png|jpg|jpeg|webp|gif)$';

/** Anchored regex pattern matching ISO-8601 UTC timestamps ending with `Z` (`YYYY-MM-DDTHH:mm:ss[.sss]Z`). */
export const ISO_UTC_DATETIME_PATTERN = '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$';

/** Anchored regex pattern matching machine-readable `SCREAMING_SNAKE_CASE` problem and availability reason codes. */
export const REASON_CODE_PATTERN = '^[A-Z][A-Z0-9_]*$';

/** Anchored regex pattern matching query pagination limits in the inclusive range `1..100`. */
export const PAGINATION_LIMIT_PATTERN = '^(?:[1-9][0-9]?|100)$';

/** Maximum UTF-16 code-unit length accepted for wire HTTPS URLs. */
export const MAX_URL_LENGTH = 4096;

/** Maximum UTF-16 code-unit length accepted for opaque pagination cursors and OAuth state tokens. */
export const MAX_CURSOR_LENGTH = 2048;

/** Maximum UTF-16 code-unit length accepted for machine-readable reason and problem codes. */
export const MAX_REASON_CODE_LENGTH = 80;

/** Anchored regex pattern matching a 40-hex-character Git SHA-1 build revision. */
export const BUILD_REVISION_SHA_PATTERN = '^[a-f0-9]{40}$';

/** The product's version: three numbers with no leading zeros and nothing after them (`x.y.z`). */
export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** RFC 9457 default problem `type` URI for HTTP API error payloads. */
export const PROBLEM_TYPE_URI = 'about:blank';

/** Minimum HTTP status code valid on an {@link PROBLEM_TYPE_URI} API problem response. */
export const MIN_PROBLEM_HTTP_STATUS = 400;

/** Maximum HTTP status code valid on an {@link PROBLEM_TYPE_URI} API problem response. */
export const MAX_PROBLEM_HTTP_STATUS = 599;

/** Default per-side line ceiling for `lineDiff` before returning `null`. */
export const DEFAULT_DIFF_MAX_LINES = 2000;

/** Maximum insertions and deletions searched after grouping unmatched lines. */
export const MAX_DIFF_EDIT_LENGTH = 256;

/** Default maximum output length in UTF-16 characters for `formatLineDiff`. */
export const DEFAULT_DIFF_MAX_CHARS = 65_536;

/** Default number of unchanged context lines retained around each changed hunk in `formatLineDiff`. */
export const DEFAULT_DIFF_CONTEXT_LINES = 3;

/** Separator line emitted between non-adjacent hunks in `formatLineDiff`. */
export const DIFF_HUNK_SEPARATOR = '...';

/** Suffix appended when `formatLineDiff` output exceeds `maxChars`. */
export const DIFF_TRUNCATION_SUFFIX = '\n... (truncated)';

/** Anchored regex pattern for a lowercase 32-hex-character OpenTelemetry trace ID. */
export const TRACE_ID_PATTERN = '^[0-9a-f]{32}$';

/** Anchored regex pattern for a lowercase 16-hex-character OpenTelemetry span ID. */
export const SPAN_ID_PATTERN = '^[0-9a-f]{16}$';

/** Anchored regex pattern for lossless unsigned nanosecond epoch strings (`1..22` decimal digits). */
export const UNIX_NANO_PATTERN = '^\\d{1,22}$';

/** Anchored regex pattern for sanitized error class/type identifiers in telemetry records. */
export const SAFE_ERROR_TYPE_PATTERN = '^[A-Za-z][A-Za-z0-9_]{0,47}$';

/** Anchored regex pattern for sanitized error codes in telemetry records. */
export const SAFE_ERROR_CODE_PATTERN = '^[A-Z0-9_:-]{1,64}$';

/** Anchored regex pattern for telemetry cursor sequence query parameters (`0` or positive integer up to 15 digits). */
export const TELEMETRY_AFTER_SEQ_PATTERN = '^(?:0|[1-9][0-9]{0,14})$';

/** Anchored regex pattern for telemetry query page limits (`1..500`). */
export const TELEMETRY_LIMIT_PATTERN = '^(?:[1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$';

/** Maximum key length for sanitized server/sink telemetry attributes. */
export const MAX_TELEMETRY_ATTR_KEY_LENGTH = 80;

/** Maximum string value length for sanitized server/sink telemetry attributes. */
export const MAX_TELEMETRY_ATTR_VALUE_LENGTH = 160;

/** Maximum key length accepted on raw browser telemetry ingest attributes prior to sink truncation. */
export const MAX_BROWSER_ATTR_KEY_LENGTH = 128;

/** Maximum string value length accepted on raw browser telemetry ingest attributes prior to sink truncation. */
export const MAX_BROWSER_ATTR_VALUE_LENGTH = 512;

/** Maximum stack-frame entries retained on a `SafeErrorInfo` payload. */
export const MAX_SAFE_ERROR_FRAMES = 6;

/** Maximum character length per sanitized stack frame in `SafeErrorInfo`. */
export const MAX_SAFE_ERROR_FRAME_LENGTH = 200;

/** Maximum histogram bucket boundary count per metric record. */
export const MAX_METRIC_BUCKET_BOUNDARIES = 64;

/** Maximum histogram bucket count entries (`boundaries.length + 1`) per metric record. */
export const MAX_METRIC_BUCKET_COUNTS = 65;

/** Maximum character length for span event names and OpenTelemetry `service.name`. */
export const MAX_TELEMETRY_SERVICE_OR_EVENT_LENGTH = 120;

/** Maximum character length for span and metric instrument names. */
export const MAX_TELEMETRY_SIGNAL_NAME_LENGTH = 160;

/** Maximum span events attached to a single trace record. */
export const MAX_TRACE_EVENTS = 64;

/** Maximum causal span links attached to a single trace record. */
export const MAX_TRACE_LINKS = 32;

/** Maximum character length for UCUM/metric unit strings. */
export const MAX_METRIC_UNIT_LENGTH = 32;

/** Maximum character length for structured log event identifiers and telemetry `namePrefix` filters. */
export const MAX_LOG_EVENT_OR_PREFIX_LENGTH = 80;

/** Maximum character length for `serviceVersion` and `deploymentEnvironment` fields in telemetry config. */
export const MAX_TELEMETRY_ENV_OR_VERSION_LENGTH = 64;

/** Maximum character length for browser telemetry `ingestPath`. */
export const MAX_TELEMETRY_INGEST_PATH_LENGTH = 128;

/** Minimum allowed browser telemetry batch flush interval in milliseconds. */
export const MIN_TELEMETRY_FLUSH_INTERVAL_MS = 100;

/** Maximum allowed browser telemetry batch flush interval in milliseconds. */
export const MAX_TELEMETRY_FLUSH_INTERVAL_MS = 60_000;

/** Maximum number of browser telemetry records accepted in a single `/api/telemetry/ingest` request. */
export const MAX_TELEMETRY_INGEST_RECORDS = 50;

/** Maximum number of attachments permitted inside a single work-item attachment batch. */
export const ATTACHMENT_MAX_COUNT = 10;
