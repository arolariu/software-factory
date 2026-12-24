import type { AnalyticsTimeRange } from '../../../shared/slices/insights/analytics.js';

/** Default rolling window selected when opening the Overview page. */
export const DEFAULT_OVERVIEW_RANGE: AnalyticsTimeRange = '7d';

/** Background polling interval (ms) for `/api/runs` overview metrics while visible. */
export const OVERVIEW_POLL_MS = 30_000;

/** Maximum in-flight runs rendered in the Overview table before overflowing to `/runs`. */
export const MAX_VISIBLE_IN_FLIGHT_RUNS = 8;

/** Placeholder skeleton metric slots rendered while Overview metrics are loading. */
export const OVERVIEW_LOADING_SLOTS = [0, 1, 2, 3, 4, 5] as const;

/** Design-token chart palette assigned to ranked models in the Overview model-mix card. */
export const OVERVIEW_MODEL_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
] as const;

/** SVG `viewBox` width (px) for the daily credits bar chart. */
export const CREDITS_CHART_WIDTH = 280;

/** SVG `viewBox` height (px) for the daily credits bar chart. */
export const CREDITS_CHART_HEIGHT = 92;

/** Baseline Y coordinate (px) of the daily credits bar chart plot area. */
export const CREDITS_PLOT_BOTTOM = 72;

/** Top Y coordinate (px) of the daily credits bar chart plot area. */
export const CREDITS_PLOT_TOP = 8;

/** Minimum visible bar height (px) for positive non-zero credit buckets. */
export const CREDITS_MIN_BAR_HEIGHT_PX = 4;

/** Maximum bar width (px) per day bucket in the daily credits chart. */
export const CREDITS_MAX_BAR_WIDTH_PX = 28;

/** Ratio of horizontal bucket slot allocated to the bar body versus gutter spacing. */
export const CREDITS_BAR_SLOT_RATIO = 0.72;

/** Bucket count threshold at or below which weekday abbreviations are shown on every bar. */
export const CREDITS_SHORT_SERIES_MAX_DAYS = 7;

/** Canonical `YYYY-MM-DD` date bucket pattern returned by `/api/runs` for multi-day ranges. */
export const ISO_DATE_BUCKET_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
