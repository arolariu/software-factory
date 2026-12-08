#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256Pattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const targets = new Set([
  'x86_64-unknown-linux-gnu',
  'x86_64-pc-windows-msvc',
  'aarch64-apple-darwin',
]);
const journeys = [
  'renders_the_packaged_Fastify_origin',
  'reaches_health_through_the_native_proxy',
  'keeps_the_channel_out_of_page_state',
  'reports_expected_api_errors',
  'stays_on_the_factory_origin_for_unapproved_navigation',
  'rejects_native_capability_access',
  'supervises_guardian_and_node_children',
];

function reject(message) {
  throw new Error(`Invalid desktop E2E evidence: ${message}`);
}

function exactKeys(value, keys, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    reject(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.join('\0') !== expected.join('\0')) {
    reject(`${label} must contain exactly ${expected.join(', ')}`);
  }
}

function validateEvidence(evidence, expected) {
  exactKeys(evidence, [
    'schemaVersion',
    'kind',
    'revision',
    'target',
    'mode',
    'package',
    'status',
    'journeys',
    'processExit',
    'startedAt',
    'finishedAt',
  ], 'evidence');
  if (evidence.schemaVersion !== 1 || evidence.kind !== 'desktop-e2e') {
    reject('schema or kind is invalid');
  }
  if (!targets.has(evidence.target) || evidence.target !== expected.target) {
    reject('target differs from the expected target');
  }
  if (!revisionPattern.test(evidence.revision) || evidence.revision !== expected.revision) {
    reject('revision differs from the expected revision');
  }
  if (evidence.mode !== 'e2e' || evidence.status !== 'pass') {
    reject('E2E run did not pass in e2e mode');
  }
  exactKeys(evidence.package, ['name', 'bytes', 'sha256'], 'package');
  if (
    typeof evidence.package.name !== 'string'
    || evidence.package.name.length === 0
    || !Number.isSafeInteger(evidence.package.bytes)
    || evidence.package.bytes < 1
    || !sha256Pattern.test(evidence.package.sha256)
  ) {
    reject('package identity is invalid');
  }
  if (!Array.isArray(evidence.journeys) || evidence.journeys.length !== journeys.length) {
    reject('journey count is incomplete');
  }
  for (const [index, expectedName] of journeys.entries()) {
    const journey = evidence.journeys[index];
    exactKeys(journey, ['name', 'status'], `journeys[${index}]`);
    if (journey.name !== expectedName || journey.status !== 'pass') {
      reject(`journey ${expectedName} did not pass`);
    }
  }
  exactKeys(evidence.processExit, ['status', 'processes'], 'processExit');
  if (evidence.processExit.status !== 'pass'
    || !Array.isArray(evidence.processExit.processes)
    || evidence.processExit.processes.length < 3) {
    reject('process-exit proof is incomplete');
  }
  for (const [index, process] of evidence.processExit.processes.entries()) {
    exactKeys(
      process,
      ['pid', 'startIdentity', 'executable'],
      `processExit.processes[${index}]`,
    );
    if (
      !Number.isSafeInteger(process.pid)
      || process.pid < 1
      || typeof process.startIdentity !== 'string'
      || process.startIdentity.length === 0
      || typeof process.executable !== 'string'
      || process.executable.length === 0
    ) {
      reject(`processExit.processes[${index}] is invalid`);
    }
  }
  const started = Date.parse(evidence.startedAt);
  const finished = Date.parse(evidence.finishedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) {
    reject('startedAt/finishedAt is invalid');
  }
}

function parseOptions(arguments_) {
  const options = {};
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (!argument.startsWith('--') || index + 1 >= arguments_.length) {
      reject(`invalid argument ${argument}`);
    }
    const key = argument.slice(2);
    if (Object.hasOwn(options, key)) reject(`duplicate --${key}`);
    options[key] = arguments_[index + 1];
    index += 1;
  }
  return options;
}

function cli() {
  const [command, ...arguments_] = process.argv.slice(2);
  const options = parseOptions(arguments_);
  const expectedKeys = ['target', 'revision', 'evidence', 'build-evidence'];
  if (
    command !== 'verify'
    || Object.keys(options).sort().join('\0') !== expectedKeys.sort().join('\0')
  ) {
    reject('usage: desktop-e2e-evidence.mjs verify --target <target> --revision <sha> --evidence <file>');
  }
  const evidence = JSON.parse(readFileSync(options.evidence, 'utf8'));
  const buildEvidence = JSON.parse(readFileSync(options['build-evidence'], 'utf8'));
  validateEvidence(evidence, {
    target: options.target,
    revision: options.revision,
  });
  if (
    buildEvidence.mode !== 'e2e'
    || buildEvidence.target !== evidence.target
    || buildEvidence.revision !== evidence.revision
    || buildEvidence.package?.name !== evidence.package.name
    || buildEvidence.package?.bytes !== evidence.package.bytes
    || buildEvidence.package?.sha256 !== evidence.package.sha256
  ) {
    reject('E2E build evidence does not match the recorded package');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    cli();
  } catch (error) {
    console.error(`Desktop E2E evidence failed: ${error.message}`);
    process.exitCode = 1;
  }
}
