/** Ordered activity verbosity level names from `1` (`error`) to `5` (`trace`). */
export const ACTIVITY_LEVEL_NAMES = ['error', 'warn', 'info', 'debug', 'trace'] as const;
export type ActivityLevelName = (typeof ACTIVITY_LEVEL_NAMES)[number];
export type ActivityLevel = 1 | 2 | 3 | 4 | 5;

/** Allowed semantic categories for unified run activity events. */
export const ACTIVITY_CATEGORIES = [
  'lifecycle',
  'tool',
  'subagent',
  'skill',
  'message',
  'reasoning',
  'permission',
  'hook',
  'mcp',
  'context',
  'usage',
  'error',
  'other',
] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

/** Allowed execution statuses for unified run activity events. */
export const ACTIVITY_STATUSES = [
  'running',
  'succeeded',
  'failed',
  'denied',
  'cancelled',
  'info',
] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];

/** Allowed runtime origin sources for unified run activity events. */
export const RUNTIME_SOURCES = [
  'factory_managed',
  'byoc',
  'github_managed',
  'engine',
] as const;
export type RuntimeSource = (typeof RUNTIME_SOURCES)[number];

const LEVEL_TO_NUMBER: Readonly<Record<ActivityLevelName, ActivityLevel>> = {
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

const NUMBER_TO_LEVEL: Readonly<Record<ActivityLevel, ActivityLevelName>> = {
  1: 'error',
  2: 'warn',
  3: 'info',
  4: 'debug',
  5: 'trace',
};

/** Maps a named activity level (`error`..`trace`) to its numeric SQLite representation (`1`..`5`). */
export function levelToNumber(level: ActivityLevelName): ActivityLevel {
  return LEVEL_TO_NUMBER[level];
}

/** Maps a numeric SQLite activity level (`1`..`5`) back to its wire level name (`error`..`trace`). */
export function numberToLevel(level: ActivityLevel): ActivityLevelName {
  return NUMBER_TO_LEVEL[level];
}

export interface ActivityEventInput {
  runId: string;
  pieceId?: string | null;
  sessionRowId?: string | null;
  runtimeSource: RuntimeSource;
  eventId: string;
  sourceVersion?: string | null;
  parentEventId?: string | null;
  sdkType: string;
  category: ActivityCategory;
  level: ActivityLevel;
  status: ActivityStatus;
  title: string;
  payload: Record<string, unknown>;
  occurredAt?: number;
}

export type NewActivityEvent = ActivityEventInput;

export interface ActivityEventRecord {
  seq: number;
  runId: string;
  pieceId: string | null;
  sessionRowId: string | null;
  runtimeSource: RuntimeSource;
  eventId: string;
  sourceVersion: string | null;
  parentEventId: string | null;
  sdkType: string;
  category: ActivityCategory;
  level: ActivityLevel;
  status: ActivityStatus;
  title: string;
  payload: Record<string, unknown>;
  occurredAt: number;
}

export interface ActivityEventQuery {
  minLevel?: ActivityLevel | ActivityLevelName;
  categories?: readonly ActivityCategory[];
  sessionRowId?: string;
  pieceId?: string;
  afterSeq?: number;
  beforeSeq?: number;
  tail?: boolean;
  limit?: number;
}

export type ActivityLevelCounts = Record<ActivityLevelName, number>;

/** Synchronous ingestion port persisting normalized activity events and publishing post-commit notifications. */
export interface ActivityIngestPort {
  record(input: ActivityEventInput): ActivityEventRecord | null;
  recordMany(inputs: readonly ActivityEventInput[]): ActivityEventRecord[];
  finalize(runId: string, state: string, at?: number): void;
}
