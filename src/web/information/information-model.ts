import {
  informationRecords,
  informationSections,
  type InformationRecordId,
  type InformationSectionId,
} from './information-content.js';
import type { InformationRuntimeId } from './runtime-information.js';

export type { InformationRecordId, InformationSectionId } from './information-content.js';
export type { InformationRuntimeId } from './runtime-information.js';

export type InformationStageId = 'scope' | 'plan' | 'implement' | 'review' | 'deliver';
export type EvidenceChainStepId = 'intent' | 'route' | 'work' | 'review' | 'proof';
export type SwitchyardDirection = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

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

const switchyardLanes: readonly (readonly InformationRecordId[])[] = [
  ['scope', 'runtime-contract', 'github-managed', 'github-plan', 'github-implement', 'github-review', 'destination'],
  ['scope', 'runtime-contract', 'factory-managed', 'factory-direct', 'factory-implement', 'factory-review', 'destination'],
  ['scope', 'runtime-contract', 'byoc', 'byoc-plan', 'byoc-implement', 'byoc-review', 'destination'],
];

export function selectionForRecord(record: InformationRecordId): InformationSelection {
  return { section: informationRecords[record].section, record };
}

export function defaultRecordForSection(section: InformationSectionId): InformationRecordId {
  const definition = informationSections.find((candidate) => candidate.id === section);
  if (!definition) throw new Error(`Unknown Information section: ${section}`);
  return definition.defaultRecord;
}

export function runtimeForRecord(record: InformationRecordId): InformationRuntimeId | null {
  return informationRecords[record].runtime;
}

export function recordForRuntime(runtime: InformationRuntimeId): InformationRecordId {
  return runtimeRecords[runtime];
}

export function recordForStage(
  stage: InformationStageId,
  runtime: InformationRuntimeId | null,
): InformationRecordId {
  if (stage === 'scope') return 'scope';
  if (stage === 'deliver') return 'destination';
  return runtime ? runtimeStageRecords[runtime][stage] : 'production-path';
}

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
