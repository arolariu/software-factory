import { SamplingDecision } from '@opentelemetry/api';
import { expect, it } from 'vitest';
import {
  parseBackendTelemetryConfig,
  telemetryServiceVersion,
} from './config.js';
import { backendSampler } from './sdk.js';

const traceContext = {} as Parameters<ReturnType<typeof backendSampler>['shouldSample']>[0];
const traceId = '0123456789abcdef0123456789abcdef';

it('uses safe defaults and the package version when OTLP is absent', () => {
  const config = parseBackendTelemetryConfig({});
  expect(config).toEqual({
    disabled: false,
    serviceName: 'software-factory',
    serviceVersion: telemetryServiceVersion(),
    deploymentEnvironment: 'development',
    traceEndpoint: null,
    metricEndpoint: null,
    logEndpoint: null,
    traceProtocol: 'http/protobuf',
    metricProtocol: 'http/protobuf',
    logProtocol: 'http/protobuf',
    logsExporter: 'otlp',
    sampler: 'parentbased_traceidratio',
    samplerArgument: null,
  });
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

it('supports the standard console log exporter setting', () => {
  expect(parseBackendTelemetryConfig({ OTEL_LOGS_EXPORTER: 'console' }).logsExporter).toBe('console');
});

it('does not fail on malformed encoded resource attributes', () => {
  expect(parseBackendTelemetryConfig({
    OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=%E0%A4%A',
  }).deploymentEnvironment).toBe('%E0%A4%A');
});

it('honors standard samplers and falls back to a ten-percent parent-based ratio', () => {
  const sampled = (sampler: string, argument?: string) => backendSampler(parseBackendTelemetryConfig({
    OTEL_TRACES_SAMPLER: sampler,
    ...(argument !== undefined && { OTEL_TRACES_SAMPLER_ARG: argument }),
  })).shouldSample(traceContext, traceId, 'test', 1, {}, []).decision;

  expect(sampled('always_off')).toBe(SamplingDecision.NOT_RECORD);
  expect(sampled('always_on')).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  expect(backendSampler(parseBackendTelemetryConfig({
    OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
    OTEL_TRACES_SAMPLER_ARG: '0',
  })).toString()).toContain('0');
  expect(backendSampler(parseBackendTelemetryConfig({
    OTEL_TRACES_SAMPLER: 'unsupported',
  })).toString()).toContain('0.1');
});
