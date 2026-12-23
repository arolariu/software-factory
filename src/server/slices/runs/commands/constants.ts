import type { FileCommitProvenanceReason } from '../../artifacts/module.js';
import { RUN_STATES } from '../constants.js';
import { isTerminal } from '../states.js';
import type { RunState } from '../types.js';

/** Heartbeat freshness window (`5` minutes) within which a remote device is flagged as potentially still active. */
export const LIVE_HEARTBEAT_WINDOW_MS = 5 * 60_000;

/** Maps artifact commit provenance outcomes to wire reason codes (`null` when verified). */
export const PROVENANCE_REASON_CODES: Readonly<Record<FileCommitProvenanceReason, string | null>> = {
  verified_owner: null,
  unsigned_commit: 'UNSIGNED_COMMIT',
  different_author: 'DIFFERENT_AUTHOR',
  not_found: 'NOT_FOUND',
  provider_error: 'PROVIDER_ERROR',
};

/** Run states that pause into `needs_attention` (`LOCAL_SESSION_TRANSFERRED`) when a `factory_managed` run is taken over. */
export const RESUMABLE_RUN_STATES: ReadonlySet<RunState> = new Set<RunState>([
  'planning',
  'awaiting_approval',
  'filing',
  'working',
  'waiting_for_merge',
  'resolving_conflicts',
  'ready_for_review',
  'stopping',
]);

/** Non-terminal run states eligible for owner-initiated `stop` transitions. */
export const NONTERMINAL_RUN_STATES: readonly RunState[] = RUN_STATES.filter((state) => !isTerminal(state));

/** Maximum combined character length (`4,000`) for accumulated planner retry feedback. */
export const MAX_PLANNING_FEEDBACK_CHARS = 4_000;

/** Maximum sanitized UTF-16 length (`4,000`) for takeover instructions and guidance fields. */
export const MAX_TAKEOVER_GUIDANCE_CHARS = 4_000;

/** Maximum sanitized UTF-16 length (`120`) for piece titles in takeover previews. */
export const MAX_TAKEOVER_PIECE_TITLE_CHARS = 120;

/** Maximum sanitized UTF-16 length (`64`) for device labels in takeover snapshots. */
export const MAX_TAKEOVER_DEVICE_NAME_CHARS = 64;

/** Maximum UTF-16 length (`128`) for device instance identifiers in takeover snapshots. */
export const MAX_TAKEOVER_DEVICE_ID_CHARS = 128;

/** Maximum UTF-16 length (`200`) for takeover activity labels. */
export const MAX_TAKEOVER_ACTIVITY_LABEL_CHARS = 200;

/** Maximum piece retry-guidance entries (`20`) surfaced on `takeover-preview`. */
export const MAX_TAKEOVER_PREVIEW_PIECES = 20;

/** Subject prefix for GitHub `@copilot` conflict-resolution mention effects. */
export const CONFLICT_MENTION_PREFIX = 'mention:resolve-conflicts:';
