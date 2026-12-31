import type { InformationConfigurationDto, InformationDefaultsDto, InformationImpactDto, InformationProposalDto,
  SaveInformationConfigurationDto, SaveInformationDefaultsDto } from '../../../shared/slices/repository-information/configuration.js';
import type { InformationCommandDto, InformationDiscoveryDto, InformationDiscoveryProblemDto,
  InformationPageDto, InformationSelectionDto, InformationStatusDto, PackCommandDto, PackPlanDto, PackProblemDto,
  PackProgressDto, PackReviewDto, PackSelectionDto, PackStorageDto,
} from '../../../shared/slices/repository-information/schemas.js';
import { readPortal, sendStore } from '../../shell/http/client.js';

const url = (id: string) => `/api/connections/${encodeURIComponent(id)}/repository-information`;
const defaults = '/api/repository-information/defaults';
const packs = '/api/repository-information/packs';

async function change<T>(path: string, method: 'POST' | 'PUT', body: object, signal: AbortSignal) {
  const response = await sendStore<T>(path, method, body, signal);
  if (!response) throw new Error('Missing Information response');
  return response;
}

export function readConfiguration(id: string, signal: AbortSignal) {
  return readPortal<InformationConfigurationDto>(`${url(id)}/configuration`, signal);
}

export function saveConfiguration(id: string, input: SaveInformationConfigurationDto, signal: AbortSignal) {
  return change<InformationConfigurationDto>(`${url(id)}/configuration`, 'PUT', input, signal);
}

export function readDefaults(signal: AbortSignal) {
  return readPortal<InformationDefaultsDto>(defaults, signal);
}

export function previewDefaults(input: InformationProposalDto, signal: AbortSignal) {
  return change<InformationImpactDto>(`${defaults}/preview`, 'POST', input, signal);
}

export function saveDefaults(input: SaveInformationDefaultsDto, signal: AbortSignal) {
  return change<InformationDefaultsDto>(defaults, 'PUT', input, signal);
}

export function readStorage(signal: AbortSignal) {
  return readPortal<PackStorageDto | PackProblemDto>(packs, signal);
}

export function reviewPack(input: PackSelectionDto, signal: AbortSignal) {
  return change<PackReviewDto | PackProblemDto>(`${packs}/plan`, 'POST', input, signal);
}

export function startPack(input: PackCommandDto, signal: AbortSignal) {
  return change<PackProgressDto | PackProblemDto>(`${packs}/operations`, 'POST', input, signal);
}

export function readProgress(id: string, signal: AbortSignal) {
  return readPortal<PackProgressDto>(`${packs}/operations/${encodeURIComponent(id)}`, signal);
}

export function cancelDownload(id: string, signal: AbortSignal) {
  return change<PackProgressDto>(`${packs}/operations/${encodeURIComponent(id)}/cancel`, 'POST', {}, signal);
}

export function readIndex(id: string, signal: AbortSignal) {
  return readPortal<InformationStatusDto>(url(id), signal);
}

export async function discoverIndex(id: string, signal: AbortSignal, page?: InformationPageDto) {
  const result = await sendStore<InformationDiscoveryDto | InformationDiscoveryProblemDto>(
    `${url(id)}/discover`, 'POST', page ?? {}, signal);
  if (!result) throw new Error('Missing repository inventory');
  return result;
}

export async function planIndex(id: string, selection: InformationSelectionDto, signal: AbortSignal) {
  const result = await sendStore<PackPlanDto | InformationDiscoveryProblemDto>(`${url(id)}/plan`, 'POST', selection, signal);
  if (!result) throw new Error('Missing language pack review');
  return result;
}

async function post(path: string, body: object, signal: AbortSignal) {
  const status = await sendStore<InformationStatusDto>(path, 'POST', body, signal);
  if (!status) throw new Error('Missing repository index status');
  return status;
}

export function startIndex(id: string, command: InformationCommandDto, signal: AbortSignal) {
  return post(`${url(id)}/operations`, command, signal);
}

export function recheckIndex(id: string, signal: AbortSignal) {
  return post(`${url(id)}/recheck`, {}, signal);
}

export function cancelIndex(id: string, operationId: string, signal: AbortSignal) {
  return post(`${url(id)}/operations/${encodeURIComponent(operationId)}/cancel`, {}, signal);
}
