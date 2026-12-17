import type { ModelProvider } from '../../../shared/slices/insights/analytics.js';

/** API endpoint path for aggregated Insights summary queries. */
export const INSIGHTS_API_PATH = '/api/insights';

/** API endpoint path for paginated Insights drill-down run queries. */
export const INSIGHTS_RUNS_API_PATH = '/api/insights/runs';

/** Client-side request timeout (`30` seconds) for `GET /api/insights`. */
export const INSIGHTS_REQUEST_TIMEOUT_MS = 30_000;

/** Background polling interval (`30` seconds) when the Insights tab is visible and idle. */
export const INSIGHTS_POLL_INTERVAL_MS = 30_000;

/** Default initial height (`306px`) of the resizable Matching Runs evidence drawer. */
export const INSIGHTS_DRAWER_INITIAL_HEIGHT_PX = 306;

/** Ordered stage keys rendered across Insights charts and matrices. */
export const INSIGHTS_STAGE_ORDER = [
  'planning',
  'implementation',
  'review',
  'merge_conflict_solving',
  'unknown',
] as const;

/** Human-readable provider labels keyed by {@link ModelProvider}. */
export const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  xai: 'xAI',
  microsoft: 'Microsoft',
  other: 'Other',
  unknown: 'Unknown',
} satisfies Record<ModelProvider, string>;

/** Human-readable full pipeline stage labels. */
export const STAGE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  planning: 'Planning',
  implementation: 'Implementation',
  review: 'Review',
  merge_conflict_solving: 'Merge-conflict solving',
  unknown: 'Unknown',
};

/** Compact pipeline stage labels for Sankey node headers. */
export const STAGE_SHORT_NAMES: Readonly<Record<string, string>> = {
  planning: 'Planning',
  implementation: 'Implementation',
  review: 'Review',
  merge_conflict_solving: 'Merge-conflict',
  unknown: 'Unknown',
};

/** Chart color palette keyed by pipeline stage ID. */
export const STAGE_COLORS: Readonly<Record<string, string>> = {
  planning: '#2f5fa7',
  implementation: '#413a9d',
  review: '#7c74d6',
  merge_conflict_solving: '#5a6a8a',
  unknown: '#8387a8',
};

/** Human-readable runtime labels keyed by work mode. */
export const RUNTIME_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  github_managed: 'GitHub-managed',
  factory_managed: 'Factory-managed',
  byoc: 'BYOC',
};

/** Chart color palette keyed by work mode. */
export const RUNTIME_COLORS: Readonly<Record<string, string>> = {
  github_managed: '#413a9d',
  factory_managed: '#2f5fa7',
  byoc: '#2456a5',
};

/** Cycling chart color palette for attributed models. */
export const MODEL_COLOR_PALETTE = ['#413a9d', '#2f5fa7', '#5a6a8a', '#2f7d4a', '#7c74d6'] as const;

/** USD conversion factor per AI credit (`1` credit ≈ `$0.01` USD). */
export const USD_PER_AI_CREDIT = 0.01;
