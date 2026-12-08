#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256Pattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const guidPattern = /^(?:\{([0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12})\}|([0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}))$/i;
const targetPlatforms = new Map([
  ['x86_64-unknown-linux-gnu', {
    platform: 'linux',
    extension: '.AppImage',
  }],
  ['x86_64-pc-windows-msvc', {
    platform: 'windows',
    extension: '.msi',
  }],
  ['aarch64-apple-darwin', {
    platform: 'macos',
    extension: '.dmg',
  }],
]);

function reject(message) {
  throw new Error(`Invalid desktop smoke evidence: ${message}`);
}

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    reject(`${label} must be an object`);
  }
  return value;
}

function exactKeys(value, expected, label) {
  object(value, label);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.join('\0') !== wanted.join('\0')) {
    reject(`${label} must contain exactly ${wanted.join(', ')}`);
  }
}

function string(value, label, pattern) {
  if (typeof value !== 'string' || value.length === 0 || (pattern && !pattern.test(value))) {
    reject(`${label} is invalid`);
  }
  return value;
}

function integer(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    reject(`${label} is invalid`);
  }
  return value;
}

function boolean(value, expected, label) {
  if (value !== expected) reject(`${label} must be ${expected}`);
}

function packageIdentity(value, label) {
  exactKeys(value, ['name', 'sha256'], label);
  string(value.name, `${label}.name`);
  string(value.sha256, `${label}.sha256`, sha256Pattern);
}

function msiIdentity(value, label, nullable = false) {
  if (value === null) {
    if (!nullable) reject(`${label} cannot be null`);
    return;
  }
  exactKeys(value, ['productCode', 'packageCode', 'upgradeCode'], label);
  string(value.productCode, `${label}.productCode`, guidPattern);
  string(value.packageCode, `${label}.packageCode`, guidPattern);
  string(value.upgradeCode, `${label}.upgradeCode`, guidPattern);
}

function passCase(value, label, extra = []) {
  exactKeys(value, ['status', ...extra], label);
  string(value.status, `${label}.status`);
  if (value.status !== 'pass') reject(`${label}.status must be pass`);
}

function same(left, right, label) {
  if (left !== right) reject(label);
}

function expectedPackage(expected, prior = false) {
  const key = prior ? 'priorPackage' : 'package';
  const value = expected[key];
  if (value === null || (typeof value === 'object' && !Array.isArray(value))) {
    return value;
  }
  reject(`expected ${key} must be an object or null`);
}

export function validateSmokeEvidence(evidence, expected) {
  exactKeys(evidence, [
    'schemaVersion',
    'kind',
    'target',
    'mode',
    'package',
    'priorPackage',
    'startedAt',
    'finishedAt',
    'elapsedMs',
    'provenance',
    'processes',
    'cases',
  ], 'evidence');
  exactKeys(expected, [
    'target',
    'mode',
    'package',
    'priorPackage',
    'buildEvidenceSha256',
    'priorBuildEvidenceSha256',
  ], 'expectations');
  if (evidence.schemaVersion !== 2) reject('schemaVersion must be 2');
  if (evidence.kind !== 'desktop-smoke') reject('kind must be desktop-smoke');
  const targetDefinition = targetPlatforms.get(evidence.target);
  if (!targetDefinition) reject('target is unsupported');
  same(evidence.target, expected.target, 'target differs from the dispatcher target');
  if (expected.mode !== 'production' || evidence.mode !== 'production') {
    reject('mode must be production');
  }
  packageIdentity(evidence.package, 'package');
  if (evidence.priorPackage !== null) packageIdentity(evidence.priorPackage, 'priorPackage');
  const expectedPackageValue = expectedPackage(expected);
  const expectedPrior = expectedPackage(expected, true);
  if (
    evidence.package.name !== expectedPackageValue.name
    || evidence.package.sha256 !== expectedPackageValue.sha256
  ) {
    reject('package identity differs from the dispatcher package');
  }
  if (expectedPrior === null) {
    if (evidence.priorPackage !== null) reject('priorPackage must be null');
  } else if (
    evidence.priorPackage === null
    || evidence.priorPackage.name !== expectedPrior.name
    || evidence.priorPackage.sha256 !== expectedPrior.sha256
  ) {
    reject('priorPackage differs from the dispatcher prior package');
  }
  const started = Date.parse(evidence.startedAt);
  const finished = Date.parse(evidence.finishedAt);
  if (
    !Number.isFinite(started)
    || !Number.isFinite(finished)
    || finished < started
  ) {
    reject('startedAt/finishedAt is invalid');
  }
  integer(evidence.elapsedMs, 'elapsedMs', 1);
  if (Math.abs(finished - started - evidence.elapsedMs) > 1000) {
    reject('elapsedMs is inconsistent with startedAt/finishedAt');
  }

  const provenance = evidence.provenance;
  exactKeys(provenance, [
    'script',
    'revision',
    'buildEvidenceSha256',
    'priorBuildEvidenceSha256',
    'msi',
    'priorMsi',
  ], 'provenance');
  if (provenance.script !== `desktop-smoke-${targetDefinition.platform}.sh`) {
    reject('provenance.script differs from the target');
  }
  string(provenance.revision, 'provenance.revision', revisionPattern);
  string(provenance.buildEvidenceSha256, 'provenance.buildEvidenceSha256', sha256Pattern);
  if (provenance.buildEvidenceSha256 !== expected.buildEvidenceSha256) {
    reject('provenance.buildEvidenceSha256 differs from build evidence');
  }
  if (expected.priorBuildEvidenceSha256 === null) {
    if (provenance.priorBuildEvidenceSha256 !== null) {
      reject('provenance.priorBuildEvidenceSha256 must be null');
    }
  } else {
    string(
      provenance.priorBuildEvidenceSha256,
      'provenance.priorBuildEvidenceSha256',
      sha256Pattern,
    );
    if (provenance.priorBuildEvidenceSha256 !== expected.priorBuildEvidenceSha256) {
      reject('provenance.priorBuildEvidenceSha256 differs from prior build evidence');
    }
  }
  msiIdentity(provenance.msi, 'provenance.msi', targetDefinition.platform !== 'windows');
  msiIdentity(provenance.priorMsi, 'provenance.priorMsi', true);
  if (targetDefinition.platform !== 'windows') {
    if (provenance.msi !== null || provenance.priorMsi !== null) {
      reject('non-Windows provenance cannot contain MSI identities');
    }
  }

  if (!Array.isArray(evidence.processes) || evidence.processes.length === 0) {
    reject('processes must contain observed process identities');
  }
  const processRows = evidence.processes.map((row, index) => {
    const label = `processes[${index}]`;
    exactKeys(row, ['label', 'role', 'pid', 'startIdentity', 'executable'], label);
    string(row.label, `${label}.label`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.label)) {
      reject(`${label}.label is invalid`);
    }
    if (!['app', 'guardian', 'node', 'webview', 'descendant'].includes(row.role)) {
      reject(`${label}.role is invalid`);
    }
    integer(row.pid, `${label}.pid`, 1);
    string(row.startIdentity, `${label}.startIdentity`);
    string(row.executable, `${label}.executable`);
    if (
      (targetDefinition.platform === 'windows'
        && !/^[A-Za-z]:\\/.test(row.executable))
      || (targetDefinition.platform !== 'windows' && !row.executable.startsWith('/'))
    ) {
      reject(`${label}.executable is outside an observed executable path`);
    }
    return row;
  });
  const processKeys = new Set();
  for (const row of processRows) {
    const identity = `${row.pid}\0${row.startIdentity}`;
    if (processKeys.has(identity)) reject('process identities contain a duplicate');
    processKeys.add(identity);
  }

  const cases = evidence.cases;
  exactKeys(cases, [
    'clean_install',
    'exact_package_digest',
    'exact_installed_resources',
    'first_launch',
    'native_webview_fastify_portal',
    'ordinary_browser_rejection',
    'direct_sidecar_rejection',
    'process_hierarchy',
    'second_launch_rejection',
    'normal_close',
    'forced_native_exit',
    'unexpected_sidecar_exit',
    'cleanup',
    'restart_persistence',
    'missing_key_fail_closed',
    'upgrade',
    'uninstall',
  ], 'cases');
  passCase(cases.clean_install, 'cases.clean_install');
  passCase(cases.exact_package_digest, 'cases.exact_package_digest', ['sha256']);
  same(
    cases.exact_package_digest.sha256,
    evidence.package.sha256,
    'exact_package_digest sha256 differs from package',
  );
  passCase(cases.exact_installed_resources, 'cases.exact_installed_resources');
  passCase(cases.first_launch, 'cases.first_launch', [
    'appPid',
    'guardianPid',
    'nodePid',
    'proxyPort',
    'sidecarPort',
    'webviewProcesses',
  ]);
  const first = cases.first_launch;
  for (const field of ['appPid', 'guardianPid', 'nodePid']) {
    integer(first[field], `first_launch.${field}`, 1);
  }
  integer(first.proxyPort, 'first_launch.proxyPort', 1);
  integer(first.sidecarPort, 'first_launch.sidecarPort', 1);
  if (first.proxyPort === first.sidecarPort || first.proxyPort > 65535 || first.sidecarPort > 65535) {
    reject('first_launch ports are invalid');
  }
  integer(first.webviewProcesses, 'first_launch.webviewProcesses');
  const initial = processRows.filter((row) => row.label === 'current');
  if (new Set([first.appPid, first.guardianPid, first.nodePid]).size !== 3) {
    reject('first_launch process IDs must be distinct');
  }
  const findInitialPid = (role, pid) => {
    const matches = initial.filter((row) => row.role === role);
    if (matches.length !== 1 || matches[0].pid !== pid) {
      reject(`current ${role} process identity differs from first_launch`);
    }
  };
  findInitialPid('app', first.appPid);
  findInitialPid('guardian', first.guardianPid);
  findInitialPid('node', first.nodePid);
  if (
    initial.filter((row) => row.role === 'webview').length
      !== first.webviewProcesses
  ) {
    reject('first_launch webview count differs from observed processes');
  }
  if (targetDefinition.platform === 'windows' && first.webviewProcesses < 1) {
    reject('Windows must observe a WebView process');
  }
  passCase(
    cases.native_webview_fastify_portal,
    'cases.native_webview_fastify_portal',
    ['domReadyMarker', 'readyOrigin'],
  );
  boolean(
    cases.native_webview_fastify_portal.domReadyMarker,
    true,
    'native_webview_fastify_portal.domReadyMarker',
  );
  if (
    cases.native_webview_fastify_portal.readyOrigin
      !== `http://127.0.0.1:${first.proxyPort}/`
  ) {
    reject('native readiness origin differs from the observed proxy');
  }
  passCase(
    cases.ordinary_browser_rejection,
    'cases.ordinary_browser_rejection',
    ['httpStatus'],
  );
  passCase(
    cases.direct_sidecar_rejection,
    'cases.direct_sidecar_rejection',
    ['httpStatus'],
  );
  if (
    cases.ordinary_browser_rejection.httpStatus !== 404
    || cases.direct_sidecar_rejection.httpStatus !== 404
  ) {
    reject('protected endpoints did not reject ordinary requests');
  }
  passCase(cases.process_hierarchy, 'cases.process_hierarchy', [
    'guardians',
    'nodes',
    'webviews',
  ]);
  for (const role of ['guardian', 'node', 'webview']) {
    const plural = `${role === 'guardian' ? 'guardians' : role === 'node' ? 'nodes' : 'webviews'}`;
    const count = initial.filter((row) => row.role === role).length;
    if (cases.process_hierarchy[plural] !== count) {
      reject(`process_hierarchy.${plural} differs from observed processes`);
    }
  }
  for (const name of [
    'second_launch_rejection',
    'normal_close',
    'forced_native_exit',
    'unexpected_sidecar_exit',
    'restart_persistence',
  ]) {
    passCase(cases[name], `cases.${name}`);
  }
  passCase(cases.cleanup, 'cases.cleanup', [
    'listeners',
    'orphans',
    'activeLocks',
    'postCloseRelaunchAcquired',
  ]);
  for (const field of ['listeners', 'orphans', 'activeLocks']) {
    integer(cases.cleanup[field], `cleanup.${field}`);
    if (cases.cleanup[field] !== 0) reject(`cleanup.${field} must be measured as zero`);
  }
  boolean(
    cases.cleanup.postCloseRelaunchAcquired,
    true,
    'cleanup.postCloseRelaunchAcquired',
  );
  passCase(
    cases.missing_key_fail_closed,
    'cases.missing_key_fail_closed',
    ['keyRecreated', 'vaultMutated'],
  );
  boolean(
    cases.missing_key_fail_closed.keyRecreated,
    false,
    'missing_key_fail_closed.keyRecreated',
  );
  boolean(
    cases.missing_key_fail_closed.vaultMutated,
    false,
    'missing_key_fail_closed.vaultMutated',
  );
  exactKeys(cases.upgrade, [
    'status',
    'applicable',
    'priorProductCode',
    'priorRemoved',
  ], 'cases.upgrade');
  if (expectedPrior === null) {
    if (
      cases.upgrade.status !== 'not-applicable'
      || cases.upgrade.applicable !== false
      || cases.upgrade.priorProductCode !== null
      || cases.upgrade.priorRemoved !== null
      || provenance.priorMsi !== null
    ) {
      reject('upgrade evidence is inconsistent without a prior package');
    }
  } else {
    if (
      cases.upgrade.status !== 'complete'
      || cases.upgrade.applicable !== true
      || cases.upgrade.priorRemoved !== true
    ) {
      reject('upgrade evidence is inconsistent with the prior package');
    }
    if (targetDefinition.platform === 'windows') {
      msiIdentity(provenance.priorMsi, 'provenance.priorMsi');
      same(
        cases.upgrade.priorProductCode,
        provenance.priorMsi.productCode,
        'prior upgrade ProductCode differs from prior provenance',
      );
      if (provenance.priorMsi.productCode === provenance.msi.productCode) {
        reject('prior and current MSI ProductCode cannot collide');
      }
      if (provenance.priorMsi.upgradeCode !== provenance.msi.upgradeCode) {
        reject('prior and current MSI upgrade identities differ');
      }
    } else if (
      cases.upgrade.priorProductCode !== null
      || provenance.priorMsi !== null
    ) {
      reject('non-Windows upgrade cannot contain ProductCode evidence');
    }
  }
  passCase(cases.uninstall, 'cases.uninstall', [
    'filesAbsent',
    'registrationAbsent',
    'productCode',
  ]);
  boolean(cases.uninstall.filesAbsent, true, 'uninstall.filesAbsent');
  if (targetDefinition.platform === 'windows') {
    boolean(cases.uninstall.registrationAbsent, true, 'uninstall.registrationAbsent');
    same(
      cases.uninstall.productCode,
      provenance.msi.productCode,
      'uninstall ProductCode differs from provenance',
    );
  } else if (
    cases.uninstall.registrationAbsent !== null
    || cases.uninstall.productCode !== null
  ) {
    reject('non-Windows uninstall registration must be null');
  }
  return evidence;
}

function fileSha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    reject(`${label} is not valid JSON: ${error.message}`);
  }
}

function readPackageContext(packagePath, target) {
  const definition = targetPlatforms.get(target);
  if (!definition) reject(`unsupported target ${target}`);
  const resolved = path.resolve(packagePath);
  if (!resolved.endsWith(definition.extension)) {
    reject(`package for ${target} must end in ${definition.extension}`);
  }
  const directory = path.dirname(resolved);
  const name = path.basename(resolved);
  const buildEvidencePath = path.join(directory, 'build-evidence.json');
  const buildEvidence = readJson(buildEvidencePath, 'build evidence');
  if (
    buildEvidence.schemaVersion !== 1
    || buildEvidence.source !== 'committed-git-archive'
    || buildEvidence.mode !== 'production'
    || buildEvidence.target !== target
  ) {
    reject(`build evidence for ${name} is not target=${target}, mode=production`);
  }
  if (
    buildEvidence.package?.name !== name
    || buildEvidence.package?.sha256 !== fileSha256(resolved)
    || buildEvidence.package?.bytes !== statSync(resolved).size
  ) {
    reject(`build evidence for ${name} does not match package digest`);
  }
  string(buildEvidence.revision, 'build evidence revision', revisionPattern);
  const packageSidecar = path.join(directory, 'package.sha256');
  const checksum = /^([a-f0-9]{64})  (.+)\n?$/.exec(
    readFileSync(packageSidecar, 'utf8'),
  );
  if (
    !checksum
    || checksum[1] !== buildEvidence.package.sha256
    || checksum[2] !== name
  ) {
    reject(`package SHA-256 sidecar for ${name} is inconsistent`);
  }
  let msi = null;
  if (target === 'x86_64-pc-windows-msvc') {
    msi = {
      productCode: buildEvidence.runtime?.msiProductCode,
      packageCode: buildEvidence.runtime?.msiPackageCode,
      upgradeCode: buildEvidence.runtime?.msiUpgradeCode
        ?? 'd170233e-c048-5c19-9bc4-8fe8196b1eb9',
    };
    msiIdentity(msi, 'build evidence MSI identity');
  }
  return {
    package: { name, sha256: buildEvidence.package.sha256 },
    buildEvidenceSha256: fileSha256(buildEvidencePath),
    revision: buildEvidence.revision,
    msi,
  };
}

export function readSmokeProvenance(target, packagePath, priorPath = '') {
  const current = readPackageContext(packagePath, target);
  const prior = priorPath ? readPackageContext(priorPath, target) : null;
  if (prior) {
    if (prior.package.sha256 === current.package.sha256) {
      reject('prior package must contain different production bytes');
    }
    if (target === 'x86_64-pc-windows-msvc') {
      if (
        prior.msi.productCode === current.msi.productCode
        || prior.msi.packageCode === current.msi.packageCode
      ) {
        reject('prior and current MSI package identities collide');
      }
      if (prior.msi.upgradeCode !== current.msi.upgradeCode) {
        reject('prior and current MSI upgrade identities differ');
      }
    }
  }
  return {
    expected: {
      target,
      mode: 'production',
      package: current.package,
      priorPackage: prior?.package ?? null,
      buildEvidenceSha256: current.buildEvidenceSha256,
      priorBuildEvidenceSha256: prior?.buildEvidenceSha256 ?? null,
    },
    current,
    prior,
  };
}

function parseArguments(arguments_) {
  const options = {};
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (!argument.startsWith('--') || index + 1 >= arguments_.length) {
      reject(`invalid argument ${argument}`);
    }
    const key = argument.slice(2);
    if (Object.hasOwn(options, key)) reject(`duplicate argument --${key}`);
    options[key] = arguments_[index + 1];
    index += 1;
  }
  return options;
}

function assertOptionKeys(options, required, optional = []) {
  exactKeys(options, [...required, ...Object.keys(options).filter((key) => optional.includes(key))], 'options');
  for (const key of required) {
    if (!Object.hasOwn(options, key)) reject(`missing --${key}`);
  }
}

function cli() {
  const [command, ...arguments_] = process.argv.slice(2);
  const options = parseArguments(arguments_);
  if (command === 'preflight') {
    assertOptionKeys(options, ['target', 'package'], ['prior']);
    readSmokeProvenance(options.target, options.package, options.prior ?? '');
    return;
  }
  if (command === 'verify') {
    assertOptionKeys(
      options,
      ['target', 'package', 'evidence'],
      ['prior'],
    );
    const provenance = readSmokeProvenance(
      options.target,
      options.package,
      options.prior ?? '',
    );
    const evidence = readJson(options.evidence, 'smoke evidence');
    validateSmokeEvidence(evidence, provenance.expected);
    if (
      evidence.provenance.revision !== provenance.current.revision
      || JSON.stringify(evidence.provenance.msi)
        !== JSON.stringify(provenance.current.msi)
      || JSON.stringify(evidence.provenance.priorMsi)
        !== JSON.stringify(provenance.prior?.msi ?? null)
    ) {
      reject('provenance identities differ from package build evidence');
    }
    return;
  }
  if (command === 'verify-release') {
    assertOptionKeys(options, ['target', 'package', 'evidence']);
    const current = readPackageContext(options.package, options.target);
    const evidence = readJson(options.evidence, 'smoke evidence');
    validateSmokeEvidence(evidence, {
      target: options.target,
      mode: 'production',
      package: current.package,
      priorPackage: evidence.priorPackage,
      buildEvidenceSha256: current.buildEvidenceSha256,
      priorBuildEvidenceSha256:
        evidence.provenance?.priorBuildEvidenceSha256 ?? null,
    });
    if (
      evidence.provenance.revision !== current.revision
      || JSON.stringify(evidence.provenance.msi) !== JSON.stringify(current.msi)
    ) {
      reject('provenance identities differ from package build evidence');
    }
    return;
  }
  reject(`unknown command ${command ?? ''}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    cli();
  } catch (error) {
    console.error(`Desktop smoke evidence failed: ${error.message}`);
    process.exitCode = 1;
  }
}
