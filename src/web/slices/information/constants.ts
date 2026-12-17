/** Canonical runtime lane identifiers presented in the Information switchyard and comparison matrix. */
export const INFORMATION_RUNTIME_IDS = ['github', 'factory', 'byoc'] as const;

/** Default Information record opened when navigating to `/information`. */
export const DEFAULT_INFORMATION_RECORD = 'runtime-contract' as const;

/** Ordered five-step evidence chain buttons displayed in the Information thesis banner. */
export const EVIDENCE_CHAIN_STEPS = [
  {
    id: 'intent',
    label: 'Intent',
    accessibleLabel: 'Step 1: Intent — open work item record',
  },
  {
    id: 'route',
    label: 'Route',
    accessibleLabel: 'Step 2: Route — open runtime contract',
  },
  {
    id: 'work',
    label: 'Work',
    accessibleLabel: 'Step 3: Work — open production work stage',
  },
  {
    id: 'review',
    label: 'Review',
    accessibleLabel: 'Step 4: Review — open review stage',
  },
  {
    id: 'proof',
    label: 'Proof',
    accessibleLabel: 'Step 5: Proof — open pull request record',
  },
] as const;

/** Ordered five-stage production rail displayed at the bottom of each Information record. */
export const PRODUCTION_STAGES = [
  { id: 'scope', label: 'Scope' },
  { id: 'plan', label: 'Plan' },
  { id: 'implement', label: 'Implement' },
  { id: 'review', label: 'Review' },
  { id: 'deliver', label: 'Deliver' },
] as const;

/** Filter group labels above the scrollable runtime comparison table. */
export const COMPARISON_FIELD_GROUPS = [
  'All fields',
  'Access',
  'Execution',
  'Delivery',
] as const;

/** Default selected filter group for the runtime comparison table. */
export const DEFAULT_COMPARISON_FIELD_GROUP = 'All fields' as const;

/** Safety fallback timeout (ms) clearing outgoing record transition layers if `animationend` is skipped. */
export const RECORD_TRANSITION_CLEANUP_MS = 2_000;

/** Minimum horizontal scroll offset (px) before left/right gradient scroll cues appear. */
export const SCROLL_CUE_THRESHOLD_PX = 4;

/** Media query detecting user preference for reduced motion in Information transitions. */
export const REDUCED_MOTION_MEDIA_QUERY = '(prefers-reduced-motion: reduce)';

/** Short display names per runtime used in the switchyard status bar and legend. */
export const SWITCHYARD_RUNTIME_NAMES = {
  github: 'GitHub-managed',
  factory: 'Factory-managed',
  byoc: 'BYOC',
} as const;

/** SVG vector route paths connecting origin, runtime junction, stage lanes, and pull-request destination. */
export const SWITCHYARD_ROUTES = [
  {
    id: 'github',
    label: 'GitHub-managed route',
    path: 'M 90 150 H 276 L 340 58 H 960 L 1020 150 H 1110',
  },
  {
    id: 'factory',
    label: 'Factory-managed route',
    path: 'M 90 150 H 1110',
  },
  {
    id: 'byoc',
    label: 'BYOC route',
    path: 'M 90 150 H 276 L 340 242 H 960 L 1020 150 H 1110',
  },
] as const;
