import {
  informationRecords,
  informationSections,
  type InformationRecord,
  type InformationRecordId,
  type InformationSectionId,
} from './information-content.js';
import { runtimeIds, type InformationRuntimeId } from './runtime-information.js';

export type { InformationRecordId, InformationSectionId } from './information-content.js';
export type { InformationRuntimeId } from './runtime-information.js';

export function matchingExcerpt(record: InformationRecord, query: string): string | null {
  const term = query.trim().toLowerCase();
  if (!term || [record.label, record.title].some((value) => value.toLowerCase().includes(term))) return null;
  const fields = record.fields.flatMap(({ label, value }) => [label, value]);
  for (const text of [record.summary, ...record.evidence, ...fields]) {
    const index = text.toLowerCase().indexOf(term);
    if (index < 0) continue;
    const start = Math.max(0, index - 60);
    const end = index + term.length + 60;
    return `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
  }
  return null;
}

/** Production stage identifier for stage-bound Information records. */
export type InformationStageId = NonNullable<InformationRecord['stage']>;

/** Step identifier in the 5-step thesis evidence chain. */
export type EvidenceChainStepId = 'intent' | 'route' | 'work' | 'review' | 'proof';

/** Arrow-key directions supported for keyboard navigation across the switchyard grid. */
export type SwitchyardDirection = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

/** Column definitions for the runtime capability comparison table. */
export const comparisonFields = [
  { key: 'repositorySupport', label: 'Repository support', group: 'Access', size: 'compact' },
  { key: 'recommendedUse', label: 'Best fit', group: 'Access', size: 'medium' },
  { key: 'sessionCreation', label: 'Session creation', group: 'Execution', size: 'wide' },
  { key: 'computeLocation', label: 'Compute location', group: 'Execution', size: 'compact' },
  { key: 'communication', label: 'Communication', group: 'Execution', size: 'medium' },
  { key: 'sessionModel', label: 'Session shape', group: 'Execution', size: 'wide' },
  { key: 'plan', label: 'Plan', group: 'Delivery', size: 'wide' },
  { key: 'review', label: 'Review', group: 'Delivery', size: 'wide' },
  { key: 'customizations', label: 'Customizations', group: 'Delivery', size: 'medium' },
  { key: 'pullRequestOutput', label: 'Pull-request output', group: 'Delivery', size: 'compact' },
] as const;

/** Coordinated accordion section and active record selection state. */
export interface InformationSelection {
  section: InformationSectionId;
  record: InformationRecordId;
}

const runtimeRecords: Readonly<Record<InformationRuntimeId, InformationRecordId>> = {
  github: 'github-managed',
  factory: 'factory-managed',
  byoc: 'byoc',
};

const runtimeStageRecords: Readonly<Record<InformationRuntimeId, Readonly<Record<'plan' | 'implement' | 'review', InformationRecordId>>>> = {
  github: { plan: 'github-plan', implement: 'github-implement', review: 'github-review' },
  factory: { plan: 'factory-direct', implement: 'factory-implement', review: 'factory-review' },
  byoc: { plan: 'byoc-plan', implement: 'byoc-implement', review: 'byoc-review' },
};

const switchyardLanes = runtimeIds.map((id): readonly InformationRecordId[] => {
  const { plan, implement, review } = runtimeStageRecords[id];
  return ['scope', 'runtime-contract', runtimeRecords[id], plan, implement, review, 'destination'];
});

/** Share only published record identifiers and the reading mode, never the local search text. */
export function informationHref(record: InformationRecordId, short: boolean): string {
  return `/information?record=${encodeURIComponent(record)}${short ? '&short=1' : ''}`;
}

/** Resolves the owning accordion section alongside `record`. */
export function selectionForRecord(record: InformationRecordId): InformationSelection {
  return { section: informationRecords[record].section, record };
}

/** Returns the default record opened when clicking an accordion `section` header. */
export function defaultRecordForSection(section: InformationSectionId): InformationRecordId {
  const definition = informationSections.find((candidate) => candidate.id === section);
  if (!definition) throw new Error(`Unknown Information section: ${section}`);
  return definition.defaultRecord;
}

/** Returns the focused runtime lane for `record`, or `null` for shared cross-runtime records. */
export function runtimeForRecord(record: InformationRecordId): InformationRuntimeId | null {
  return informationRecords[record].runtime;
}

/** Returns the top-level runtime summary record ID for `runtime`. */
export function recordForRuntime(runtime: InformationRuntimeId): InformationRecordId {
  return runtimeRecords[runtime];
}

/** Resolves the stage record for `stage`, preserving `runtime` focus on plan/implement/review stages. */
export function recordForStage(
  stage: InformationStageId,
  runtime: InformationRuntimeId | null,
): InformationRecordId {
  if (stage === 'scope') return 'scope';
  if (stage === 'deliver') return 'destination';
  return runtime ? runtimeStageRecords[runtime][stage] : 'production-path';
}

/** Maps `record` onto its corresponding step in the 5-step thesis evidence chain. */
export function evidenceStepForRecord(record: InformationRecordId): EvidenceChainStepId {
  if (record === 'factory' || record === 'scope') return 'intent';
  if (record === 'destination') return 'proof';
  if (
    record === 'runtime-contract'
    || record === 'github-managed'
    || record === 'factory-managed'
    || record === 'byoc'
  ) return 'route';
  if (informationRecords[record].stage === 'review') return 'review';
  return 'work';
}

/** Resolves the target record when clicking `step` in the thesis evidence chain. */
export function recordForEvidenceStep(
  step: EvidenceChainStepId,
  runtime: InformationRuntimeId | null,
): InformationRecordId {
  if (step === 'intent') return 'scope';
  if (step === 'route') return runtime ? recordForRuntime(runtime) : 'runtime-contract';
  if (step === 'work') return recordForStage('implement', runtime);
  if (step === 'review') return recordForStage('review', runtime);
  return 'destination';
}

/** Computes the adjacent switchyard station record in `direction`, or `null` at lane edges. */
export function switchyardNeighbor(
  current: InformationRecordId,
  direction: SwitchyardDirection,
): InformationRecordId | null {
  const location = findSwitchyardCell(current);
  if (!location) return null;
  const { row, col } = location;

  if (direction === 'ArrowLeft') {
    return col > 0 ? switchyardLanes[row]![col - 1]! : null;
  }
  if (direction === 'ArrowRight') {
    return col < switchyardLanes[row]!.length - 1 ? switchyardLanes[row]![col + 1]! : null;
  }
  if (col < 2 || col > 5) return null;
  const nextRow = direction === 'ArrowUp' ? row - 1 : row + 1;
  if (nextRow < 0 || nextRow >= switchyardLanes.length) return null;
  return switchyardLanes[nextRow]![col]!;
}

function findSwitchyardCell(record: InformationRecordId): { row: number; col: number } | null {
  // Shared nodes (origin, junction, destination) sit on the center lane (row 1).
  if (record === 'scope') return { row: 1, col: 0 };
  if (record === 'runtime-contract') return { row: 1, col: 1 };
  if (record === 'destination') return { row: 1, col: 6 };
  for (let row = 0; row < switchyardLanes.length; row += 1) {
    const col = switchyardLanes[row]!.indexOf(record);
    if (col !== -1) return { row, col };
  }
  return null;
}
