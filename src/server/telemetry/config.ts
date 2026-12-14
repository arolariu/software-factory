import { createRequire } from 'node:module';
import {
  sanitizeDeploymentEnvironment,
  sanitizeResourceAttributes,
  sanitizeServiceName,
} from './sanitize.js';

const require = createRequire(import.meta.url);
const packageVersion = (require('../../../package.json') as { version?: unknown }).version;

export type SignalExporter = 'otlp' | 'console' | 'none';

export interface BackendTelemetryConfig {
  disabled: boolean;
  serviceName: string;
  serviceVersion: string;
  deploymentEnvironment: string;
  resourceAttributes: Record<string, string>;
  traceEndpoint: string | null;
  metricEndpoint: string | null;
  logEndpoint: string | null;
  traceProtocol: OtlpProtocol;
  metricProtocol: OtlpProtocol;
  logProtocol: OtlpProtocol;
  tracesExporter: SignalExporter;
  metricsExporter: SignalExporter;
  logsExporter: SignalExporter;
  metricExportIntervalMs: number;
  sampler: string;
  samplerArgument: number | null;
  isTestRuntime: boolean;
}

export type OtlpProtocol = 'grpc' | 'http/json' | 'http/protobuf';

const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 10_000;
const MIN_METRIC_EXPORT_INTERVAL_MS = 1_000;

export function telemetryServiceVersion(): string {
  return typeof packageVersion === 'string' && packageVersion.length > 0
    ? packageVersion
    : 'development';
}

function trueValue(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

function endpoint(env: NodeJS.ProcessEnv, signal: 'TRACES' | 'METRICS' | 'LOGS'): string | null {
  return env[`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`]?.trim()
    || env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim() || null;
}

function protocol(env: NodeJS.ProcessEnv, signal: 'TRACES' | 'METRICS' | 'LOGS'): OtlpProtocol {
  const value = env[`OTEL_EXPORTER_OTLP_${signal}_PROTOCOL`]?.trim()
    || env['OTEL_EXPORTER_OTLP_PROTOCOL']?.trim();
  return value === 'grpc' || value === 'http/json' ? value : 'http/protobuf';
}

function signalExporter(value: string | undefined): SignalExporter {
  const exporter = value?.trim().toLowerCase();
  return exporter === 'none' || exporter === 'console' ? exporter : 'otlp';
}

function metricExportInterval(value: string | undefined): number {
  const trimmed = value?.trim();
  if (!trimmed) return DEFAULT_METRIC_EXPORT_INTERVAL_MS;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_METRIC_EXPORT_INTERVAL_MS;
  return Math.max(MIN_METRIC_EXPORT_INTERVAL_MS, Math.floor(parsed));
}

function resourceAttributes(value: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of value?.split(',') ?? []) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    const raw = part.slice(separator + 1).trim();
    let attribute = raw;
    try {
      attribute = decodeURIComponent(raw);
    } catch {
      // Invalid percent encoding is retained as an inert value.
    }
    if (key && attribute) result[key] = attribute;
  }
  return result;
}

function samplerArgument(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : null;
}

export function parseBackendTelemetryConfig(
  env: NodeJS.ProcessEnv = process.env,
  version = telemetryServiceVersion(),
): BackendTelemetryConfig {
  const attributes = resourceAttributes(env['OTEL_RESOURCE_ATTRIBUTES']);
  const rawServiceName = env['OTEL_SERVICE_NAME']?.trim() || attributes['service.name'] || 'software-factory';
  const rawDeploymentEnvironment = attributes['deployment.environment.name']
    ?? attributes['deployment.environment']
    ?? env['NODE_ENV']?.trim()
    ?? 'development';
  return {
    disabled: trueValue(env['OTEL_SDK_DISABLED']),
    serviceName: sanitizeServiceName(rawServiceName),
    serviceVersion: version,
    deploymentEnvironment: sanitizeDeploymentEnvironment(rawDeploymentEnvironment),
    resourceAttributes: sanitizeResourceAttributes(attributes),
    traceEndpoint: endpoint(env, 'TRACES'),
    metricEndpoint: endpoint(env, 'METRICS'),
    logEndpoint: endpoint(env, 'LOGS'),
    traceProtocol: protocol(env, 'TRACES'),
    metricProtocol: protocol(env, 'METRICS'),
    logProtocol: protocol(env, 'LOGS'),
    tracesExporter: signalExporter(env['OTEL_TRACES_EXPORTER']),
    metricsExporter: signalExporter(env['OTEL_METRICS_EXPORTER']),
    logsExporter: signalExporter(env['OTEL_LOGS_EXPORTER']),
    metricExportIntervalMs: metricExportInterval(env['OTEL_METRIC_EXPORT_INTERVAL']),
    sampler: env['OTEL_TRACES_SAMPLER']?.trim().toLowerCase() || 'parentbased_always_on',
    samplerArgument: samplerArgument(env['OTEL_TRACES_SAMPLER_ARG']),
    isTestRuntime: env['VITEST'] === 'true' || env['NODE_ENV']?.trim().toLowerCase() === 'test',
  };
}
