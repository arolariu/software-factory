import { opaqueIdSegment } from '../../../shared/core/opaque-id.js';
import type { StartTask } from '../../../shared/slices/tasks/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';

/** Validated model and optional reasoning-effort override for a supervised task start. */
export type LaunchPreferences = { model: string; reasoningEffort?: string };

const choice = new RegExp(`^${opaqueIdSegment}$`);

/** Returns `true` when `value` is a safe opaque model or reasoning-effort identifier. */
export const isLaunchChoice = (value: string) => choice.test(value);

/**
 * Validates `StartTask['overrides']`, rejecting unsupported `featureBranch`/`extraInstructions`
 * with `CAPABILITY_UNAVAILABLE` and malformed model/effort identifiers with `INVALID_REQUEST`.
 */
export function launchPreferences(overrides: StartTask['overrides']): LaunchPreferences | undefined {
  const { model, reasoningEffort, featureBranch, extraInstructions } = overrides ?? {};
  if (featureBranch !== undefined || extraInstructions !== undefined) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  if (model === undefined && reasoningEffort === undefined) return undefined;
  if (model === undefined || !choice.test(model) || (reasoningEffort !== undefined && !choice.test(reasoningEffort))) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return reasoningEffort === undefined ? { model } : { model, reasoningEffort };
}
