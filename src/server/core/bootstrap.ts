import { FATAL_SHUTDOWN_DEADLINE_MS } from './constants.js';
import { installProcessErrorLogging } from './telemetry/errors.js';
import { startBackendTelemetry } from './telemetry/sdk.js';
import type { TelemetryStdoutStream } from './telemetry/sink.js';

/** Process-wide backend OpenTelemetry SDK instance initialized before application modules load. */
export const backendTelemetry = startBackendTelemetry(process.env);

installProcessErrorLogging(process, {
  terminate: () => {
    const deadline = setTimeout(() => process.exit(1), FATAL_SHUTDOWN_DEADLINE_MS);
    void backendTelemetry.shutdown().finally(() => {
      clearTimeout(deadline);
      process.exit(1);
    });
  },
});

/** Resolved readiness barrier awaited by `main.ts` before starting the HTTP server. */
export const backendTelemetryReady = Promise.resolve();

/** Attaches NDJSON stdout emission to the process-wide {@link backendTelemetry} sink. */
export function attachTelemetryStdout(stream?: TelemetryStdoutStream): void {
  backendTelemetry.attachStdout(stream);
}

/** Attaches rolling NDJSON file persistence under `<dataDir>/telemetry` to {@link backendTelemetry}. */
export function attachTelemetryFileSink(dataDir: string): void {
  backendTelemetry.attachFileSink(dataDir);
}

/** Flushes and shuts down the process-wide {@link backendTelemetry} SDK and sinks. */
export async function shutdownBackendTelemetry(): Promise<void> {
  await backendTelemetry.shutdown();
}
