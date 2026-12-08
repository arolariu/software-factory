#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const targetMethods = new Map([
  ['x86_64-unknown-linux-gnu', { extension: '.AppImage', method: 'gpg' }],
  ['x86_64-pc-windows-msvc', { extension: '.msi', method: 'authenticode' }],
  ['aarch64-apple-darwin', { extension: '.dmg', method: 'apple-notarized' }],
]);
const sha256Pattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;

function reject(message) {
  throw new Error(`Invalid desktop release evidence: ${message}`);
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    reject(`${label} is invalid: ${error.message}`);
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

function requireKeys(options, keys, optional = []) {
  const actual = Object.keys(options).sort();
  const expected = [...keys].sort();
  const allowed = new Set([...keys, ...optional]);
  if (
    keys.some((key) => !actual.includes(key))
    || actual.some((key) => !allowed.has(key))
  ) {
    reject(`options must be exactly ${expected.join(', ')}`);
  }
}

function packageContext(options) {
  const definition = targetMethods.get(options.target);
  if (!definition) reject(`unsupported target ${options.target}`);
  const packagePath = path.resolve(options.package);
  if (!packagePath.endsWith(definition.extension)) {
    reject(`package for ${options.target} must end in ${definition.extension}`);
  }
  const directory = path.dirname(packagePath);
  const evidencePath = path.join(directory, 'build-evidence.json');
  const evidence = readJson(evidencePath, 'build evidence');
  if (
    evidence.schemaVersion !== 1
    || evidence.source !== 'committed-git-archive'
    || evidence.mode !== 'production'
    || evidence.target !== options.target
    || evidence.package?.name !== path.basename(packagePath)
  ) {
    reject('build evidence does not match the production package');
  }
  if (!revisionPattern.test(evidence.revision)) reject('revision is invalid');
  return { definition, directory, evidence, evidencePath, packagePath };
}

function refresh(options) {
  requireKeys(
    options,
    ['target', 'package', 'method'],
    ['stage-fingerprint'],
  );
  const context = packageContext(options);
  if (options.method !== context.definition.method) {
    reject(`method must be ${context.definition.method}`);
  }
  const packageSha256 = sha256(context.packagePath);
  const packageBytes = statSync(context.packagePath).size;
  const runtimeManifestPath = path.join(context.directory, 'runtime-manifest.json');
  const resourceHashesPath = path.join(context.directory, 'resources.sha256');
  const runtimeManifest = readJson(runtimeManifestPath, 'runtime manifest');
  context.evidence.package = {
    ...context.evidence.package,
    sha256: packageSha256,
    bytes: packageBytes,
  };
  context.evidence.runtime = {
    ...context.evidence.runtime,
    manifestSha256: sha256(runtimeManifestPath),
    resourcesSha256: sha256(resourceHashesPath),
    manifest: runtimeManifest,
    ...(options['stage-fingerprint']
      ? { stageFingerprint: options['stage-fingerprint'] }
      : {}),
  };
  context.evidence.release = {
    method: options.method,
    verified: true,
  };
  writeFileSync(
    context.evidencePath,
    `${JSON.stringify(context.evidence, null, 2)}\n`,
  );
  writeFileSync(
    path.join(context.directory, 'package.sha256'),
    `${packageSha256}  ${path.basename(context.packagePath)}\n`,
  );
  const releaseSignature = {
    schemaVersion: 1,
    target: options.target,
    revision: context.evidence.revision,
    method: options.method,
    verified: true,
    package: {
      name: path.basename(context.packagePath),
      bytes: packageBytes,
      sha256: packageSha256,
    },
  };
  if (options.method === 'gpg') {
    const signaturePath = `${context.packagePath}.asc`;
    const publicKeyPath = path.join(
      context.directory,
      'desktop-release-signing-public-key.asc',
    );
    releaseSignature.signature = {
      name: path.basename(signaturePath),
      sha256: sha256(signaturePath),
      publicKey: path.basename(publicKeyPath),
      publicKeySha256: sha256(publicKeyPath),
    };
  }
  writeFileSync(
    path.join(context.directory, 'release-signature.json'),
    `${JSON.stringify(releaseSignature, null, 2)}\n`,
  );
}

function verify(options) {
  requireKeys(options, ['target', 'package']);
  const context = packageContext(options);
  const packageSha256 = sha256(context.packagePath);
  const runtimeManifestPath = path.join(context.directory, 'runtime-manifest.json');
  const resourceHashesPath = path.join(context.directory, 'resources.sha256');
  const sidecar = readFileSync(
    path.join(context.directory, 'package.sha256'),
    'utf8',
  );
  const checksum = /^([a-f0-9]{64})  (.+)\n?$/.exec(sidecar);
  if (
    context.evidence.release?.verified !== true
    || context.evidence.release?.method !== context.definition.method
    || context.evidence.package?.sha256 !== packageSha256
    || context.evidence.package?.bytes !== statSync(context.packagePath).size
    || checksum?.[1] !== packageSha256
    || checksum?.[2] !== path.basename(context.packagePath)
  ) {
    reject('signed package identity differs from its evidence');
  }
  const runtimeManifest = readJson(runtimeManifestPath, 'runtime manifest');
  if (
    context.evidence.runtime?.manifestSha256 !== sha256(runtimeManifestPath)
    || context.evidence.runtime?.resourcesSha256 !== sha256(resourceHashesPath)
    || JSON.stringify(context.evidence.runtime?.manifest) !== JSON.stringify(runtimeManifest)
  ) {
    reject('signed runtime manifest differs from its package evidence');
  }
  const release = readJson(
    path.join(context.directory, 'release-signature.json'),
    'release signature evidence',
  );
  if (
    release.schemaVersion !== 1
    || release.verified !== true
    || release.target !== options.target
    || release.method !== context.definition.method
    || release.revision !== context.evidence.revision
    || release.package?.name !== path.basename(context.packagePath)
    || release.package?.bytes !== statSync(context.packagePath).size
    || release.package?.sha256 !== packageSha256
  ) {
    reject('release signature evidence does not match the package');
  }
  if (release.method === 'gpg') {
    const signaturePath = path.join(
      context.directory,
      release.signature?.name ?? '',
    );
    const publicKeyPath = path.join(
      context.directory,
      release.signature?.publicKey ?? '',
    );
    if (
      !release.signature
      || release.signature.sha256 !== sha256(signaturePath)
      || release.signature.publicKeySha256 !== sha256(publicKeyPath)
    ) {
      reject('GPG signature evidence does not match its detached assets');
    }
  }
}

const [command, ...arguments_] = process.argv.slice(2);
const options = parseOptions(arguments_);
if (command === 'refresh') refresh(options);
else if (command === 'verify') verify(options);
else reject(`unsupported command ${command}`);
