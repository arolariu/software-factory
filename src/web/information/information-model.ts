import {
  informationRecords,
  informationSections,
  type InformationRecordId,
  type InformationSectionId,
} from './information-content.js';
import type { InformationRuntimeId } from './runtime-information.js';

export type { InformationRecordId, InformationSectionId } from './information-content.js';
export type { InformationRuntimeId } from './runtime-information.js';

export interface InformationSelection {
  section: InformationSectionId;
  record: InformationRecordId;
}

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
