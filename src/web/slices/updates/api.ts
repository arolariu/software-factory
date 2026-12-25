import type { UpdateDto } from '../../../shared/slices/updates/schemas.js';
import { readPortal, sendStore } from '../../shell/http/client.js';

/** What is known about a newer release, without asking GitHub. */
export const readUpdate = (signal: AbortSignal): Promise<UpdateDto> => readPortal<UpdateDto>('/api/updates', signal);

/** Asks GitHub now, and returns what the server knows after that. */
export async function checkUpdateNow(signal: AbortSignal): Promise<UpdateDto> {
  const update = await sendStore<UpdateDto>('/api/updates/check', 'POST', undefined, signal);
  if (!update) throw new Error('Empty answer to the update check');
  return update;
}
