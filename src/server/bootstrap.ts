import { startBackendTelemetry } from './telemetry/sdk.js';
import { installProcessErrorLogging } from './telemetry/errors.js';
import type { TelemetryStdoutStream } from './telemetry/sink.js';

export const backendTelemetry = startBackendTelemetry(process.env);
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

export function attachTelemetryStdout(stream?: TelemetryStdoutStream): void {
  backendTelemetry.attachStdout(stream);
}

export function attachTelemetryFileSink(dataDir: string): void {
  backendTelemetry.attachFileSink(dataDir);
}

export async function shutdownBackendTelemetry(): Promise<void> {
  await backendTelemetry.shutdown();
}
