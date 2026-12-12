import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const packageVersion = (require('../../../package.json') as { version?: unknown }).version;

export interface BackendTelemetryConfig {
  disabled: boolean;
  serviceName: string;
  serviceVersion: string;
  deploymentEnvironment: string;
  traceEndpoint: string | null;
  metricEndpoint: string | null;
  logEndpoint: string | null;
  traceProtocol: OtlpProtocol;
  metricProtocol: OtlpProtocol;
  logProtocol: OtlpProtocol;
  logsExporter: 'otlp' | 'console' | 'none';
  sampler: string;
  samplerArgument: number | null;
}

export type OtlpProtocol = 'grpc' | 'http/json' | 'http/protobuf';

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

function logsExporter(value: string | undefined): BackendTelemetryConfig['logsExporter'] {
  const exporter = value?.trim().toLowerCase();
  return exporter === 'none' || exporter === 'console' ? exporter : 'otlp';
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
  return {
    disabled: trueValue(env['OTEL_SDK_DISABLED']),
    serviceName: env['OTEL_SERVICE_NAME']?.trim() || 'software-factory',
    serviceVersion: version,
    deploymentEnvironment: attributes['deployment.environment']
      ?? attributes['deployment.environment.name']
      ?? env['NODE_ENV']?.trim()
      ?? 'development',
    traceEndpoint: endpoint(env, 'TRACES'),
    metricEndpoint: endpoint(env, 'METRICS'),
    logEndpoint: endpoint(env, 'LOGS'),
    traceProtocol: protocol(env, 'TRACES'),
    metricProtocol: protocol(env, 'METRICS'),
    logProtocol: protocol(env, 'LOGS'),
    logsExporter: logsExporter(env['OTEL_LOGS_EXPORTER']),
    sampler: env['OTEL_TRACES_SAMPLER']?.trim().toLowerCase() || 'parentbased_traceidratio',
    samplerArgument: samplerArgument(env['OTEL_TRACES_SAMPLER_ARG']),
  };
}
