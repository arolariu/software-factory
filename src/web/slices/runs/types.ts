import type { RunActivityCategoryDto, RunActivityEventDto, RunActivityLevelDto, RunActivityStatusDto, RunDetailDto, RunPullDto, RunsOverviewDto, StartRunDto } from '../../../shared/slices/runs/schemas.js';
import type { AnalyticsTimeRange } from '../../../shared/slices/insights/analytics.js';
import type { RUN_DETAIL_TABS } from './constants.js';

/** Launch configuration before the queue binds a request ID, issue and connection. */
export type RunLaunch = Omit<StartRunDto, 'startRequestId' | 'workItemKey' | 'expectedConnectionGeneration'>;

/** The queue owns the command even when its configuration panel is closed. */
export interface RunLaunchControl {
  state: 'starting' | 'retry' | undefined;
  retryHint?: string | undefined;
  accessUnverified(): void;
  start(launch: RunLaunch): void;
  retry(): void;
}

/** Pull-request merge strategy supported by `POST /api/runs/:id/merge`. */
export type MergeMethod = 'squash' | 'merge' | 'rebase';

/** Cross-repository runs overview DTO returned by `GET /api/runs`. */
export type RunsOverview = RunsOverviewDto;

/** Time-range filter identifier shared across Overview, Runs, and Insights. */
export type TimeRange = AnalyticsTimeRange;

/** Enriched run summary row inside `RunsOverview['runs']`. */
export type ControlRoomRun = RunsOverview['runs'][number];

/** Cross-device run ownership metadata (`owned` vs `mirrored`). */
export type RunOwnership = NonNullable<ControlRoomRun['ownership']>;

/** Actionable owner decision or recovery item on a run. */
export type PendingItem = ControlRoomRun['pendingItems'][number];

/** Pipeline stage identifier for a run card. */
export type RunStage = ControlRoomRun['stage'];

/** Full run detail DTO returned by `GET /api/runs/:id`. */
export type RunDetail = RunDetailDto;

/** Single piece entry on `RunDetail['pieces']`. */
export type Piece = RunDetail['pieces'][number];

/** Single plan revision entry on `RunDetail['revisions']`. */
export type Revision = NonNullable<RunDetail['revisions']>[number];

/** Live GitHub pull-request inspection DTO inside `GET /api/runs/:id/pull`. */
export type LivePull = NonNullable<RunPullDto['pull']>;

/** Active tab identifier on `RunDetailPage`. */
export type TabId = (typeof RUN_DETAIL_TABS)[number];

/** Visual status state of a station in the 6-stage `RunDetailPage` progress strip. */
export type StationState = 'done' | 'active' | 'decision' | 'future' | 'failed' | 'skipped';

/** Single stage descriptor in the `RunDetailPage` progress strip. */
export interface Station {
  id: string;
  label: string;
  state: StationState;
  fact: string;
}

/** Deduplicated CI check entry rendered on `RunDetailPage`. */
export interface GroupedCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
  count: number;
}

/** Connection state of the live run activity stream. */
export type ActivityConnectionState = 'connecting' | 'live' | 'reconnecting' | 'polling' | 'closed';

/** Activity verbosity level name. */
export type ActivityLevelName = RunActivityLevelDto;

/** Activity event category name. */
export type ActivityCategory = RunActivityCategoryDto;

/** Activity event outcome status. */
export type ActivityStatus = RunActivityStatusDto;

/** Runtime source emitting an activity event. */
export type RuntimeSource = RunActivityEventDto['runtimeSource'];

/** Filter and view-mode state bound to `RunActivityTab`. */
export interface ActivityFilters {
  minLevel: ActivityLevelName;
  selectedCategories: ActivityCategory[];
  pieceFilter: string | null;
  viewMode: 'timeline' | 'raw';
  collapsed: boolean;
}

/** Hierarchically folded activity timeline node built from raw `runActivityEvent` frames. */
export interface FoldedActivityNode {
  key: string;
  eventId: string;
  parentEventId: string | null;
  firstSeq: number;
  lastSeq: number;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  level: ActivityLevelName;
  category: ActivityCategory;
  status: ActivityStatus;
  sdkType: string;
  title: string;
  pieceId: string | null;
  sessionRowId: string | null;
  runtimeSource: RuntimeSource;
  payload: Record<string, unknown>;
  rawEvents: RunActivityEventDto[];
  children: FoldedActivityNode[];
  orphanParentId: string | null;
}
