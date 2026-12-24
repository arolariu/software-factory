import type { JobRuntime, OutputPolicy } from '../../../shared/slices/jobs/constants.js';
import { JOB_OUTPUTS, JOBS_ERROR_MESSAGES, OUTPUT_POLICY_LABELS, RUNTIME_LABELS } from './constants.js';

export function jobGuidance(runtime: JobRuntime, policy: OutputPolicy): string | null {
  const choices = JOB_OUTPUTS[runtime];
  if (choices.includes(policy)) return null;
  return `${RUNTIME_LABELS[runtime]} cannot run this output. Choose ${choices.map((choice) => OUTPUT_POLICY_LABELS[choice]).join(' or ')}.`;
}

export function scheduleProblem(code: string): { message: string; detail?: string } {
  if (Object.hasOwn(JOBS_ERROR_MESSAGES, code)) return { message: JOBS_ERROR_MESSAGES[code]! };
  return {
    message: 'Check the job settings and recent executions before the next scheduled time.',
    ...(/^[A-Z][A-Z0-9_]{0,63}$/.test(code) && { detail: code }),
  };
}
