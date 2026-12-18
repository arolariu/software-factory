/** Session-storage key storing the active repository `repoId` filter across portal views. */
export const SCOPE_STORAGE_KEY = 'factory.scope';

/** Session-storage key storing the most recently visited `/connections/:id/...` workbench path. */
export const LAST_WORKBENCH_STORAGE_KEY = 'factory.last-workbench';

/** Local-storage key storing the owner's single-key shortcut preference (`'on' | 'modifier' | 'off'`). */
export const SHORTCUT_STORAGE_KEY = 'factory.shortcuts';

/** Browser display preferences only; do not add document or input state. */
export const DISPLAY_KEYS = {
  rail: 'sf.rail.collapsed', density: 'sf.list.density', panes: 'sf.panes', files: 'sf.runFiles', merge: 'sf.mergeMethod',
} as const;

/** Default single-key keyboard shortcut mode when no valid preference is stored. */
export const DEFAULT_SHORTCUT_MODE = 'on' as const;

/** Background polling interval in milliseconds for online BYOC runner counts in the shell rail. */
export const RUNNERS_POLL_MS = 30_000;

/** Background polling interval in milliseconds for weekly runs and attention summary pills in the shell chrome. */
export const SUMMARY_POLL_MS = 30_000;

/** Periodic repository access verification interval in milliseconds while the portal tab is open (`10` minutes). */
export const ACCESS_CHECK_INTERVAL_MS = 600_000;

/** Maximum elapsed milliseconds between `G` and a target letter in a two-key navigation chord. */
export const SHORTCUT_SEQUENCE_TIMEOUT_MS = 1_500;

/** Minimum horizontal scroll delta in CSS pixels for Left/Right arrow scrolling on overflow containers. */
export const KEYBOARD_SCROLL_MIN_STEP_PX = 48;

/** Resize increment in CSS pixels per arrow keypress on a focusable {@link PaneDivider}. */
export const PANE_DIVIDER_KEYBOARD_STEP_PX = 8;

/** Expanded desktop rail geometry in CSS pixels; viewport clamps never replace the saved preference. */
export const RAIL_MIN_WIDTH_PX = 192;
export const RAIL_DEFAULT_WIDTH_PX = 208;
export const RAIL_MAX_WIDTH_PX = 420;
export const RAIL_MAX_VIEWPORT_RATIO = 0.5;
export const RAIL_WIDTH_KEY = 'rail.width';

/** Viewport media query above which the navigation rail docks inline instead of opening as a modal drawer. */
export const WIDE_SHELL_MEDIA_QUERY = '(min-width: 768px)';

/** Default auto-dismissal duration in milliseconds for success notifications and queued action toasts. */
export const TOAST_DEFAULT_DURATION_MS = 5_000;

/** Auto-dismissal duration in milliseconds for error notifications in `ToastController`. */
export const TOAST_ERROR_DURATION_MS = 10_000;

/** Shared reactive wall-clock tick interval in milliseconds for relative `<When>` timestamps. */
export const CLOCK_TICK_INTERVAL_MS = 1_000;

/** Time to show clipboard confirmation before restoring the action label. */
export const COPY_FEEDBACK_MS = 1_600;

/** Pointer intent and transfer times; keyboard help is immediate. */
export const TOOLTIP_DELAY_MS = 180;
export const TOOLTIP_WARM_MS = 400;
export const TOOLTIP_LEAVE_MS = 140;

/** Default zoom percentage for rendered Mermaid SVG diagrams. */
export const MERMAID_DEFAULT_ZOOM_PCT = 100;

/** Minimum zoom percentage permitted on rendered Mermaid SVG diagrams. */
export const MERMAID_MIN_ZOOM_PCT = 60;

/** Maximum zoom percentage permitted on rendered Mermaid SVG diagrams. */
export const MERMAID_MAX_ZOOM_PCT = 180;

/** Zoom step percentage applied per Zoom In / Zoom Out click on Mermaid SVG diagrams. */
export const MERMAID_ZOOM_STEP_PCT = 20;

/** Number of server-reported nano-AIU units in one AI credit (`1e9`). */
export const NANO_AIU_PER_CREDIT = 1_000_000_000;

/** Estimated US dollar value of one measured AI credit (`$0.01`). */
export const USD_PER_AI_CREDIT = 0.01;

/** Smallest positive credit or USD display threshold before showing a `< 0.01` lower bound. */
export const MIN_DISPLAY_CREDIT_AMOUNT = 0.01;

/** Duration of one second in milliseconds. */
export const SECOND_MS = 1_000;

/** Duration of one minute in milliseconds. */
export const MINUTE_MS = 60 * SECOND_MS;

/** Duration of one hour in milliseconds. */
export const HOUR_MS = 60 * MINUTE_MS;

/** Duration of one 24-hour day in milliseconds. */
export const DAY_MS = 24 * HOUR_MS;
