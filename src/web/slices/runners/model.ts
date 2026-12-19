import type { RunnerSummaryDto } from '../../../shared/slices/runners/schemas.js';

export function runnerReadiness(runner: RunnerSummaryDto): { label: string; next: string } {
  if (runner.copilotGrantState === 'needs_reauth' || runner.copilotGrantState === 'revoked') {
    return { label: 'Approval expired', next: 'Approve Copilot again on this runner.' };
  }
  if (runner.state === 'needs_copilot' || !runner.copilotGrantState) {
    return { label: 'Approval needed', next: 'Approve Copilot for this runner.' };
  }
  if (!runner.online) return { label: 'Offline', next: 'Start the runner and check its link to the factory.' };
  if (runner.engineAvailable === false) return { label: 'Engine unavailable', next: 'Start the container engine and check runner access.' };
  if (runner.engineAvailable === undefined) return { label: 'Engine not reported', next: 'Check the runner version and heartbeat.' };
  if (!runner.linkPath) return { label: 'Link not reported', next: 'Check the runner connection.' };
  if (runner.runningSessions >= runner.capacity) return { label: 'Busy', next: 'Wait for a session to finish or choose another runner.' };
  return { label: 'Capacity available', next: 'Admission still depends on account limits and run requirements.' };
}
