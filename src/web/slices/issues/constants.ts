import type { DraftFailureCategory } from '../../../shared/slices/issues/draft.js';

/** Polling interval in milliseconds while issue snapshots or edits are settling (`4s`). */
export const ISSUES_POLL_MS = 4_000;

/** Time window queried on `/api/runs` to detect duplicate local/remote active runs (`7d`). */
export const OVERVIEW_RUNS_WINDOW = '7d';

/** Staged progress timer delays in milliseconds during whole-draft AI generation (`2s`, `5s`). */
export const AI_PROGRESS_DELAYS_MS = [2_000, 5_000] as const;

/** Stage status labels displayed while whole-draft AI generation is running. */
export const AI_ASSIST_STAGES = [
  'Extracting repository context…',
  'Ranking relevant guidance…',
  'Building your draft…',
] as const;

/** Progress bar percentage values corresponding to {@link AI_ASSIST_STAGES}. */
export const AI_ASSIST_PROGRESS = [20, 55, 85] as const;

/** Chunk size in bytes used when encoding binary screenshot files into base64 strings (`32 KiB`). */
export const BASE64_ENCODE_CHUNK_BYTES = 0x8000;

/** Maximum number of recent comments displayed inline in `IssueDetailPane.svelte` (`5`). */
export const RECENT_COMMENTS_DISPLAY_LIMIT = 5;

/** Default maximum number of selectable items in `ChoicePicker.svelte` (`20`). */
export const DEFAULT_CHOICE_PICKER_MAX = 20;

/** Maximum number of labels selectable in `IssueEditDialog.svelte` (`100`). */
export const EDIT_DIALOG_LABELS_MAX = 100;

/** Maximum number of labels sent to whole-draft AI endpoints (`10`). */
export const COMPOSER_WHOLE_DRAFT_MAX_LABELS = 10;

/** Maximum character length for AI prompts in the composer and edit dialog (`4,000`). */
export const COMPOSER_PROMPT_MAX_LENGTH = 4_000;

/** Maximum character length for issue titles in the composer and edit dialog (`256`). */
export const COMPOSER_TITLE_MAX_LENGTH = 256;

/** Maximum character length sent to or accepted from AI draft endpoints (`20,000`). */
export const COMPOSER_DRAFT_BODY_MAX_LENGTH = 20_000;

/** Maximum character length for issue descriptions when saving edits (`65,536`). */
export const COMPOSER_BODY_MAX_LENGTH = 65_536;

/** Maps server `DRAFT_*` problem codes to shared {@link DraftFailureCategory} values. */
export const DRAFT_PROBLEM_CATEGORIES: Record<string, DraftFailureCategory> = {
  DRAFT_INVALID_RESPONSE: 'invalid_response',
  DRAFT_TIMEOUT: 'timeout',
  DRAFT_NETWORK: 'network',
  DRAFT_AUTH: 'auth',
  DRAFT_RATE_LIMIT: 'rate_limit',
  DRAFT_QUOTA: 'quota',
  DRAFT_CANCELLED: 'cancelled',
  DRAFT_INVALID_INPUT: 'invalid_input',
  DRAFT_UNKNOWN: 'unknown',
};
