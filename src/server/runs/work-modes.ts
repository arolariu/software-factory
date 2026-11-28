import { ApiFailure } from '../http/problems.js';
import type { WorkModeStrategy } from './phase.js';
import type { WorkMode } from './types.js';

// A stub: neither work mode runs implementers yet.
export function createWorkMode(_mode: WorkMode): WorkModeStrategy {
  const unavailable = async (): Promise<never> => { throw new ApiFailure('CAPABILITY_UNAVAILABLE'); };
  return { start: unavailable, observe: unavailable, followUp: unavailable, retry: unavailable };
}
