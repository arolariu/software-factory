/** HTTP route path for aggregated Insights analytics (`GET /api/insights`). */
export const INSIGHTS_ROUTE_PATH = '/api/insights';

/** HTTP route path for paginated Insights drill-down runs (`GET /api/insights/runs`). */
export const INSIGHTS_RUNS_ROUTE_PATH = '/api/insights/runs';

/** Domain-separation prefix for HMAC-signed Insights pagination cursors. */
export const INSIGHTS_CURSOR_HMAC_PREFIX = 'insights.';

/** Domain-separation prefix for HMAC-hashed Insights filter bindings. */
export const INSIGHTS_FILTER_HMAC_PREFIX = 'insights-filter.';

/** Base64url token validation pattern for encoded Insights cursor segments. */
export const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Default page size for `GET /api/insights/runs` when `limit` is omitted. */
export const DEFAULT_INSIGHTS_RUNS_LIMIT = 30;

/** Maximum individual run scatter points returned in `distribution.runPoints`. */
export const MAX_INSIGHTS_RUN_POINTS = 200;

/** Maximum highest-cost runs returned in `topRuns`. */
export const MAX_INSIGHTS_TOP_RUNS = 10;

/** Canonical model label used when session model attribution is unknown or unverified. */
export const UNKNOWN_MODEL_LABEL = 'Unknown';
