import type { InformationCommandDto, InformationDiscoveryDto, InformationDiscoveryProblemDto,
  InformationPageDto, InformationSelectionDto, InformationStatusDto, PackPlanDto } from '../../../shared/slices/repository-information/schemas.js';
import { readPortal, sendStore } from '../../shell/http/client.js';

const url = (id: string) => `/api/connections/${encodeURIComponent(id)}/repository-information`;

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
