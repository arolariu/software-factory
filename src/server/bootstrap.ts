import { startBackendTelemetry } from './telemetry/sdk.js';

const backendTelemetry = startBackendTelemetry(process.env);

export const backendTelemetryReady = Promise.resolve();

export async function shutdownBackendTelemetry(): Promise<void> {
  await backendTelemetry.shutdown();
}
