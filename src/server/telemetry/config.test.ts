import { ROOT_CONTEXT, SamplingDecision } from '@opentelemetry/api';
import { expect, it } from 'vitest';
import {
  parseBackendTelemetryConfig,
  telemetryServiceVersion,
} from './config.js';
import { backendSampler } from './sdk.js';

const traceContext = ROOT_CONTEXT;
const traceId = '0123456789abcdef0123456789abcdef';

it('uses safe defaults and the package version when OTLP is absent', () => {
  const config = parseBackendTelemetryConfig({});
  expect(config).toEqual({
    disabled: false,
    serviceName: 'software-factory',
    serviceVersion: telemetryServiceVersion(),
    deploymentEnvironment: 'development',
    resourceAttributes: {},
    traceEndpoint: null,
    metricEndpoint: null,
    logEndpoint: null,
    traceProtocol: 'http/protobuf',
    metricProtocol: 'http/protobuf',
    logProtocol: 'http/protobuf',
    tracesExporter: 'otlp',
    metricsExporter: 'otlp',
    logsExporter: 'otlp',
    metricExportIntervalMs: 10_000,
    sampler: 'parentbased_always_on',
    samplerArgument: null,
    isTestRuntime: false,
  });
});

it('preserves sanitized OTEL_RESOURCE_ATTRIBUTES and prefers deployment.environment.name', () => {
  const config = parseBackendTelemetryConfig({
    OTEL_RESOURCE_ATTRIBUTES:
      'service.namespace=factory,service.instance.id=node-01,deployment.environment=legacy,deployment.environment.name=staging,auth.token=ghp_1234567890abcdef,custom.conn=Server=db;Password=supersecret',
  });
  expect(config.deploymentEnvironment).toBe('staging');
  expect(config.resourceAttributes).toEqual({
    'service.namespace': 'factory',
    'service.instance.id': 'node-01',
  });
});

it('defaults missing or invalid OTEL_TRACES_SAMPLER_ARG to 1.0 per OTel SDK spec', () => {
  const traceId = '0123456789abcdef0123456789abcdef';
  const unsetRatio = backendSampler(parseBackendTelemetryConfig({ OTEL_TRACES_SAMPLER: 'traceidratio' }));
  const invalidRatio = backendSampler(parseBackendTelemetryConfig({
    OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
    OTEL_TRACES_SAMPLER_ARG: 'not-a-number',
  }));
  expect(unsetRatio.shouldSample(ROOT_CONTEXT, traceId, 'op', 0, {}, []).decision).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  expect(invalidRatio.shouldSample(ROOT_CONTEXT, traceId, 'op', 0, {}, []).decision).toBe(SamplingDecision.RECORD_AND_SAMPLED);
});

it('falls back from blank signal endpoints and protocols to general settings', () => {
  const config = parseBackendTelemetryConfig({
    OTEL_EXPORTER_OTLP_ENDPOINT: ' http://collector:4318/base ',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ' ',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: '',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: ' ',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: ' ',
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/protobuf',
  });
  expect(config.traceEndpoint).toBe('http://collector:4318/base');
  expect(config.metricEndpoint).toBe('http://collector:4318/base');
  expect(config.traceProtocol).toBe('grpc');
  expect(config.metricProtocol).toBe('http/json');
  expect(config.logEndpoint).toBe('http://collector:4318/base');
  expect(config.logProtocol).toBe('http/protobuf');
});

it('reads standard OTLP, service, environment and disable settings', () => {
  const config = parseBackendTelemetryConfig({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/custom-traces',
    OTEL_SERVICE_NAME: 'factory-test',
    OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=production,build%20id=123',
    OTEL_SDK_DISABLED: 'TRUE',
    OTEL_LOGS_EXPORTER: 'none',
  });
  expect(config.disabled).toBe(true);
  expect(config.serviceName).toBe('factory-test');
  expect(config.deploymentEnvironment).toBe('production');
  expect(config.traceEndpoint).toBe('http://collector:4318/custom-traces');
  expect(config.metricEndpoint).toBe('http://collector:4318');
  expect(config.logsExporter).toBe('none');
});

it('parses per-signal exporter modes, metric export interval, and test runtime detection', () => {
  expect(parseBackendTelemetryConfig({
    OTEL_TRACES_EXPORTER: 'console',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_LOGS_EXPORTER: 'console',
    OTEL_METRIC_EXPORT_INTERVAL: '25000',
  })).toMatchObject({
    tracesExporter: 'console',
    metricsExporter: 'none',
    logsExporter: 'console',
    metricExportIntervalMs: 25_000,
    isTestRuntime: false,
  });

  expect(parseBackendTelemetryConfig({
    OTEL_TRACES_EXPORTER: 'NONE',
    OTEL_METRICS_EXPORTER: ' Console ',
    OTEL_LOGS_EXPORTER: 'invalid',
    OTEL_METRIC_EXPORT_INTERVAL: '250',
  })).toMatchObject({
    tracesExporter: 'none',
    metricsExporter: 'console',
    logsExporter: 'otlp',
    metricExportIntervalMs: 1_000,
  });

  for (const invalid of ['', ' ', '0', '-500', 'abc', 'Infinity']) {
    expect(parseBackendTelemetryConfig({ OTEL_METRIC_EXPORT_INTERVAL: invalid }).metricExportIntervalMs).toBe(10_000);
  }

  expect(parseBackendTelemetryConfig({ VITEST: 'true' }).isTestRuntime).toBe(true);
  expect(parseBackendTelemetryConfig({ NODE_ENV: 'test' }).isTestRuntime).toBe(true);
  expect(parseBackendTelemetryConfig({ NODE_ENV: 'production' }).isTestRuntime).toBe(false);
});

it('does not fail on malformed encoded resource attributes', () => {
  expect(parseBackendTelemetryConfig({
    OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=%E0%A4%A',
  }).deploymentEnvironment).toBe('%E0%A4%A');
});

it('handles edge cases in disable flag, resource attributes, NODE_ENV fallback, and invalid sampler args', () => {
  expect(parseBackendTelemetryConfig({
    OTEL_SDK_DISABLED: '1',
    OTEL_RESOURCE_ATTRIBUTES: 'no-equals,=empty-key,empty-val=,deployment.environment.name=canary',
    OTEL_TRACES_SAMPLER: 'traceidratio',
    OTEL_TRACES_SAMPLER_ARG: '1.5',
  })).toMatchObject({
    disabled: true,
    deploymentEnvironment: 'canary',
    samplerArgument: null,
  });

  expect(parseBackendTelemetryConfig({
    NODE_ENV: 'staging',
    OTEL_TRACES_SAMPLER_ARG: '-0.2',
  }, '2.0.0')).toMatchObject({
    serviceVersion: '2.0.0',
    deploymentEnvironment: 'staging',
    samplerArgument: null,
  });

  expect(parseBackendTelemetryConfig({
    OTEL_TRACES_SAMPLER_ARG: 'not-a-number',
  }).samplerArgument).toBeNull();
});

it('defaults to parentbased_always_on and honors standard samplers', () => {
  const sampled = (env: NodeJS.ProcessEnv) => backendSampler(parseBackendTelemetryConfig(env))
    .shouldSample(traceContext, traceId, 'test', 1, {}, []).decision;

  expect(sampled({})).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  expect(sampled({ OTEL_TRACES_SAMPLER: 'always_off' })).toBe(SamplingDecision.NOT_RECORD);
  expect(sampled({ OTEL_TRACES_SAMPLER: 'always_on' })).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  expect(sampled({ OTEL_TRACES_SAMPLER: 'parentbased_always_off' })).toBe(SamplingDecision.NOT_RECORD);
  expect(sampled({ OTEL_TRACES_SAMPLER: 'unsupported' })).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  expect(backendSampler(parseBackendTelemetryConfig({
    OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
    OTEL_TRACES_SAMPLER_ARG: '0',
  })).toString()).toContain('0');
  expect(backendSampler(parseBackendTelemetryConfig({
    OTEL_TRACES_SAMPLER: 'traceidratio',
    OTEL_TRACES_SAMPLER_ARG: '0.25',
  })).toString()).toContain('0.25');
});
