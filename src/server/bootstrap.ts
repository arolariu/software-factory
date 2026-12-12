import { startBackendTelemetry } from './telemetry/sdk.js';
import { installProcessErrorLogging } from './telemetry/errors.js';

const backendTelemetry = startBackendTelemetry(process.env);
installProcessErrorLogging(process, {
  escalate: (reasonCode) => { setImmediate(() => { throw new Error(reasonCode); }); },
  terminate: () => {
    const deadline = setTimeout(() => process.exit(1), 1_000);
    void backendTelemetry.shutdown().finally(() => {
      clearTimeout(deadline);
      process.exit(1);
    });
  },
});

export const backendTelemetryReady = Promise.resolve();

export async function shutdownBackendTelemetry(): Promise<void> {
  await backendTelemetry.shutdown();
}
