#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultTargetsPath = path.join(scriptDirectory, 'desktop-targets.json');
const nodeVersion = '24.22.3';
const nodeVersionOutput = `v${nodeVersion}`;
const sdkVersion = '1.0.34';
const sqliteVersion = '13.2.0';
const guardianVersion = '0.1.0';
const maximumResourceBytes = 256 * 1024 * 1024;
const sha256Pattern = /^[0-9a-f]{64}$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const outputReservationFile = '.factory-desktop-package-reservation';

const targetDefinitions = new Map([
  [
    'x86_64-unknown-linux-gnu',
    {
      platform: 'linux',
      arch: 'x64',
      binaryFormat: 'elf',
      binaryMachine: 62,
      guardian: 'factory-desktop-guardian',
      archive: 'node-v24.22.3-linux-x64.tar.xz',
      sha256: '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb',
      nodeExecutable: 'bin/node',
      sqlitePrebuild: 'linux-x64.node',
      copilotPackage: '@github/copilot-sdk-linux-x64',
      koffiPackage: '@koromix/koffi-linux-x64',
      bundle: 'appimage',
      libc: 'glibc',
      copilotExecutables: [
        'prebuilds/linux-x64/copilot-runtime',
        'ripgrep/bin/linux-x64/rg',
        'tgrep/bin/linux-x64/tgrep',
      ],
    },
  ],
  [
    'x86_64-pc-windows-msvc',
    {
      platform: 'win32',
      arch: 'x64',
      binaryFormat: 'pe',
      binaryMachine: 0x8664,
      guardian: 'factory-desktop-guardian.exe',
      archive: 'node-v24.22.3-win-x64.zip',
      sha256: 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',
      nodeExecutable: 'node.exe',
      sqlitePrebuild: 'win32-x64.node',
      copilotPackage: '@github/copilot-sdk-win32-x64',
      koffiPackage: '@koromix/koffi-win32-x64',
      bundle: 'msi',
      copilotExecutables: [
        'plugins/computer-use/CopilotComputerUse.exe',
        'plugins/computer-use/computer-use-mcp.exe',
        'prebuilds/win32-x64/copilot-runtime.exe',
        'ripgrep/bin/win32-x64/rg.exe',
        'tgrep/bin/win32-x64/tgrep.exe',
      ],
    },
  ],
  [
    'aarch64-apple-darwin',
    {
      platform: 'darwin',
      arch: 'arm64',
      binaryFormat: 'mach-o',
      binaryMachine: 0x0100000c,
      guardian: 'factory-desktop-guardian',
      archive: 'node-v24.22.3-darwin-arm64.tar.gz',
      sha256: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
      nodeExecutable: 'bin/node',
      sqlitePrebuild: 'darwin-arm64.node',
      copilotPackage: '@github/copilot-sdk-darwin-arm64',
      koffiPackage: '@koromix/koffi-darwin-arm64',
      bundle: 'dmg',
      copilotExecutables: [
        'plugins/computer-use/Copilot Computer Use.app/Contents/MacOS/Copilot Computer Use',
        'plugins/computer-use/computer-use-mcp',
        'prebuilds/darwin-arm64/copilot-runtime',
        'ripgrep/bin/darwin-arm64/rg',
        'tgrep/bin/darwin-arm64/tgrep',
      ],
    },
  ],
]);

function fail(message) {
  throw new Error(message);
}

function canonicalJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function normalized(relative) {
  return relative.split(path.sep).join('/');
}

function sorted(values) {
  return [...values].sort((left, right) => (
    Buffer.from(left).compare(Buffer.from(right))
  ));
}

function parseOptions(arguments_) {
  const options = {};
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (!argument.startsWith('--') || index + 1 >= arguments_.length) {
      fail(`Invalid option ${argument}`);
    }
    const key = argument.slice(2);
    if (Object.hasOwn(options, key)) fail(`Duplicate option --${key}`);
    options[key] = arguments_[index + 1];
    index += 1;
  }
  return options;
}

function assertOnlyOptions(options, allowed, required = []) {
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) fail(`Unknown option --${key}`);
  }
  for (const key of required) {
    if (!(key in options)) fail(`Missing option --${key}`);
  }
}

function readTargets(targetsPath = defaultTargetsPath) {
  let rows;
  try {
    rows = JSON.parse(readFileSync(targetsPath, 'utf8'));
  } catch (error) {
    fail(`Cannot read desktop target manifest: ${error.message}`);
  }
  if (!Array.isArray(rows) || rows.length !== targetDefinitions.size) {
    fail('Desktop targets must contain exactly three rows');
  }
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') fail('Desktop target rows must be objects');
    if (typeof row.target !== 'string' || !targetDefinitions.has(row.target)) {
      fail(`Unknown desktop target ${String(row.target)}`);
    }
    if (seen.has(row.target)) fail(`Duplicate desktop target ${row.target}`);
    seen.add(row.target);
    const definition = targetDefinitions.get(row.target);
    for (const field of [
      'archive',
      'sha256',
      'nodeExecutable',
      'sqlitePrebuild',
      'copilotPackage',
      'bundle',
    ]) {
      if (typeof row[field] !== 'string' || row[field] !== definition[field]) {
        fail(`Desktop target field ${row.target}.${field} is not the pinned value`);
      }
    }
    if (!sha256Pattern.test(row.sha256)) {
      fail(`Desktop target checksum is invalid for ${row.target}`);
    }
  }
  if (seen.size !== targetDefinitions.size) {
    fail('Desktop target manifest is incomplete');
  }
  return new Map(rows.map((row) => [row.target, row]));
}

function getDefinition(options, required) {
  const targetsPath = options.targets ?? defaultTargetsPath;
  const rows = readTargets(targetsPath);
  if (!rows.has(options.target)) fail(`Unsupported desktop target ${String(options.target)}`);
  const target = options.target;
  const row = rows.get(target);
  const definition = targetDefinitions.get(target);
  if (required?.host && (
    process.platform !== definition.platform || process.arch !== definition.arch
  )) {
    fail(
      `Host ${process.platform}/${process.arch} does not match ${definition.platform}/${definition.arch}`,
    );
  }
  return { row, definition, target, targetsPath };
}

function assertRoot(root) {
  if (!existsSync(root)) fail(`Resource root does not exist: ${root}`);
  const real = realpathSync(root);
  if (!statSync(real).isDirectory()) fail(`Resource root is not a directory: ${root}`);
  return real;
}

function walk(root) {
  const directories = [];
  const files = [];
  const visit = (directory, prefix = '') => {
    for (const name of sorted(readdirSync(directory))) {
      const full = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const metadata = lstatSync(full);
      if (metadata.isSymbolicLink()) fail(`Symlink resource is forbidden: ${relative}`);
      if (metadata.isDirectory()) {
        directories.push(relative);
        visit(full, relative);
      } else if (metadata.isFile()) {
        files.push({ relative, full, size: metadata.size });
      } else {
        fail(`Unsupported resource type: ${relative}`);
      }
    }
  };
  visit(root);
  return {
    directories: sorted(directories),
    files: files.sort((left, right) => (
      Buffer.from(left.relative).compare(Buffer.from(right.relative))
    )),
  };
}

function fileSha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function stableTreeDigest(root, prefix) {
  const subtree = path.join(root, prefix);
  if (!existsSync(subtree)) fail(`Missing digest component ${prefix}`);
  const tree = walk(subtree);
  const hash = createHash('sha256');
  hash.update(`tree\0${prefix.replaceAll(path.sep, '/')}\0`);
  for (const directory of tree.directories) {
    hash.update(`d\0${normalized(directory)}\0`);
  }
  for (const file of tree.files) {
    hash.update(`f\0${normalized(file.relative)}\0${fileSha256(file.full)}\0`);
  }
  return hash.digest('hex');
}

const forbiddenDirectoryNames = new Set([
  '.cache',
  '.direnv',
  '.git',
  '.github',
  '.gnupg',
  '.idea',
  '.ssh',
  '.vscode',
  '__tests__',
  'benchmark',
  'benchmarks',
  'certificate',
  'certificates',
  'credential',
  'credentials',
  'coverage',
  'fixture',
  'fixtures',
  'key',
  'keys',
  'proof',
  'proofs',
  'secret',
  'secrets',
  'signing',
  'test',
  'tests',
]);
const forbiddenFileNames = new Set([
  '.authinfo',
  '.dockercfg',
  '.env',
  '.envrc',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.yarnrc',
  '.yarnrc.yml',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_rsa',
  'npm-debug.log',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'thumbs.db',
  '.ds_store',
]);
const forbiddenSuffix = /(?:\.(?:map|sqlite3?(?:-(?:wal|shm|journal))?|db(?:-(?:wal|shm|journal))?|key|pem|pfx|p12|p8|pvk|spk|spc|der|cer|crt|csr|jks|keystore|snk|sig|sign|asc|gpg|pgp|age|mobileprovision|provisionprofile|entitlements|p7b|p7c|p7m|p7s|orig|rej|bak|backup|swp)|\.package-lock\.json)$/i;
const developmentFile = /(?:^|\/)[^/]+\.(?:test|spec|tst)\.[^/]+$/i;
const executableExtension = /\.(?:exe|com|cmd|bat|ps1)$/i;

function validateForbidden(root, tree) {
  const nonEmptyDirectories = new Set();
  for (const file of tree.files) {
    const parts = normalized(file.relative).split('/');
    parts.pop();
    while (parts.length > 0) {
      nonEmptyDirectories.add(parts.join('/'));
      parts.pop();
    }
  }
  for (const directory of tree.directories) {
    if (!nonEmptyDirectories.has(directory)) {
      fail(`empty resource directory ${directory}`);
    }
    if (normalized(directory).split('/').some(
      (part) => forbiddenDirectoryNames.has(part.toLowerCase()),
    )) {
      fail(`forbidden resource ${normalized(directory)}`);
    }
  }
  for (const file of tree.files) {
    const relative = normalized(file.relative);
    const parts = relative.split('/');
    const name = parts.at(-1).toLowerCase();
    if (
      /^\.env(?:rc)?(?:\.|$)/i.test(name)
      || /^npm-debug\.log(?:\..+)?$/i.test(name)
      || forbiddenFileNames.has(name)
      || forbiddenSuffix.test(relative)
      || developmentFile.test(relative)
      || parts.slice(0, -1).some((part) => (
        forbiddenDirectoryNames.has(part.toLowerCase())
      ))
      || /(?:^|\/)(?:proof-steps|prove-team-runs|copilot-cloud-trial|copilot-portal-trial)\.[^/]+$/i.test(relative)
    ) {
      fail(`forbidden resource ${relative}`);
    }
    if (file.size > maximumResourceBytes) {
      fail(`oversized resource ${relative}`);
    }
    if (
      relative.includes('/node_modules/.bin/')
      || relative.includes('/node_modules/.cache/')
    ) {
      fail(`forbidden resource ${relative}`);
    }
  }
}

function parsePackageJson(full, context) {
  try {
    const value = JSON.parse(readFileSync(full, 'utf8'));
    if (
      typeof value !== 'object'
      || value === null
      || typeof value.name !== 'string'
      || typeof value.version !== 'string'
    ) {
      fail(`Invalid package metadata ${context}`);
    }
    return value;
  } catch (error) {
    if (String(error.message).startsWith('Invalid package metadata')) throw error;
    fail(`Invalid package metadata ${context}: ${error.message}`);
  }
}

function packageNamePath(name) {
  return name.startsWith('@') ? name.split('/').join(path.sep) : name;
}

function enumeratePackages(root) {
  const packages = [];
  const visitModules = (modules, prefix) => {
    if (!existsSync(modules)) return;
    for (const entry of sorted(readdirSync(modules))) {
      const full = path.join(modules, entry);
      const relative = normalized(path.join(prefix, entry));
      const metadata = lstatSync(full);
      if (entry.startsWith('.')) {
        if (entry === '.bin' || entry === '.cache') {
          fail(`development dependency metadata ${relative}`);
        }
        fail(`unowned node_modules entry ${relative}`);
      }
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        fail(`unowned node_modules entry ${relative}`);
      }
      if (entry.startsWith('@')) {
        const scope = full;
        for (const name of sorted(readdirSync(scope))) {
          visitPackage(path.join(scope, name), `${prefix}/${entry}/${name}`);
        }
        if (readdirSync(scope).length === 0) fail(`unowned node_modules scope ${relative}`);
        continue;
      }
      visitPackage(full, `${prefix}/${entry}`);
    }
  };
  const visitPackage = (directory, prefix) => {
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
      fail(`unowned node_modules entry ${normalized(prefix)}`);
    }
    const packageFile = path.join(directory, 'package.json');
    if (!existsSync(packageFile)) {
      fail(`unowned node_modules entry ${normalized(prefix)}`);
    }
    if (!lstatSync(packageFile).isFile()) {
      fail(`unowned node_modules entry ${normalized(prefix)}`);
    }
    const metadata = parsePackageJson(packageFile, prefix);
    packages.push({
      path: prefix.replace(/^\/+/, ''),
      name: metadata.name,
      version: metadata.version,
      directory,
      metadata,
    });
    visitModules(path.join(directory, 'node_modules'), `${prefix}/node_modules`);
  };
  visitModules(path.join(root, 'node_modules'), 'node_modules');
  return sorted(packages.map((item) => item.path)).map(
    (packagePath) => packages.find((item) => item.path === packagePath),
  );
}

function lockPackageName(packagePath, metadata) {
  const segments = packagePath.split('/');
  const moduleIndex = segments.lastIndexOf('node_modules');
  if (moduleIndex < 0 || moduleIndex + 1 >= segments.length) {
    fail(`Invalid package-lock package path ${packagePath}`);
  }
  const first = segments[moduleIndex + 1];
  const name = first.startsWith('@')
    ? `${first}/${segments[moduleIndex + 2] ?? ''}`
    : first;
  if (!name || name.endsWith('/')) fail(`Invalid package-lock package path ${packagePath}`);
  if (metadata.name !== undefined && metadata.name !== name) {
    fail(`package-lock name mismatch for ${packagePath}`);
  }
  return name;
}

function compareJsonObjects(actual, expected, context) {
  const actualKeys = sorted(Object.keys(actual ?? {}));
  const expectedKeys = sorted(Object.keys(expected ?? {}));
  if (
    JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)
    || actualKeys.some((key) => actual[key] !== expected[key])
  ) {
    fail(`${context} does not match the root package.json`);
  }
}

function parentLockPackage(packagePath) {
  const segments = packagePath.split('/');
  const moduleIndex = segments.lastIndexOf('node_modules');
  if (moduleIndex <= 0) return '';
  return segments.slice(0, moduleIndex).join('/');
}

function packagePlatformConstraints(metadata, context) {
  const constraints = {};
  for (const field of ['os', 'cpu', 'libc']) {
    const values = metadata[field];
    if (values === undefined) continue;
    if (
      !Array.isArray(values)
      || values.length === 0
      || values.some((value) => typeof value !== 'string' || value.length === 0)
    ) {
      fail(`${context} ${field} values are invalid`);
    }
    constraints[field] = sorted(values);
  }
  return constraints;
}

function packageOptionalDependencies(metadata, context) {
  const values = metadata.optionalDependencies ?? {};
  if (
    typeof values !== 'object'
    || values === null
    || Array.isArray(values)
    || Object.values(values).some((value) => typeof value !== 'string')
  ) {
    fail(`${context} optionalDependencies are invalid`);
  }
  return Object.fromEntries(sorted(Object.keys(values)).map((name) => (
    [name, values[name]]
  )));
}

function resolveLockPackage(packages, fromPackage, name) {
  let current = fromPackage;
  for (;;) {
    const candidate = `${current ? `${current}/` : ''}node_modules/${name}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (!current) return null;
    current = parentLockPackage(current);
  }
}

function supportsTarget(metadata, definition) {
  for (const [field, actual] of [
    ['os', definition.platform],
    ['cpu', definition.arch],
    ['libc', definition.libc],
  ]) {
    const values = metadata[field];
    if (values === undefined) continue;
    if (
      !Array.isArray(values)
      || values.length === 0
      || values.some((value) => typeof value !== 'string' || value.length === 0)
    ) {
      fail(`package-lock ${field} values are invalid`);
    }
    const positives = values.filter((value) => !value.startsWith('!'));
    const negatives = values.filter((value) => value.startsWith('!'))
      .map((value) => value.slice(1));
    if (
      (positives.length > 0 && (actual === undefined || !positives.includes(actual)))
      || negatives.includes(actual)
    ) {
      return false;
    }
  }
  return true;
}

function productionInventoryFromLock(lockFile, rootPackage, definition) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(lockFile, 'utf8'));
  } catch (error) {
    fail(`Cannot read production package lock: ${error.message}`);
  }
  if (
    lock?.lockfileVersion !== 3
    || !lock.packages
    || typeof lock.packages !== 'object'
    || Array.isArray(lock.packages)
    || !lock.packages['']
  ) {
    fail('Production package lock is not npm lockfile v3');
  }
  const rootLock = lock.packages[''];
  compareJsonObjects(
    rootLock.dependencies,
    rootPackage.dependencies,
    'package-lock production dependencies',
  );
  compareJsonObjects(
    rootLock.optionalDependencies,
    rootPackage.optionalDependencies,
    'package-lock optional production dependencies',
  );
  if (rootLock.name !== rootPackage.name || rootLock.version !== rootPackage.version) {
    fail('package-lock root package metadata does not match package.json');
  }
  const inventory = new Map();
  const pending = [];
  const enqueue = (fromPackage, dependency, optional = false) => {
    const packagePath = resolveLockPackage(lock.packages, fromPackage, dependency);
    if (!packagePath) {
      fail(`package-lock is missing production dependency ${dependency}`);
    }
    const metadata = lock.packages[packagePath];
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      fail(`package-lock package is invalid at ${packagePath}`);
    }
    if (!supportsTarget(metadata, definition)) {
      if (!optional) {
        fail(`required production dependency ${dependency} does not support the target`);
      }
      return;
    }
    if (metadata.link) fail(`package-lock links are forbidden at ${packagePath}`);
    if (typeof metadata.version !== 'string' || metadata.version.length === 0) {
      fail(`package-lock version is missing for ${packagePath}`);
    }
    pending.push(packagePath);
  };
  for (const dependency of Object.keys(rootLock.dependencies ?? {})) {
    enqueue('', dependency);
  }
  for (const dependency of Object.keys(rootLock.optionalDependencies ?? {})) {
    enqueue('', dependency, true);
  }
  while (pending.length > 0) {
    const packagePath = pending.pop();
    if (inventory.has(packagePath)) continue;
    const metadata = lock.packages[packagePath];
    inventory.set(packagePath, {
      path: packagePath,
      name: lockPackageName(packagePath, metadata),
      version: metadata.version,
      ...packagePlatformConstraints(metadata, `package-lock ${packagePath}`),
      ...(Object.keys(metadata.optionalDependencies ?? {}).length > 0
        ? {
          optionalDependencies: packageOptionalDependencies(
            metadata,
            `package-lock ${packagePath}`,
          ),
        }
        : {}),
    });
    for (const dependency of Object.keys(metadata.dependencies ?? {})) {
      enqueue(packagePath, dependency);
    }
    for (const dependency of Object.keys(metadata.optionalDependencies ?? {})) {
      enqueue(packagePath, dependency, true);
    }
    for (const [dependency] of Object.entries(metadata.peerDependencies ?? {})) {
      enqueue(
        packagePath,
        dependency,
        metadata.peerDependenciesMeta?.[dependency]?.optional === true,
      );
    }
  }
  return sorted(inventory.values().map((item) => item.path)).map(
    (packagePath) => inventory.get(packagePath),
  );
}

function parseManifestInventory(value) {
  if (!Array.isArray(value)) fail('Runtime production package inventory is invalid');
  const seen = new Set();
  const inventory = value.map((item) => {
    if (
      !item
      || typeof item !== 'object'
      || typeof item.path !== 'string'
      || typeof item.name !== 'string'
      || typeof item.version !== 'string'
      || !item.path.startsWith('node_modules/')
      || seen.has(item.path)
      || sorted(Object.keys(item)).some((key) => (
        ![
          'path',
          'name',
          'version',
          'os',
          'cpu',
          'libc',
          'optionalDependencies',
        ].includes(key)
      ))
    ) {
      fail('Runtime production package inventory is invalid');
    }
    seen.add(item.path);
    return {
      path: item.path,
      name: item.name,
      version: item.version,
      ...packagePlatformConstraints(item, `runtime inventory ${item.path}`),
      ...(item.optionalDependencies !== undefined
        ? {
          optionalDependencies: packageOptionalDependencies(
            item,
            `runtime inventory ${item.path}`,
          ),
        }
        : {}),
    };
  });
  if (JSON.stringify(inventory) !== JSON.stringify(sorted(inventory.map((item) => item.path)).map(
    (packagePath) => inventory.find((item) => item.path === packagePath),
  ))) {
    fail('Runtime production package inventory is not canonical');
  }
  return inventory;
}

function validateProductionPackages(root, authoritativeInventory) {
  const packageJson = parsePackageJson(
    path.join(root, 'package.json'),
    'package.json',
  );
  const dependencies = packageJson.dependencies ?? {};
  const optionalDependencies = packageJson.optionalDependencies ?? {};
  if (
    typeof dependencies !== 'object'
    || dependencies === null
    || Array.isArray(dependencies)
  ) {
    fail('Root production dependencies are invalid');
  }
  if (
    typeof optionalDependencies !== 'object'
    || optionalDependencies === null
    || Array.isArray(optionalDependencies)
  ) {
    fail('Root optional production dependencies are invalid');
  }
  const packages = enumeratePackages(root);
  const expected = new Map(
    authoritativeInventory.map((item) => [item.path, item]),
  );
  const installed = new Map(packages.map((item) => [item.path, item]));
  for (const item of packages) {
    const lockItem = expected.get(item.path);
    if (!lockItem) {
      if (Object.hasOwn(packageJson.devDependencies ?? {}, item.name)) {
        fail(`development dependency ${item.name}`);
      }
      fail(`unowned node_modules entry ${item.path}`);
    }
    if (item.name !== lockItem.name) {
      fail(
        `installed package name mismatch at ${item.path}: expected ${lockItem.name}, found ${item.name}`,
      );
    }
    if (item.version !== lockItem.version) {
      fail(
        `installed package version mismatch for ${item.name}: expected ${lockItem.version}, found ${item.version}`,
      );
    }
    const installedConstraints = packagePlatformConstraints(
      item.metadata,
      `installed package ${item.path}`,
    );
    const lockConstraints = packagePlatformConstraints(
      lockItem,
      `runtime inventory ${item.path}`,
    );
    if (JSON.stringify(installedConstraints) !== JSON.stringify(lockConstraints)) {
      fail(`installed package platform constraints mismatch at ${item.path}`);
    }
    const installedOptionalDependencies = packageOptionalDependencies(
      item.metadata,
      `installed package ${item.path}`,
    );
    const lockOptionalDependencies = packageOptionalDependencies(
      lockItem,
      `runtime inventory ${item.path}`,
    );
    if (
      JSON.stringify(installedOptionalDependencies)
        !== JSON.stringify(lockOptionalDependencies)
    ) {
      fail(`installed package optional dependencies mismatch at ${item.path}`);
    }
  }
  for (const lockItem of authoritativeInventory) {
    if (!installed.has(lockItem.path)) {
      fail(`Missing production dependency ${lockItem.name} at ${lockItem.path}`);
    }
  }
  return authoritativeInventory;
}

function collectLicenses(options) {
  assertOnlyOptions(options, new Set(['root']), ['root']);
  const root = assertRoot(options.root);
  const packages = enumeratePackages(root);
  mkdirSync(path.join(root, 'licenses', 'packages'), { recursive: true });
  for (const item of packages) {
    const destination = path.join(root, 'licenses', 'packages', ...item.path.split('/'));
    mkdirSync(destination, { recursive: true });
    const names = sorted(readdirSync(item.directory)).filter((name) => (
      /^(?:licen[sc]e|copying)(?:[._-].*)?$/i.test(name)
      && statSync(path.join(item.directory, name)).isFile()
    ));
    if (names.length > 0) {
      for (const name of names) {
        copyFileSync(path.join(item.directory, name), path.join(destination, name));
      }
      continue;
    }
    const license = typeof item.metadata.license === 'string'
      ? item.metadata.license
      : '';
    if (!license) fail(`Package ${item.name} does not declare a license`);
    writeFileSync(
      path.join(destination, 'LICENSE-NOTICE.txt'),
      `${item.name} ${item.version}\nSPDX-License-Identifier: ${license}\n`,
    );
  }
}

function architectureOf(buffer) {
  if (buffer.length >= 64 && buffer[0] === 0x4d && buffer[1] === 0x5a) {
    const peOffset = buffer.readUInt32LE(0x3c);
    if (
      peOffset <= buffer.length - 6
      && buffer.toString('ascii', peOffset, peOffset + 4) === 'PE\0\0'
    ) {
      const machine = buffer.readUInt16LE(peOffset + 4);
      const architecture = machine === 0x8664 ? 'x64' : machine === 0xaa64 ? 'arm64' : `pe-${machine.toString(16)}`;
      return { format: 'pe', machine, architecture, executable: true };
    }
  }
  if (buffer.length >= 20 && buffer.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    const littleEndian = buffer[5] === 1;
    const class64 = buffer[4] === 2;
    if (!class64) return { format: 'elf', architecture: 'non-64-bit', executable: true };
    const machine = littleEndian ? buffer.readUInt16LE(18) : buffer.readUInt16BE(18);
    const type = littleEndian ? buffer.readUInt16LE(16) : buffer.readUInt16BE(16);
    const entrySize = littleEndian ? buffer.readUInt16LE(54) : buffer.readUInt16BE(54);
    const count = littleEndian ? buffer.readUInt16LE(56) : buffer.readUInt16BE(56);
    const tableOffsetValue = littleEndian
      ? Number(buffer.readBigUInt64LE(32))
      : Number(buffer.readBigUInt64BE(32));
    let executable = type === 2;
    for (let index = 0; index < count && tableOffsetValue + ((index + 1) * entrySize) <= buffer.length; index += 1) {
      const offset = tableOffsetValue + (index * entrySize);
      const segmentType = littleEndian
        ? buffer.readUInt32LE(offset)
        : buffer.readUInt32BE(offset);
      if (segmentType === 3) executable = true;
    }
    return {
      format: 'elf',
      machine,
      architecture: machine === 62 ? 'x64' : machine === 183 ? 'arm64' : `elf-${machine}`,
      executable,
    };
  }
  if (buffer.length >= 32) {
    const magic = buffer.readUInt32LE(0);
    if (magic === 0xfeedfacf || magic === 0xcffaedfe) {
      const little = magic === 0xfeedfacf;
      const cpu = little ? buffer.readUInt32LE(4) : buffer.readUInt32BE(4);
      const type = little ? buffer.readUInt32LE(12) : buffer.readUInt32BE(12);
      return {
        format: 'mach-o',
        machine: cpu,
        architecture: (cpu === 0x0100000c || cpu === 0x0c000001)
          ? 'arm64'
          : (cpu === 0x01000007 || cpu === 0x07000001)
            ? 'x64'
            : `mach-${cpu.toString(16)}`,
        executable: (type & 0xffff) === 2,
      };
    }
  }
  return null;
}

function inspectExecutable(full, relative) {
  const metadata = statSync(full);
  const bytes = readFileSync(full);
  const native = architectureOf(bytes);
  if (native) {
    const nativeModule = /\.(?:node|so(?:\.[0-9.]+)?|dylib|dll)$/i.test(relative);
    const executable = !nativeModule && (
      native.format === 'pe'
        ? /\.(?:exe|com)$/i.test(relative)
        : (metadata.mode & 0o111) !== 0
          && (native.executable || native.format === 'elf' || native.format === 'mach-o')
    );
    return { ...native, executable, relative };
  }
  if (executableExtension.test(relative)) {
    fail(`Invalid native executable ${relative}`);
  }
  if (
    process.platform !== 'win32'
    && (metadata.mode & 0o111) !== 0
    && bytes.subarray(0, 2).toString('utf8') === '#!'
  ) {
    return { format: 'script', architecture: null, executable: true, relative };
  }
  return null;
}

function executablePaths(tree) {
  const result = [];
  for (const file of tree.files) {
    const inspected = inspectExecutable(file.full, normalized(file.relative));
    if (inspected?.executable) result.push(inspected.relative);
  }
  return sorted(result);
}

function requireNativeArchitecture(full, relative, definition, executable = false) {
  const inspected = inspectExecutable(full, relative);
  if (!inspected || inspected.format === 'script') {
    fail(`Invalid ${executable ? 'executable' : 'native module'} ${relative}`);
  }
  if (inspected.format !== definition.binaryFormat) {
    fail(
      `binary format mismatch in ${relative}: expected ${definition.binaryFormat}, got ${inspected.format}`,
    );
  }
  if (inspected.machine !== definition.binaryMachine) {
    fail(
      `binary machine mismatch in ${relative}: expected ${definition.binaryMachine}, got ${inspected.machine}`,
    );
  }
  if (inspected.architecture !== definition.arch) {
    fail(`Architecture mismatch in ${relative}: ${inspected.architecture}`);
  }
  if (executable && !inspected.executable) {
    fail(`Native file is not an executable: ${relative}`);
  }
  if (!executable && inspected.format !== 'pe' && inspected.executable) {
    fail(`Native module is unexpectedly executable: ${relative}`);
  }
}

function validateNode(root, definition) {
  const relative = definition.nodeExecutable;
  const executable = path.join(root, ...relative.split('/'));
  if (!existsSync(executable) || !statSync(executable).isFile()) {
    fail(`Missing packaged Node runtime ${relative}`);
  }
  requireNativeArchitecture(executable, relative, definition, true);
  const probe = spawnSync(
    executable,
    ['-p', '`${process.version}:${process.platform}:${process.arch}`'],
    { encoding: 'utf8', windowsHide: true },
  );
  const actual = `${probe.stdout ?? ''}`.trim();
  if (probe.error || probe.status !== 0 || actual !== `${nodeVersionOutput}:${definition.platform}:${definition.arch}`) {
    fail(
      `packaged Node runtime is ${actual || probe.error?.message || `exit ${probe.status}`}; expected ${nodeVersionOutput}:${definition.platform}:${definition.arch}`,
    );
  }
  return fileSha256(executable);
}

function validateGuardian(root, definition) {
  const relative = definition.guardian;
  const guardian = path.join(root, relative);
  if (!existsSync(guardian) || !statSync(guardian).isFile()) {
    fail(`Missing factory-desktop-guardian executable ${relative}`);
  }
  requireNativeArchitecture(guardian, relative, definition, true);
  const probe = spawnSync(guardian, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const actual = `${probe.stdout ?? ''}`.trim();
  const expected = `factory-desktop-guardian ${guardianVersion}`;
  if (probe.error || probe.status !== 0 || actual !== expected) {
    fail(
      `factory-desktop-guardian version is ${actual || probe.error?.message || `exit ${probe.status}`}; expected ${expected}`,
    );
  }
  return fileSha256(guardian);
}

function validateSqlite(root, definition) {
  const metadata = parsePackageJson(
    path.join(root, 'node_modules', 'better-sqlite3', 'package.json'),
    'better-sqlite3',
  );
  if (metadata.name !== 'better-sqlite3' || metadata.version !== sqliteVersion) {
    fail(
      `better-sqlite3 package version must be ${sqliteVersion} (found ${metadata.name}@${metadata.version})`,
    );
  }
  const prebuilds = path.join(root, 'node_modules', 'better-sqlite3', 'prebuilds');
  if (!existsSync(prebuilds) || !statSync(prebuilds).isDirectory()) {
    fail('Missing better-sqlite3 prebuild directory');
  }
  const files = readdirSync(prebuilds)
    .filter((name) => statSync(path.join(prebuilds, name)).isFile())
    .sort();
  if (
    files.length !== 1
    || files[0] !== definition.sqlitePrebuild
  ) {
    fail(`better-sqlite3 prebuild must be exactly ${definition.sqlitePrebuild}`);
  }
  const relative = `node_modules/better-sqlite3/prebuilds/${files[0]}`;
  const full = path.join(root, ...relative.split('/'));
  requireNativeArchitecture(full, relative, definition);
  return { relative, sha256: fileSha256(full) };
}

function validateCopilot(root, definition) {
  const scope = path.join(root, 'node_modules', '@github');
  if (!existsSync(scope) || !statSync(scope).isDirectory()) {
    fail('Missing @github production package scope');
  }
  const platformPackages = readdirSync(scope)
    .filter((name) => name.startsWith('copilot-sdk-'))
    .sort();
  if (
    platformPackages.length !== 1
    || `@github/${platformPackages[0]}` !== definition.copilotPackage
  ) {
    fail(`Copilot SDK package must be exactly ${definition.copilotPackage}`);
  }
  const baseMetadata = parsePackageJson(
    path.join(scope, 'copilot-sdk', 'package.json'),
    '@github/copilot-sdk',
  );
  const platformMetadata = parsePackageJson(
    path.join(scope, platformPackages[0], 'package.json'),
    definition.copilotPackage,
  );
  if (baseMetadata.version !== sdkVersion || platformMetadata.version !== sdkVersion) {
    fail(`Copilot SDK version must be exactly ${sdkVersion}`);
  }
  if (
    platformMetadata.name !== definition.copilotPackage
    || !platformMetadata.os?.includes(definition.platform)
    || !platformMetadata.cpu?.includes(definition.arch)
  ) {
    fail(`Copilot SDK package does not match ${definition.platform}/${definition.arch}`);
  }
  for (const suffix of definition.copilotExecutables) {
    const relative = `node_modules/@github/${platformPackages[0]}/${suffix}`;
    const full = path.join(root, ...relative.split('/'));
    if (!existsSync(full) || !statSync(full).isFile()) {
      fail(`Missing Copilot SDK executable ${relative}`);
    }
    requireNativeArchitecture(full, relative, definition, true);
  }
  return stableTreeDigest(root, `node_modules/@github/${platformPackages[0]}`);
}

function validateNativeModules(root, tree, definition) {
  for (const file of tree.files) {
    if (!/\.(?:node|dll|dylib|so(?:\.\d+)*)$/i.test(file.relative)) continue;
    requireNativeArchitecture(file.full, normalized(file.relative), definition);
  }
  const packageScope = path.join(root, 'node_modules', '@koromix');
  if (existsSync(packageScope)) {
    const targetPackages = readdirSync(packageScope)
      .filter((name) => name.startsWith('koffi-'))
      .sort();
    if (targetPackages.length !== 1
      || `@koromix/${targetPackages[0]}` !== definition.koffiPackage) {
      fail(`Koffi target package must be exactly ${definition.koffiPackage}`);
    }
    const packagePrefix = `node_modules/@koromix/${targetPackages[0]}/`;
    const expectedNative = (
      `${packagePrefix}${definition.platform}_${definition.arch}/koffi.node`
    );
    const nativeModules = tree.files
      .map((file) => normalized(file.relative))
      .filter((relative) => (
        relative.startsWith(packagePrefix)
        && /\.(?:node|dll|dylib|so(?:\.\d+)*)$/i.test(relative)
      ))
      .sort();
    if (JSON.stringify(nativeModules) !== JSON.stringify([expectedNative])) {
      fail(
        `Koffi native module ABI must be exactly ${expectedNative}`
        + `, found ${nativeModules.join(', ') || 'none'}`,
      );
    }
  }
}

function validateLicenses(root, productionPackages) {
  const nodeLicense = path.join(root, 'licenses', 'node', 'LICENSE');
  if (!existsSync(nodeLicense) || statSync(nodeLicense).size === 0) {
    fail('Missing Node license');
  }
  for (const item of productionPackages) {
    const directory = path.join(root, 'licenses', 'packages', ...item.path.split('/'));
    if (!existsSync(directory) || !statSync(directory).isDirectory()) {
      fail(`Missing license directory for ${item.name}`);
    }
    if (!readdirSync(directory).some((name) => {
      const full = path.join(directory, name);
      return statSync(full).isFile() && statSync(full).size > 0;
    })) {
      fail(`Missing package license for ${item.name}`);
    }
  }
}

function validateDist(root, revision, builtAt) {
  const required = [
    'dist/build.json',
    'dist/server/main.js',
    'dist/server/management/desktop-sidecar.js',
    'dist/server/persistence/open.js',
    'dist/server/persistence/migrations.js',
    'dist/web/index.html',
  ];
  for (const relative of required) {
    const full = path.join(root, ...relative.split('/'));
    if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size === 0) {
      fail(`missing ${relative}`);
    }
  }
  const assetDirectory = path.join(root, 'dist', 'web', 'assets');
  if (
    !existsSync(assetDirectory)
    || !statSync(assetDirectory).isDirectory()
    || !readdirSync(assetDirectory).some((name) => statSync(path.join(assetDirectory, name)).isFile())
  ) {
    fail('missing dist/web/assets');
  }
  const build = JSON.parse(readFileSync(path.join(root, 'dist', 'build.json'), 'utf8'));
  if (!revisionPattern.test(build.revision ?? '') || build.revision !== revision) {
    fail('build revision does not match source revision');
  }
  if (build.builtAt !== builtAt) fail('Build timestamp does not match resource manifest');
  if (!(build.runUrl === null || typeof build.runUrl === 'string')) {
    fail('Build run URL metadata is invalid');
  }
  const sourceMigrations = walk(path.join(root, 'dist', 'server', 'persistence'))
    .files.filter((file) => file.relative.endsWith('.sql'));
  if (sourceMigrations.length === 0) fail('missing persistence migrations');
}

function scanSecrets(root, tree) {
  const credentialPatterns = [
    /-----BEGIN ((?:RSA |EC |OPENSSH )?PRIVATE KEY)-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END \1-----/,
    /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
    /\bgithub_pat_(?!gho_ghp_ghu_ghs_ghr_)[A-Za-z0-9_]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bnpm_[A-Za-z0-9]{20,}\b/,
    /\bglpat-[A-Za-z0-9_-]{20,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
    /\bAIza[0-9A-Za-z_-]{30,}\b/,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  ];
  const credentialAssignmentStart = (
    `\\b([A-Za-z_$][A-Za-z0-9_$-]*)\\b["'\u0060]?[ \\t]*([:=])[ \\t]*`
  );
  const benignCredentialValues = new Set([
    'change-me',
    'example',
    'hidden',
    'my-token',
    'not-a-secret',
    'placeholder',
    'redacted',
    'masked',
    'your-token',
  ]);
  const benignCredentialPatterns = [
    /^<(?:access[-_ ]?key|api[-_ ]?key|client[-_ ]?secret|credential|passphrase|password|redacted|secret|token)>$/i,
    /^\[(?:redacted|masked|hidden|placeholder|credential|secret|token|password)\]$/i,
    /^\{(?:redacted|masked|hidden|placeholder|credential|secret|token|password)\}$/i,
    /^\{\{[^{}]+\}\}$/i,
    /^\$(?:[A-Za-z_][A-Za-z0-9_]*)$/i,
    /^\$[\u00c0-\u00ff]$/,
    /^\$\{[A-Za-z_][A-Za-z0-9_.]*\}$/i,
    /^process\.env(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\[["'][^"']+["']\])$/i,
    /^import\.meta\.env(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?$/i,
    /^(?:\*+|x+|\?+)$/i,
    /^:$/,
    /^%(?:\d+\$)?@$/,
    /^%(?:[-+ #0']*)(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|j|z|t|L)?[A-Za-z%]$/,
    /^0[xX]%(?:[-+ #0']*)(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|j|z|t|L)?[A-Za-z%]$/,
  ];
  const benignNativeCredentialAssignments = new Map([
    ['passphrase', new Set(["password for '[sudo"])],
    ['Proxy-Authorization', new Set(['draining_407_bodyproxy'])],
    [
      'JSONBearer-passwordpassword',
      new Set([String.raw`:\u002f\u002f:\u002F\u002FSystem`]),
    ],
    ['password', new Set(['persistence:'])],
    ['refreshToken', new Set(['error:', 'context:error:'])],
  ]);
  const benignNativeCredentialLiterals = new Set([
    'ghs_passBashEditGrepGlob127',
  ]);
  const stripCredentialQuotes = (candidate) => {
    const value = candidate.trim();
    if (value.length < 2) return value;
    const quote = value[0];
    return (quote === '"' || quote === "'" || quote === '\u0060')
      && value.at(-1) === quote
      ? value.slice(1, -1)
      : value;
  };
  const isBenignCredential = (candidate) => {
    const value = stripCredentialQuotes(candidate);
    return benignCredentialValues.has(value.toLowerCase())
      || benignCredentialPatterns.some((pattern) => pattern.test(value));
  };
  const normalizeCredentialField = (name) => name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/[^a-z0-9]+/gi, '_')
    .replaceAll(/^_+|_+$/g, '')
    .toLowerCase();
  const isSensitiveCredentialField = (name) => {
    const normalized = normalizeCredentialField(name);
    const compact = name.replaceAll(/[^a-z0-9]/gi, '').toLowerCase();
    if (normalized === '') return false;
    if (
      /^(?:password|passphrase)$/.test(normalized)
      || /(?:^|_)(?:password|passphrase)$/.test(normalized)
      || /(?:password|passphrase)$/.test(compact)
    ) {
      return true;
    }
    if (
      normalized === 'token'
      || normalized === 'access_token'
      || normalized === 'auth_token'
      || normalized === 'refresh_token'
      || normalized === 'api_token'
      || normalized === 'client_secret'
      || normalized.endsWith('_client_secret')
      || normalized === 'secret_value'
      || normalized.endsWith('_secret_value')
      || normalized === 'connection_string'
      || normalized.endsWith('_connection_string')
      || compact.endsWith('clientsecret')
      || /(?:secretvalue|connectionstring)$/.test(compact)
    ) {
      return true;
    }
    if (
      /(?:^|_)(?:api|access|secret|private|encryption)_key$/.test(normalized)
      || /(?:^|_)(?:api|access|secret)_key_id$/.test(normalized)
      || /(?:^|_)secret_access_key(?:_id)?$/.test(normalized)
      || /(?:api|access|secret|private|encryption)key$/.test(compact)
      || /(?:api|access|secret)keyid$/.test(compact)
      || /secretaccesskey(?:id)?$/.test(compact)
    ) {
      return true;
    }
    return isAuthorizationField(name);
  };
  const isAuthorizationField = (name) => {
    const compact = name.replaceAll(/[^a-z0-9]/gi, '').toLowerCase();
    return compact === 'authorization'
      || compact.endsWith('httpauthorization')
      || compact.endsWith('proxyauthorization')
      || compact === 'authheader'
      || compact === 'authorizationheader';
  };
  const bareCredentialExpressionKeywords = new Set([
    'await',
    'class',
    'delete',
    'false',
    'function',
    'new',
    'nullptr',
    'return',
    'super',
    'this',
    'true',
    'typeof',
    'void',
    'yield',
  ]);
  const bareCredentialReferenceNames = new Set([
    'configured',
    'credential',
    'current',
    'eof',
    'fallback',
    'key',
    'left',
    'null',
    'nonempty',
    'passphrase',
    'passwd',
    'password',
    'previous',
    'primary',
    'pwd',
    'refresh',
    'refreshed',
    'right',
    'result',
    'secret',
    'source',
    'token',
    'undefined',
    'value',
  ]);
  const decodeUrlComponent = (value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const readCredentialExpressionEnd = (text, start) => {
    let quote = '';
    let escaped = false;
    let parentheses = 0;
    let brackets = 0;
    let braces = 0;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      const code = character.charCodeAt(0);
      if (quote) {
        if (!escaped && character === quote) quote = '';
        if (!escaped && character === '\\') escaped = true;
        else escaped = false;
        continue;
      }
      if (character === '"' || character === "'" || character === '\u0060') {
        quote = character;
        continue;
      }
      if (character === '(') parentheses += 1;
      else if (character === ')') {
        if (parentheses === 0 && brackets === 0 && braces === 0) return index;
        if (parentheses > 0) parentheses -= 1;
      } else if (character === '[') brackets += 1;
      else if (character === ']') {
        if (brackets === 0 && parentheses === 0 && braces === 0) return index;
        if (brackets > 0) brackets -= 1;
      } else if (character === '{') braces += 1;
      else if (character === '}') {
        if (braces === 0 && parentheses === 0 && brackets === 0) return index;
        if (braces > 0) braces -= 1;
      }
      if (
        code === 0
        || character === '\r'
        || character === '\n'
        || (
          parentheses === 0
          && brackets === 0
          && braces === 0
          && (character === ',' || character === ';')
        )
      ) {
        return index;
      }
    }
    return text.length;
  };
  const readAssignedCredentialValue = (text, start) => {
    if (start >= text.length) return null;
    if (text[start] === '(') {
      const end = readCredentialExpressionEnd(text, start);
      if (end > start + 1) {
        return {
          value: text.slice(start, end),
          quoted: false,
          end,
          expression: true,
        };
      }
    }
    const quote = text[start];
    if (quote === '"' || quote === "'" || quote === '\u0060') {
      let escaped = false;
      for (let index = start + 1; index < text.length; index += 1) {
        const character = text[index];
        const code = character.charCodeAt(0);
        if (!escaped && character === quote) {
          const end = index + 1;
          if (
            /^[ \t]*(?:===|!==|==|!=|\?\?|\?\.|\?|&&|\|\||[+*/%-]|\.(?:[A-Za-z_$]|\[))/.test(
              text.slice(end),
            )
          ) {
            const expressionEnd = readCredentialExpressionEnd(text, start);
            return {
              value: text.slice(start, expressionEnd),
              quoted: false,
              end: expressionEnd,
              expression: true,
            };
          }
          return {
            value: text.slice(start + 1, index),
            quoted: true,
            template: quote === '\u0060',
            end,
          };
        }
        if (code < 0x20 || code === 0x7f) return null;
        if (!escaped && character === '\\') escaped = true;
        else escaped = false;
      }
      return null;
    }
    if (text.startsWith('${', start)) {
      const shellEnd = text.indexOf('}', start + 2);
      if (shellEnd !== -1) {
        if (
          /^[ \t]*(?:===|!==|==|!=|\?\?|\?\.|\?|&&|\|\||[+*/%-]|\.(?:[A-Za-z_$]|\[))/.test(
            text.slice(shellEnd + 1),
          )
        ) {
          const expressionEnd = readCredentialExpressionEnd(text, start);
          return {
            value: text.slice(start, expressionEnd),
            quoted: false,
            end: expressionEnd,
            expression: true,
          };
        }
        return {
          value: text.slice(start, shellEnd + 1),
          quoted: false,
          end: shellEnd + 1,
        };
      }
    }
    const remainder = text.slice(start);
    const call = /^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*[A-Za-z_$][A-Za-z0-9_$]*[ \t]*\(/.exec(
      remainder,
    );
    if (call) {
      const opening = start + call[0].length - 1;
      let depth = 1;
      let quote = '';
      let escaped = false;
      for (let index = opening + 1; index < text.length; index += 1) {
        const character = text[index];
        if (quote) {
          if (!escaped && character === quote) quote = '';
          if (!escaped && character === '\\') escaped = true;
          else escaped = false;
          continue;
        }
        if (character === '"' || character === "'" || character === '\u0060') {
          quote = character;
        } else if (character === '(') {
          depth += 1;
        } else if (character === ')' && --depth === 0) {
          const end = index + 1;
          if (
            /^[ \t]*(?:===|!==|==|!=|\?\?|\?\.|\?|&&|\|\||[+*/%-]|\.(?:[A-Za-z_$]|\[))/.test(
              text.slice(end),
            )
          ) {
            const expressionEnd = readCredentialExpressionEnd(text, start);
            return {
              value: text.slice(start, expressionEnd),
              quoted: false,
              end: expressionEnd,
              expression: true,
            };
          }
          return {
            value: text.slice(start, end),
            quoted: false,
            end,
          };
        } else if (character === '\r' || character === '\n') {
          break;
        }
      }
    }
    const authorization = /^(?:Basic|Bearer|Token)[ \t]+/i.exec(remainder);
    const valueStart = start + (authorization?.[0].length ?? 0);
    const payloadQuote = authorization ? text[valueStart] : '';
    if (payloadQuote === '"' || payloadQuote === "'" || payloadQuote === '\u0060') {
      let escaped = false;
      for (let index = valueStart + 1; index < text.length; index += 1) {
        const character = text[index];
        if (!escaped && character === payloadQuote) {
          return {
            value: `${authorization[0]}${text.slice(valueStart + 1, index)}`,
            quoted: true,
            end: index + 1,
          };
        }
        if (!escaped && character === '\\') escaped = true;
        else escaped = false;
      }
      return null;
    }
    let end = valueStart;
    while (end < text.length) {
      const character = text[end];
      const code = character.charCodeAt(0);
      if (
        code < 0x21
        || code === 0x7f
        || /[,\;&"'`()[\]{}]/.test(character)
        || (!authorization && /[<>]/.test(character))
      ) {
        break;
      }
      end += 1;
    }
    if (end === start || (authorization && end === valueStart)) return null;
    const expression = /^[ \t]*(?:===|!==|==|!=|\?\?|\?\.|\?|&&|\|\||[+*/%-])/.test(
      text.slice(end),
    );
    const expressionEnd = expression
      ? readCredentialExpressionEnd(text, start)
      : end;
    return {
      value: text.slice(start, expressionEnd),
      quoted: false,
      end: expressionEnd,
      expression,
    };
  };
  const isBareCredentialReference = (value, fieldName) => {
    const normalizedValue = normalizeCredentialField(value);
    const normalizedField = normalizeCredentialField(fieldName);
    if (
      (
        normalizedValue.length > 0
        && (
          normalizedValue === normalizedField
          || normalizedValue.endsWith(normalizedField)
          || normalizedField.endsWith(normalizedValue)
        )
      )
      || bareCredentialExpressionKeywords.has(value.toLowerCase())
      || bareCredentialReferenceNames.has(value.toLowerCase())
      || /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(value)
      || /^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*[A-Za-z_$][A-Za-z0-9_$]*[ \t]*\([\s\S]*\)$/.test(value)
      || /^await\s+(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*[A-Za-z_$][A-Za-z0-9_$]*[ \t]*\([\s\S]*\)$/.test(value)
      || /^[A-Za-z_$][A-Za-z0-9_$]*\?\?(?:null|undefined|[A-Za-z_$][A-Za-z0-9_$]*)$/.test(value)
      || /^\?[0-9]+/.test(value)
      || /^[0-9]+\*[A-Za-z_$][A-Za-z0-9_$]*$/.test(value)
      || /^[0-9]+\*/.test(value)
      || /^\+[A-Za-z_$][A-Za-z0-9_$]*\)\s*;\s*switch\s*\(/.test(value)
      || /^(?:Get|Invoke|New|Request|Read|Receive|Acquire|Convert|Select)-[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z][A-Za-z0-9]*)*[ \t]+@?[A-Za-z_$][A-Za-z0-9_$]*/.test(value)
      || /[a-z][A-Z]/.test(value)
      || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)
    ) {
      return true;
    }
    return false;
  };
  const extractShellDefaultCandidates = (
    value,
    fieldName,
    forceSensitive,
    expandValue,
  ) => {
    const candidates = [];
    let found = false;
    const pattern = /\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}]*)\}/g;
    for (;;) {
      const match = pattern.exec(value);
      if (!match) break;
      if (!forceSensitive && !isSensitiveCredentialField(match[1])) continue;
      found = true;
      const fallback = stripCredentialQuotes(match[2]);
      if (fallback) {
        candidates.push(...expandValue(fallback, fieldName || match[1], true).candidates);
      }
    }
    return { found, candidates };
  };
  const extractUrlCandidates = (text, expandValue) => {
    const candidates = [];
    let found = false;
    const pattern = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`\x00-\x1f\x7f]+/gi;
    for (;;) {
      const match = pattern.exec(text);
      if (!match) break;
      found = true;
      let rawUrl = match[0];
      while (/[),.;>]$/.test(rawUrl)) rawUrl = rawUrl.slice(0, -1);
      let url;
      try {
        url = new URL(rawUrl);
      } catch {
        continue;
      }
      if (url.password) {
        candidates.push(...expandValue(
          decodeUrlComponent(url.password),
          'password',
          true,
        ).candidates);
      }
      for (const [name, value] of url.searchParams) {
        if (!isSensitiveCredentialField(name)) continue;
        candidates.push(...expandValue(value, name, true).candidates);
      }
    }
    return { found, candidates };
  };
  const extractLogicalCandidates = (
    value,
    fieldName,
    expandValue,
  ) => {
    const parts = [];
    let start = 0;
    let quote = '';
    let escaped = false;
    let parentheses = 0;
    let brackets = 0;
    let braces = 0;
    for (let index = 0; index < value.length - 1; index += 1) {
      const character = value[index];
      if (quote) {
        if (!escaped && character === quote) quote = '';
        if (!escaped && character === '\\') escaped = true;
        else escaped = false;
        continue;
      }
      if (character === '"' || character === "'" || character === '\u0060') {
        quote = character;
        continue;
      }
      if (character === '(') parentheses += 1;
      else if (character === ')') parentheses = Math.max(0, parentheses - 1);
      else if (character === '[') brackets += 1;
      else if (character === ']') brackets = Math.max(0, brackets - 1);
      else if (character === '{') braces += 1;
      else if (character === '}') braces = Math.max(0, braces - 1);
      if (
        parentheses !== 0
        || brackets !== 0
        || braces !== 0
        || !(
          (character === '|' && value[index + 1] === '|')
          || (character === '?' && value[index + 1] === '?')
        )
      ) {
        continue;
      }
      parts.push(value.slice(start, index));
      index += 1;
      start = index + 1;
    }
    if (parts.length === 0) return { found: false, candidates: [] };
    parts.push(value.slice(start));
    const candidates = [];
    for (const part of parts) {
      const candidate = part.trim();
      if (candidate) {
        candidates.push(...expandValue(candidate, fieldName, candidate[0] === '"' || candidate[0] === "'" || candidate[0] === '\u0060').candidates);
      }
    }
    return { found: true, candidates };
  };
  const extractCredentialValue = (
    rawValue,
    fieldName,
    quoted,
    depth = 0,
    dynamic = false,
  ) => {
    let value = stripCredentialQuotes(rawValue);
    for (;;) {
      const trimmed = value.trim();
      if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) break;
      let quote = '';
      let escaped = false;
      let depth = 0;
      let closing = -1;
      for (let index = 0; index < trimmed.length; index += 1) {
        const character = trimmed[index];
        if (quote) {
          if (!escaped && character === quote) quote = '';
          if (!escaped && character === '\\') escaped = true;
          else escaped = false;
          continue;
        }
        if (character === '"' || character === "'" || character === '\u0060') {
          quote = character;
        } else if (character === '(') {
          depth += 1;
        } else if (character === ')' && --depth === 0) {
          closing = index;
          break;
        }
      }
      if (closing !== trimmed.length - 1) break;
      value = trimmed.slice(1, -1).trim();
    }
    if (isBenignCredential(value)) {
      return { found: true, candidates: [] };
    }
    if (depth >= 4) {
      return {
        found: true,
        candidates: dynamic ? [] : [{ value, fieldName, quoted }],
      };
    }
    const candidates = [];
    let found = false;
    if (isAuthorizationField(fieldName)) {
      if (/^(?:Basic|Bearer|Token)$/i.test(value)) {
        return { found: true, candidates: [] };
      }
      const authorization = /^(?:Basic|Bearer|Token)[ \t]+(.+)$/i.exec(value);
      if (authorization) {
        found = true;
        candidates.push(...extractCredentialValue(
          authorization[1].trim(),
          fieldName,
          true,
          depth + 1,
        ).candidates);
      }
    }
    const shellDefaults = extractShellDefaultCandidates(
      value,
      fieldName,
      true,
      (candidate, candidateField, candidateQuoted) => extractCredentialValue(
        candidate,
        candidateField,
        candidateQuoted,
        depth + 1,
      ),
    );
    if (shellDefaults.found) {
      found = true;
      candidates.push(...shellDefaults.candidates);
    }
    const logical = extractLogicalCandidates(
      value,
      fieldName,
      (candidate, candidateField, candidateQuoted) => extractCredentialValue(
        candidate,
        candidateField,
        candidateQuoted,
        depth + 1,
      ),
    );
    if (logical.found) {
      found = true;
      candidates.push(...logical.candidates);
    }
    const urls = extractUrlCandidates(
      value,
      (candidate, candidateField, candidateQuoted) => extractCredentialValue(
        candidate,
        candidateField,
        candidateQuoted,
        depth + 1,
      ),
    );
    if (urls.found) {
      found = true;
      candidates.push(...urls.candidates);
    }
    const assignments = extractCredentialAssignments(value, depth + 1);
    if (assignments.found) {
      found = true;
      candidates.push(...assignments.candidates);
    }
    if (!shellDefaults.found && /\$\{[^}]+\}/.test(value)) {
      return { found: true, candidates };
    }
    if (found) return { found: true, candidates };
    if (/^\+[A-Za-z_$][A-Za-z0-9_$]*\)\s*;\s*switch\s*\(/.test(value)) {
      return { found: true, candidates: [] };
    }
    if (!quoted && isBareCredentialReference(value, fieldName)) {
      return { found: true, candidates: [] };
    }
    if (dynamic) return { found: true, candidates: [] };
    return {
      found: true,
      candidates: [{ value, fieldName, quoted }],
    };
  };
  const credentialStringContext = (text, index) => {
    const lineStart = Math.max(
      text.lastIndexOf('\n', index - 1),
      text.lastIndexOf('\r', index - 1),
      text.lastIndexOf('\0', index - 1),
    ) + 1;
    let quote = '';
    let quoteStart = -1;
    let escaped = false;
    for (let position = lineStart; position < index; position += 1) {
      const character = text[position];
      if (quote) {
        if (!escaped && character === quote) quote = '';
        if (!escaped && character === '\\') escaped = true;
        else escaped = false;
      } else if (
        character === '"'
        || character === "'"
        || character === '\u0060'
      ) {
        quote = character;
        quoteStart = position;
      }
    }
    if (!quote) return null;
    escaped = false;
    for (let end = index; end < text.length; end += 1) {
      const character = text[end];
      if (!escaped && character === quote) {
        return { quote, start: quoteStart, end, lineStart };
      }
      if (!escaped && character === '\\') escaped = true;
      else escaped = false;
    }
    return { quote, start: quoteStart, end: text.length, lineStart };
  };
  const isDirectLogicalFallback = (value) => (
    /(?:\|\||\?\?)/.test(value)
    && !/(?:===|!==|==|!=|&&|(?<![?.])\?(?![?.]))/.test(value)
  );
  const readColonPhrase = (text, start, fallbackEnd) => {
    let end = start;
    let interpolationDepth = 0;
    while (end < text.length) {
      const character = text[end];
      const code = character.charCodeAt(0);
      if (character === '$' && text[end + 1] === '{') {
        interpolationDepth += 1;
        end += 2;
        continue;
      }
      if (character === '}' && interpolationDepth > 0) {
        interpolationDepth -= 1;
        end += 1;
        continue;
      }
      if (
        code === 0
        || character === '\r'
        || character === '\n'
        || (
          interpolationDepth === 0
          && (
            character === ','
            || character === ';'
            || character === '}'
            || character === ')'
            || character === ']'
          )
        )
      ) {
        break;
      }
      end += 1;
    }
    const phrase = text.slice(start, end).trim();
    return phrase.includes(' ') ? { value: phrase, end } : {
      value: text.slice(start, fallbackEnd),
      end: fallbackEnd,
    };
  };
  const isDynamicReferenceExpression = (value) => (
    value === 'class'
    || /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\[[^\]\r\n,;]+\])*$/.test(value)
    || /^(?:await|delete|new|typeof|void)\s+[\s\S]+$/.test(value)
    || /^class(?:\s|$)/.test(value)
    || /^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*[A-Za-z_$][A-Za-z0-9_$]*\s*\([\s\S]*\)$/.test(value)
    || /^(?:async\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*|\([^)]*\))\s*=>[\s\S]+$/.test(value)
  );
  const isCredentialTypeExpression = (value) => (
    /^(?:any|bigint|boolean|Buffer|never|null|number|object|string|symbol|undefined|unknown|(?:[A-Z][A-Za-z0-9_$]*\.)*[A-Z][A-Za-z0-9_$]*)(?:\[\])?(?:\s*\|\s*(?:any|bigint|boolean|Buffer|never|null|number|object|string|symbol|undefined|unknown|(?:[A-Z][A-Za-z0-9_$]*\.)*[A-Z][A-Za-z0-9_$]*)(?:\[\])?)*$/.test(
      value,
    )
  );
  const isInsideObjectLiteral = (text, index) => {
    const start = Math.max(
      text.lastIndexOf('\n', index - 1),
      text.lastIndexOf('\r', index - 1),
    ) + 1;
    let quote = '';
    let escaped = false;
    let braces = 0;
    for (let position = start; position < index; position += 1) {
      const character = text[position];
      if (quote) {
        if (!escaped && character === quote) quote = '';
        if (!escaped && character === '\\') escaped = true;
        else escaped = false;
        continue;
      }
      if (
        character === '"'
        || character === "'"
        || character === '\u0060'
      ) {
        quote = character;
      } else if (character === '{') {
        braces += 1;
      } else if (character === '}') {
        braces = Math.max(0, braces - 1);
      }
    }
    return braces > 0
      || (
        text.lastIndexOf('{', index - 1)
        > text.lastIndexOf('}', index - 1)
      );
  };
  const isJSDocCredentialDescription = (
    text,
    index,
    separator,
    value,
    quoted,
  ) => {
    const commentOpen = text.lastIndexOf('/**', index);
    const commentClose = text.lastIndexOf('*/', index);
    const phrase = stripCredentialQuotes(value).trim();
    return separator === ':'
      && !quoted
      && commentOpen > commentClose
      && /^(?:[a-z]+\s+){5,}[a-z]+/i.test(phrase);
  };
  const isNullTerminatedDiagnosticLabel = (
    text,
    index,
    separator,
    assignment,
  ) => {
    const stringStart = text.lastIndexOf('\0', index - 1) + 1;
    const stringEnd = text.indexOf('\0', index);
    if (stringEnd < 0) return false;
    const diagnostic = text.slice(stringStart, stringEnd);
    return separator === ':'
      && !assignment.quoted
      && /^[a-z ,.:-]+$/i.test(diagnostic)
      && (diagnostic.match(/\b[a-z]+\b/gi)?.length ?? 0) >= 6;
  };
  const isBlockCommentDescription = (
    text,
    index,
    separator,
    valueStart,
  ) => {
    if (
      separator !== ':'
      || /^["'`]/.test(text.slice(valueStart).trimStart())
      || text.lastIndexOf('/*', index)
        <= text.lastIndexOf('*/', index)
    ) {
      return false;
    }
    const newline = text.indexOf('\n', valueStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const phrase = text.slice(valueStart, lineEnd)
      .replace(/\*\/.*$/, '')
      .trim();
    if (/^\s*\*\//.test(text.slice(valueStart, lineEnd))) return true;
    return (phrase.match(/[a-z]+/gi)?.length ?? 0) >= 5;
  };
  const isLineCommentDescription = (
    text,
    index,
    separator,
    valueStart,
  ) => {
    if (separator !== ':') return false;
    const lineStart = Math.max(
      text.lastIndexOf('\n', index - 1),
      text.lastIndexOf('\r', index - 1),
    ) + 1;
    const lineEndMarker = text.indexOf('\n', index);
    const lineEnd = lineEndMarker === -1 ? text.length : lineEndMarker;
    const commentStart = text.slice(lineStart, index).lastIndexOf('//');
    if (commentStart === -1) return false;
    const absoluteCommentStart = lineStart + commentStart;
    const previous = text[absoluteCommentStart - 1] ?? '';
    if (previous && !/[\s;{}]/.test(previous)) return false;
    const prefix = text.slice(absoluteCommentStart + 2, index).trim();
    const phrase = text.slice(valueStart, lineEnd).trim();
    return (prefix.match(/[a-z]+/gi)?.length ?? 0) >= 3
      && (phrase.match(/[a-z]+/gi)?.length ?? 0) >= 5;
  };
  const extractCredentialAssignments = (text, depth = 0) => {
    if (depth >= 4) return { found: false, candidates: [] };
    const candidates = [];
    let found = false;
    const pattern = new RegExp(credentialAssignmentStart, 'gi');
    for (;;) {
      const match = pattern.exec(text);
      if (!match) break;
      if (!isSensitiveCredentialField(match[1])) continue;
      if (
        match[2] === '='
        && (text[pattern.lastIndex] === '=' || text[pattern.lastIndex] === '>')
      ) {
        continue;
      }
      const stringContext = credentialStringContext(text, match.index);
      let descriptionString = false;
      if (
        stringContext
      ) {
        descriptionString = /(?:^|[,{])\s*["']description["']\s*:\s*$/i
          .test(text.slice(stringContext.lineStart, stringContext.start));
        const keyEnd = match.index + match[1].length;
        const quotedKey = text[match.index - 1] === stringContext.quote
          && text[keyEnd] === stringContext.quote
          && /^[ \t]*(?::|=)/.test(text.slice(stringContext.end + 1));
        const embeddedValueStart = text[pattern.lastIndex];
        const embeddedAssignment = pattern.lastIndex < stringContext.end
          && embeddedValueStart !== '"'
          && embeddedValueStart !== "'"
          && embeddedValueStart !== '\u0060';
        if (!quotedKey && !embeddedAssignment) continue;
      }
      if (
        match.index >= 2
        && text[match.index - 2] === '$'
        && text[match.index - 1] === '{'
      ) {
        continue;
      }
      let assignment = readAssignedCredentialValue(text, pattern.lastIndex);
      if (!assignment) continue;
      const lineStart = Math.max(
        text.lastIndexOf('\n', match.index - 1),
        text.lastIndexOf('\r', match.index - 1),
      ) + 1;
      if (
        match[2] === '='
        && /(?:^|\s)(?:export\s+|declare\s+)?type\s+$/.test(
          text.slice(lineStart, match.index),
        )
      ) {
        assignment = { ...assignment, expression: true };
      }
      if (
        match[2] === ':'
        && !assignment.quoted
        && !assignment.expression
      ) {
        const typeEnd = readCredentialExpressionEnd(
          text,
          pattern.lastIndex,
        );
        const typeValue = text.slice(pattern.lastIndex, typeEnd).trim();
        if (
          isCredentialTypeExpression(typeValue)
          && /[),;=]/.test(text[typeEnd] ?? '')
        ) {
          assignment = {
            ...assignment,
            value: typeValue,
            end: typeEnd,
            expression: true,
          };
        }
      }
      if (
        match[2] === ':'
        && !isAuthorizationField(match[1])
        && !assignment.quoted
        && !assignment.expression
      ) {
        const expressionEnd = readCredentialExpressionEnd(
          text,
          pattern.lastIndex,
        );
        const expression = text.slice(pattern.lastIndex, expressionEnd);
        const objectLiteral = isInsideObjectLiteral(text, match.index);
        const dynamicReference = (
          isDynamicReferenceExpression(expression)
          && (
            objectLiteral
            || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(expression)
          )
        );
        const numericEnumMember = (
          objectLiteral
          && (
            /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(match[1])
            || /^k[A-Z][A-Za-z0-9]+$/.test(match[1])
          )
          && /^(?:0|[1-9][0-9]*|0x[0-9A-F]+)$/.test(expression.trim())
        );
        const minifiedBooleanExpression = (
          /^!(?:0|1)$/.test(expression.trim())
        );
        const documentedTypeDescriptor = (
          /^non-empty string$/.test(expression.trim())
          && /Expected\s*\{\s*$/i.test(
            text.slice(Math.max(0, match.index - 64), match.index),
          )
        );
        if (
          dynamicReference
          || numericEnumMember
          || minifiedBooleanExpression
          || documentedTypeDescriptor
        ) {
          assignment = {
            ...assignment,
            value: expression,
            end: expressionEnd,
            expression: true,
          };
        } else {
          const phrase = readColonPhrase(
            text,
            pattern.lastIndex,
            assignment.end,
          );
          assignment = {
            ...assignment,
            value: phrase.value,
            end: phrase.end,
          };
        }
      }
      if (
        match[2] === ':'
        && assignment.quoted
        && normalizeCredentialField(match[1]) === 'secret_value'
        && stripCredentialQuotes(assignment.value) === 'BufferSource'
      ) {
        const enclosingObject = text.slice(
          Math.max(0, match.index - 512),
          match.index,
        );
        if (
          /(?:^|[,{])\s*[A-Za-z_$][A-Za-z0-9_$]*Params\s*:\s*\{[^{}]*$/
            .test(enclosingObject)
        ) {
          assignment = {
            ...assignment,
            expression: true,
          };
        }
      }
      if (
        !assignment.quoted
        && !assignment.expression
        && match.index > 0
        && text[match.index - 1] === '.'
      ) {
        const expressionEnd = readCredentialExpressionEnd(
          text,
          pattern.lastIndex,
        );
        const expression = text.slice(pattern.lastIndex, expressionEnd);
        if (isDynamicReferenceExpression(expression)) {
          assignment = {
            ...assignment,
            value: expression,
            end: expressionEnd,
            expression: true,
          };
        }
      }
      if (!assignment.quoted && !assignment.expression) {
        const expressionEnd = readCredentialExpressionEnd(
          text,
          pattern.lastIndex,
        );
        const expression = text.slice(pattern.lastIndex, expressionEnd);
        const escapedField = match[1].replaceAll(
          /[.*+?^${}()|[\]\\]/g,
          '\\$&',
        );
        const declaration = new RegExp(
          `\\b(?:const|let|var)\\s+${escapedField}\\s*=`,
        );
        const currentDeclaration = /(?:^|[;{}])\s*(?:const|let|var)\s+$/.test(
          text.slice(lineStart, match.index),
        );
        const numericNamedConstant = (
          currentDeclaration
          && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(match[1])
          && /^(?:0|[1-9][0-9]*|0x[0-9A-F]+)$/.test(expression.trim())
        );
        if (
          (isDynamicReferenceExpression(expression) || numericNamedConstant)
          && (
            currentDeclaration
            || declaration.test(text.slice(0, match.index))
          )
        ) {
          assignment = {
            ...assignment,
            value: expression,
            end: expressionEnd,
            expression: true,
          };
        }
      }
      if (
        assignment.value.endsWith(':')
        && isSensitiveCredentialField(assignment.value.slice(0, -1))
      ) {
        continue;
      }
      if (
        !assignment.quoted
        && /^(?:password|passwd|pwd|passphrase)[=:]/i.test(assignment.value)
      ) {
        continue;
      }
      if (
        normalizeCredentialField(match[1]) === 'token'
        && /^integrity\s*=/i.test(stripCredentialQuotes(assignment.value))
      ) {
        continue;
      }
      if (
        normalizeCredentialField(match[1]) === 'token'
        && /^,\s*(?:line|lineno|column|location|loc|expected)\s*:/i.test(
          text.slice(assignment.end),
        )
      ) {
        continue;
      }
      if (
        isJSDocCredentialDescription(
          text,
          match.index,
          match[2],
          assignment.value,
          assignment.quoted,
        )
        && !/^["'`]/.test(text.slice(pattern.lastIndex).trimStart())
      ) {
        continue;
      }
      if (
        isNullTerminatedDiagnosticLabel(
          text,
          match.index,
          match[2],
          assignment,
        )
      ) {
        continue;
      }
      if (
        descriptionString
        && stringContext
        && match[2] === ':'
        && !/^["'`]/.test(text.slice(pattern.lastIndex).trimStart())
      ) {
        const descriptionPhrase = text.slice(
          pattern.lastIndex,
          stringContext.end,
        ).trim();
        if ((descriptionPhrase.match(/[a-z]+/gi)?.length ?? 0) >= 6) {
          continue;
        }
      }
      if (
        stringContext
        && match[2] === ':'
        && /^["']%(?:[-+ #0']*)(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|j|z|t|L)?[A-Za-z%]["']$/.test(
          text.slice(pattern.lastIndex, stringContext.end)
            .replaceAll('\\', '')
            .trim(),
        )
      ) {
        continue;
      }
      if (
        isBlockCommentDescription(
          text,
          match.index,
          match[2],
          pattern.lastIndex,
        )
      ) {
        continue;
      }
      if (
        !assignment.quoted
        && isLineCommentDescription(
          text,
          match.index,
          match[2],
          pattern.lastIndex,
        )
      ) {
        continue;
      }
      if (
        match[2] === ':'
        && assignment.quoted
        && (
          stripCredentialQuotes(assignment.value)
            .match(/[a-z]+/gi)?.length ?? 0
        ) >= 4
        && /["']x-enumDescriptions["']\s*:\s*\{[^{}]*$/i.test(
          text.slice(Math.max(0, match.index - 4096), match.index),
        )
      ) {
        continue;
      }
      found = true;
      pattern.lastIndex = Math.max(pattern.lastIndex, assignment.end);
      if (
        assignment.expression
        && !isDirectLogicalFallback(assignment.value)
      ) {
        continue;
      }
      candidates.push(...extractCredentialValue(
        assignment.value,
        match[1],
        assignment.quoted,
        depth,
        assignment.template && /\$\{[^}]+\}/.test(assignment.value),
      ).candidates.map((candidate) => ({
        ...candidate,
        separator: match[2],
      })));
    }
    return { found, candidates };
  };
  const extractCredentialCandidates = (text) => {
    const assignments = extractCredentialAssignments(text);
    const urls = extractUrlCandidates(
      text,
      (candidate, candidateField, candidateQuoted) => extractCredentialValue(
        candidate,
        candidateField,
        candidateQuoted,
        1,
      ),
    );
    const shellDefaults = extractShellDefaultCandidates(
      text,
      '',
      false,
      (candidate, candidateField, candidateQuoted) => extractCredentialValue(
        candidate,
        candidateField,
        candidateQuoted,
        1,
      ),
    );
    return [
      ...assignments.candidates,
      ...urls.candidates,
      ...shellDefaults.candidates,
    ];
  };
  const scanText = (text, relative, encoding, native) => {
    let credentialText = text;
    if (native) {
      for (const literal of benignNativeCredentialLiterals) {
        credentialText = credentialText.replaceAll(literal, '');
      }
    }
    if (credentialPatterns.some((pattern) => pattern.test(credentialText))) {
      fail(`credential-like content in ${relative}`);
    }
    for (const candidate of extractCredentialCandidates(text)) {
      const value = stripCredentialQuotes(candidate.value).trim();
      if (
        !value.includes('\ufffd')
        && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
        && (
          encoding === 'latin1'
            ? value.length
            : encoding === 'utf16'
              ? Buffer.byteLength(value, 'utf16le')
              : Buffer.byteLength(value, 'utf8')
        ) > 0
        && !isBenignCredential(value)
        && !(
          native
          && !candidate.quoted
          && benignNativeCredentialAssignments
            .get(candidate.fieldName)
            ?.has(value)
        )
        && !(
          native
          && (
            (
              /^[\u00c0-\u00ff]$/.test(value)
            )
            || (
              candidate.separator === ':'
              && !candidate.quoted
              && (
                /^[a-z]+(?: [a-z]+)+$/i.test(value)
                || (
                  /^[a-z ,.'()-]+$/i.test(value)
                  && (value.match(/[a-z]+/gi)?.length ?? 0) >= 6
                )
              )
            )
          )
        )
      ) {
        const shape = candidate.quoted
          ? 'quoted'
          : /\s/.test(value)
            ? 'phrase'
            : /^[A-Za-z_$]/.test(value)
              ? 'identifier'
              : 'literal';
        fail(
          `credential-like content in ${relative} `
          + `(field ${candidate.fieldName}, ${shape}, `
          + `${Buffer.byteLength(value)} bytes, `
          + `${candidate.separator ?? 'unknown separator'})`,
        );
      }
    }
  };
  const utf16 = [
    new TextDecoder('utf-16le', { fatal: false }),
    new TextDecoder('utf-16be', { fatal: false }),
  ];
  for (const file of tree.files) {
    const bytes = readFileSync(file.full);
    const relative = normalized(file.relative);
    const representations = new Map([
      [bytes.toString('utf8'), 'utf8'],
      [bytes.toString('latin1'), 'latin1'],
    ]);
    const native = architectureOf(bytes) !== null;
    for (const offset of [0, 1]) {
      for (const decoder of utf16) {
        const text = decoder.decode(bytes.subarray(offset));
        if (!representations.has(text)) representations.set(text, 'utf16');
      }
    }
    for (const [text, encoding] of representations) {
      scanText(text, relative, encoding, native);
    }
  }
}

function expectedExecutables(definition) {
  return sorted([
    definition.nodeExecutable,
    definition.guardian,
    ...definition.copilotExecutables.map(
      (suffix) => `node_modules/@github/${definition.copilotPackage.slice('@github/'.length)}/${suffix}`,
    ),
  ]);
}

function validateInvariants(
  root,
  definition,
  revision,
  builtAt,
  productionInventory,
  productionLockSha256,
) {
  const tree = walk(root);
  validateForbidden(root, tree);
  const copilotSha256 = validateCopilot(root, definition);
  const sqlite = validateSqlite(root, definition);
  const productionPackages = validateProductionPackages(root, productionInventory);
  validateDist(root, revision, builtAt);
  const nodeSha256 = validateNode(root, definition);
  const guardianSha256 = validateGuardian(root, definition);
  validateNativeModules(root, tree, definition);
  validateLicenses(root, productionPackages);
  const actualExecutables = executablePaths(tree);
  const expected = expectedExecutables(definition);
  if (JSON.stringify(actualExecutables) !== JSON.stringify(expected)) {
    const extra = actualExecutables.find((item) => !expected.includes(item));
    if (extra) fail(`undeclared executable ${extra}`);
    const missing = expected.find((item) => !actualExecutables.includes(item));
    fail(`Missing declared executable ${missing}`);
  }
  scanSecrets(root, tree);
  return {
    tree,
    productionPackages,
    productionLockSha256,
    components: {
      nodeSha256,
      guardianSha256,
      sqlite,
      copilotSha256,
      distSha256: stableTreeDigest(root, 'dist'),
      licensesSha256: stableTreeDigest(root, 'licenses'),
    },
    executables: expected,
  };
}

function writeManifest(root, target, definition, revision, builtAt, invariants) {
  const packageNames = new Set(invariants.productionPackages.map((item) => item.name));
  if (!packageNames.has('@github/copilot-sdk')) {
    fail('Production inventory is missing @github/copilot-sdk');
  }
  if (!packageNames.has('better-sqlite3')) {
    fail('Production inventory is missing better-sqlite3');
  }
  if (!packageNames.has(definition.copilotPackage)) {
    fail(`Production inventory is missing ${definition.copilotPackage}`);
  }
  const manifest = {
    schemaVersion: 1,
    revision,
    builtAt,
    target,
    bundle: definition.bundle,
    node: {
      version: nodeVersion,
      platform: definition.platform,
      arch: definition.arch,
      archive: definition.archive,
      archiveSha256: definition.sha256,
      executable: definition.nodeExecutable,
      sha256: invariants.components.nodeSha256,
    },
    npm: {
      version: '12.2.3',
    },
    productionLockSha256: invariants.productionLockSha256,
    guardian: {
      executable: definition.guardian,
      version: guardianVersion,
      sha256: invariants.components.guardianSha256,
    },
    sqlite: {
      package: 'better-sqlite3',
      version: sqliteVersion,
      prebuild: invariants.components.sqlite.relative,
      sha256: invariants.components.sqlite.sha256,
    },
    copilot: {
      package: definition.copilotPackage,
      version: sdkVersion,
      sha256: invariants.components.copilotSha256,
    },
    productionPackages: invariants.productionPackages,
    executables: invariants.executables,
    components: {
      distSha256: invariants.components.distSha256,
      licensesSha256: invariants.components.licensesSha256,
    },
  };
  writeFileSync(path.join(root, 'runtime-manifest.json'), canonicalJson(manifest));
  return manifest;
}

function resourcesPathLines(tree, metadataFiles = []) {
  const excluded = new Set(metadataFiles);
  const lines = [
    ...tree.directories.map((directory) => `d ./${directory}`),
    ...tree.files
      .map((file) => normalized(file.relative))
      .filter((relative) => !excluded.has(relative))
      .map((relative) => `f ./${relative}`),
  ];
  return `${sorted(lines).join('\0')}\0`;
}

function writeResourceMetadata(root) {
  const tree = walk(root);
  const pathFile = path.join(root, 'resources.paths');
  const paths = resourcesPathLines(tree, ['resources.paths', 'resources.sha256']);
  writeFileSync(pathFile, paths);
  const hashTree = walk(root);
  const lines = sorted(
    hashTree.files
      .filter((file) => normalized(file.relative) !== 'resources.sha256')
      .map((file) => `${fileSha256(file.full)}  ./${normalized(file.relative)}`),
  );
  writeFileSync(path.join(root, 'resources.sha256'), `${lines.join('\n')}\n`);
}

function validateTopLevel(root, definition) {
  const actual = sorted(readdirSync(root));
  const expected = sorted([
    'dist',
    'licenses',
    'node_modules',
    'package.json',
    'resources.paths',
    'resources.sha256',
    'runtime-manifest.json',
    definition.nodeExecutable.split('/')[0],
    definition.guardian,
  ]);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`unexpected top-level entries: ${actual.join(', ')}`);
  }
}

function readJsonFile(root, relative) {
  try {
    return JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
  } catch (error) {
    fail(`Invalid ${relative}: ${error.message}`);
  }
}

function validateRuntimeManifest(root, target, definition, revision, builtAt, invariants) {
  const manifest = readJsonFile(root, 'runtime-manifest.json');
  const generatedShape = {
    schemaVersion: 1,
    revision,
    builtAt,
    target,
    bundle: definition.bundle,
    node: {
      version: nodeVersion,
      platform: definition.platform,
      arch: definition.arch,
      archive: definition.archive,
      archiveSha256: definition.sha256,
      executable: definition.nodeExecutable,
      sha256: invariants.components.nodeSha256,
    },
    npm: { version: '12.2.3' },
    productionLockSha256: invariants.productionLockSha256,
    guardian: {
      executable: definition.guardian,
      version: guardianVersion,
      sha256: invariants.components.guardianSha256,
    },
    sqlite: {
      package: 'better-sqlite3',
      version: sqliteVersion,
      prebuild: invariants.components.sqlite.relative,
      sha256: invariants.components.sqlite.sha256,
    },
    copilot: {
      package: definition.copilotPackage,
      version: sdkVersion,
      sha256: invariants.components.copilotSha256,
    },
    productionPackages: invariants.productionPackages,
    executables: invariants.executables,
    components: {
      distSha256: invariants.components.distSha256,
      licensesSha256: invariants.components.licensesSha256,
    },
  };
  if (JSON.stringify(manifest) !== JSON.stringify(generatedShape)) {
    fail('runtime-manifest.json does not exactly describe the staged resources');
  }
}

function validateResourceMetadata(root, tree) {
  const actualPaths = readFileSync(path.join(root, 'resources.paths'));
  const expectedPaths = Buffer.from(resourcesPathLines(
    tree,
    ['resources.paths', 'resources.sha256'],
  ));
  if (!actualPaths.equals(expectedPaths)) {
    fail('Recursive resource tree differs from resources.paths');
  }
  const hashTree = walk(root);
  const expectedHashes = `${sorted(
    hashTree.files
      .filter((file) => normalized(file.relative) !== 'resources.sha256')
      .map((file) => `${fileSha256(file.full)}  ./${normalized(file.relative)}`),
  ).join('\n')}\n`;
  if (readFileSync(path.join(root, 'resources.sha256'), 'utf8') !== expectedHashes) {
    fail('resource hash mismatch in resources.sha256');
  }
}

function create(options) {
  assertOnlyOptions(
    options,
    new Set(['root', 'target', 'revision', 'built-at', 'lock', 'targets']),
    ['root', 'target', 'revision', 'built-at', 'lock'],
  );
  const root = assertRoot(options.root);
  if (!revisionPattern.test(options.revision)) fail('revision must be a full Git SHA-1');
  if (!timestampPattern.test(options['built-at'])) fail('built-at must be an ISO UTC millisecond timestamp');
  const { target, definition } = getDefinition(options);
  if (
    existsSync(path.join(root, 'runtime-manifest.json'))
    || existsSync(path.join(root, 'resources.paths'))
    || existsSync(path.join(root, 'resources.sha256'))
  ) {
    fail('Resource metadata already exists; stage from a clean tree');
  }
  const rootPackage = parsePackageJson(path.join(root, 'package.json'), 'package.json');
  const productionInventory = productionInventoryFromLock(
    options.lock,
    rootPackage,
    definition,
  );
  const productionLockSha256 = fileSha256(options.lock);
  const invariants = validateInvariants(
    root,
    definition,
    options.revision,
    options['built-at'],
    productionInventory,
    productionLockSha256,
  );
  writeManifest(
    root,
    target,
    definition,
    options.revision,
    options['built-at'],
    invariants,
  );
  writeResourceMetadata(root);
  check({
    root: options.root,
    target: options.target,
    revision: options.revision,
    'built-at': options['built-at'],
    ...(options.targets ? { targets: options.targets } : {}),
  });
}

function check(options) {
  for (const required of ['root', 'target', 'revision']) {
    if (!options[required]) fail(`Missing option --${required}`);
  }
  const allowed = new Set(['root', 'target', 'revision', 'targets', 'built-at']);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) fail(`Unknown option --${key}`);
  }
  const root = assertRoot(options.root);
  if (!revisionPattern.test(options.revision)) fail('revision must be a full Git SHA-1');
  const { target, definition } = getDefinition(options);
  const rawManifest = readJsonFile(root, 'runtime-manifest.json');
  const builtAt = options['built-at'] ?? rawManifest.builtAt;
  if (!timestampPattern.test(builtAt)) fail('Runtime builtAt timestamp is invalid');
  const productionLockSha256 = rawManifest.productionLockSha256;
  if (!sha256Pattern.test(productionLockSha256 ?? '')) {
    fail('Runtime production lock SHA-256 is invalid');
  }
  const productionInventory = parseManifestInventory(rawManifest.productionPackages);
  const tree = walk(root);
  validateForbidden(root, tree);
  const invariants = validateInvariants(
    root,
    definition,
    options.revision,
    builtAt,
    productionInventory,
    productionLockSha256,
  );
  validateTopLevel(root, definition);
  validateResourceMetadata(root, tree);
  validateRuntimeManifest(
    root,
    target,
    definition,
    options.revision,
    builtAt,
    invariants,
  );
}

function validatePng(bytes, relative) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!bytes.subarray(0, 8).equals(signature)) fail(`Invalid PNG ${relative}`);
  let offset = 8;
  let width;
  let height;
  let bitDepth;
  let colorType;
  let interlace;
  let sawEnd = false;
  const compressed = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (offset + 12 + length > bytes.length) fail(`Truncated PNG chunk in ${relative}`);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const payload = bytes.subarray(offset + 8, offset + 8 + length);
    const crcStored = bytes.readUInt32BE(offset + 8 + length);
    const crcActual = crc32(Buffer.concat([
      Buffer.from(type, 'ascii'),
      payload,
    ]));
    if (crcActual !== crcStored) fail(`PNG CRC mismatch in ${relative}`);
    if (type === 'IHDR') {
      if (length !== 13) fail(`Invalid IHDR in ${relative}`);
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      bitDepth = payload[8];
      colorType = payload[9];
      interlace = payload[12];
    } else if (type === 'IDAT') {
      compressed.push(payload);
    } else if (type === 'IEND') {
      sawEnd = true;
      offset += 12 + length;
      break;
    }
    offset += 12 + length;
  }
  if (
    !width
    || !height
    || !bitDepth
    || interlace !== 0
    || !sawEnd
    || offset !== bytes.length
    || compressed.length === 0
  ) {
    fail(`Incomplete or unsupported PNG ${relative}`);
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) fail(`Unsupported PNG color type in ${relative}`);
  const bytesPerPixel = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const rowBytes = Math.ceil((channels * bitDepth * width) / 8);
  let decoded;
  try {
    decoded = inflateSync(Buffer.concat(compressed));
  } catch (error) {
    fail(`PNG pixel stream is invalid in ${relative}: ${error.message}`);
  }
  if (decoded.length !== height * (rowBytes + 1)) {
    fail(`PNG pixel stream has the wrong size in ${relative}`);
  }
  for (let row = 0; row < height; row += 1) {
    const filter = decoded[row * (rowBytes + 1)];
    if (filter > 4 || rowBytes < bytesPerPixel) {
      fail(`PNG filter is invalid in ${relative}`);
    }
  }
  return { width, height };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0
        ? (crc >>> 1) ^ 0xedb88320
        : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateIco(full, relative) {
  const bytes = readFileSync(full);
  if (
    bytes.length < 22
    || bytes.readUInt16LE(0) !== 0
    || bytes.readUInt16LE(2) !== 1
  ) {
    fail(`Invalid ICO ${relative}`);
  }
  const count = bytes.readUInt16LE(4);
  if (count < 3 || 6 + (count * 16) > bytes.length) {
    fail(`ICO ${relative} is incomplete`);
  }
  const dimensions = new Set();
  for (let index = 0; index < count; index += 1) {
    const offset = 6 + (index * 16);
    const width = bytes[offset] || 256;
    const height = bytes[offset + 1] || 256;
    const length = bytes.readUInt32LE(offset + 8);
    const imageOffset = bytes.readUInt32LE(offset + 12);
    if (
      width !== height
      || width < 16
      || imageOffset + length > bytes.length
    ) {
      fail(`Invalid ICO entry ${index} in ${relative}`);
    }
    const payload = bytes.subarray(imageOffset, imageOffset + length);
    if (payload.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      const decoded = validatePng(payload, `${relative}[${index}]`);
      if (decoded.width !== width || decoded.height !== height) {
        fail(`ICO entry dimensions differ from PNG in ${relative}`);
      }
    } else {
      if (length < 40 || payload.readUInt32LE(0) !== 40) {
        fail(`Invalid DIB ICO entry in ${relative}`);
      }
      const dibWidth = Math.abs(payload.readInt32LE(4));
      const dibHeight = Math.abs(payload.readInt32LE(8)) / 2;
      if (dibWidth !== width || dibHeight !== height) {
        fail(`Invalid DIB dimensions in ${relative}`);
      }
    }
    dimensions.add(width);
  }
  for (const expected of [16, 24, 32, 48, 64, 256]) {
    if (!dimensions.has(expected)) fail(`ICO ${relative} lacks ${expected}px`);
  }
}

function validateIcns(full, relative) {
  const bytes = readFileSync(full);
  if (bytes.toString('ascii', 0, 4) !== 'icns' || bytes.length < 16) {
    fail(`Invalid ICNS ${relative}`);
  }
  const declaredLength = bytes.readUInt32BE(4);
  if (declaredLength !== bytes.length) fail(`ICNS length is invalid in ${relative}`);
  const dimensions = new Set();
  for (let offset = 8; offset < bytes.length;) {
    if (offset + 8 > bytes.length) fail(`Truncated ICNS chunk in ${relative}`);
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > bytes.length) {
      fail(`Invalid ICNS chunk ${type} in ${relative}`);
    }
    const payload = bytes.subarray(offset + 8, offset + length);
    if (/^ic(?:07|08|09|10|11|12|13|14)$/.test(type)) {
      const decoded = validatePng(payload, `${relative}:${type}`);
      if (decoded.width !== decoded.height) fail(`Non-square ICNS chunk ${type}`);
      dimensions.add(decoded.width);
    } else if (!['il32', 'is32', 'l8mk', 's8mk'].includes(type)) {
      fail(`Unsupported ICNS chunk ${type} in ${relative}`);
    }
    offset += length;
  }
  for (const expected of [32, 64, 128, 256, 512, 1024]) {
    if (!dimensions.has(expected)) fail(`ICNS ${relative} lacks ${expected}px`);
  }
}

function validateIcons(options) {
  assertOnlyOptions(options, new Set(['app']), ['app']);
  const app = path.resolve(options.app);
  const config = readJsonFile(app, 'tauri.conf.json');
  const expectedIcons = [
    'icons/32x32.png',
    'icons/128x128.png',
    'icons/128x128@2x.png',
    'icons/icon.icns',
    'icons/icon.ico',
  ];
  if (JSON.stringify(config.bundle?.icon) !== JSON.stringify(expectedIcons)) {
    fail('Tauri icon configuration is incomplete');
  }
  const svg = path.join(app, 'icons', 'icon.svg');
  const svgText = readFileSync(svg, 'utf8');
  if (
    !/<svg[\s>]/i.test(svgText)
    || !/viewBox\s*=\s*["'][^"']+["']/i.test(svgText)
    || /<(?:script|foreignObject)\b/i.test(svgText)
    || svgText.includes('data:text')
  ) {
    fail('icons/icon.svg is invalid or not self-contained');
  }
  for (const relative of expectedIcons.slice(0, 3)) {
    const expected = relative.includes('@2x') ? 256 : Number(relative.match(/(\d+)x/)?.[1]);
    const decoded = validatePng(
      readFileSync(path.join(app, ...relative.split('/'))),
      relative,
    );
    if (decoded.width !== expected || decoded.height !== expected) {
      fail(`PNG ${relative} is ${decoded.width}x${decoded.height}, expected ${expected}x${expected}`);
    }
  }
  validateIco(path.join(app, 'icons', 'icon.ico'), 'icons/icon.ico');
  validateIcns(path.join(app, 'icons', 'icon.icns'), 'icons/icon.icns');
}

function selectTarget(options) {
  assertOnlyOptions(options, new Set(['target', 'targets']), ['target']);
  const { row, definition } = getDefinition(options);
  process.stdout.write(canonicalJson({ ...row, ...definition }));
}

function assertMsiMode(mode) {
  if (mode !== 'production' && mode !== 'e2e') {
    fail('mode must be production or e2e');
  }
}

function msiCode(options, purpose) {
  assertOnlyOptions(options, new Set(['revision', 'mode']), ['revision', 'mode']);
  if (!revisionPattern.test(options.revision)) {
    fail('revision must be a full Git SHA-1');
  }
  assertMsiMode(options.mode);
  const digest = createHash('sha1')
    .update(`Software Factory desktop MSI ${purpose}\0${options.mode}\0${options.revision}`)
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex').toUpperCase();
  process.stdout.write(
    `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}}\n`,
  );
}

function msiProductCode(options) {
  msiCode(options, 'product');
}

function msiPackageCode(options) {
  msiCode(options, 'package');
}

function msiUpgradeCode(options) {
  assertOnlyOptions(options, new Set(['mode']), ['mode']);
  assertMsiMode(options.mode);
  process.stdout.write(
    options.mode === 'production'
      ? 'd170233e-c048-5c19-9bc4-8fe8196b1eb9\n'
      : `${deterministicUuid(
        'Software Factory desktop MSI upgrade',
        options.mode,
      )}\n`,
  );
}

function xmlEscape(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function deterministicUuid(namespace, value) {
  const bytes = Buffer.from(createHash('sha1')
    .update(`${namespace}\0${value}`)
    .digest()
    .subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex').toUpperCase();
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}}`;
}

function wixShortName(relative) {
  const base = path.posix.basename(relative);
  const dot = base.lastIndexOf('.');
  const extension = dot > 0 ? base.slice(dot + 1) : '';
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const safeShort = /^[A-Za-z0-9_$'!@()+-]+$/.test(stem)
    && stem.length <= 8
    && /^[A-Za-z0-9]+$/.test(extension)
    && extension.length <= 3;
  if (safeShort) return null;
  const compact = BigInt(`0x${createHash('sha1').update(relative).digest('hex').slice(0, 10)}`)
    .toString(36)
    .padStart(8, '0')
    .slice(-8);
  const safeExtension = extension.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toLowerCase();
  return safeExtension ? `${compact}.${safeExtension}` : compact;
}

function writeWixResources(options) {
  assertOnlyOptions(options, new Set(['root', 'output']), ['root', 'output']);
  const root = assertRoot(options.root);
  const tree = walk(root);
  const rootId = 'FactoryDesktopRuntime';
  const directoryIds = new Map();
  for (const directory of tree.directories) {
    directoryIds.set(
      directory,
      `Dir${createHash('sha1').update(directory).digest('hex').slice(0, 30).toUpperCase()}`,
    );
  }
  const directoryChildren = new Map([['', []]]);
  for (const directory of tree.directories) {
    const parent = path.posix.dirname(directory);
    const parentKey = parent === '.' ? '' : parent;
    if (!directoryChildren.has(parentKey)) directoryChildren.set(parentKey, []);
    directoryChildren.get(parentKey).push(directory);
    if (!directoryChildren.has(directory)) directoryChildren.set(directory, []);
  }
  for (const children of directoryChildren.values()) children.sort();

  const renderDirectory = (directory, indent) => {
    const name = path.posix.basename(directory);
    const id = directoryIds.get(directory);
    const shortName = wixShortName(directory);
    const shortAttribute = shortName ? ` ShortName="${xmlEscape(shortName)}"` : '';
    const lines = [
      `${indent}<Directory Id="${id}" Name="${xmlEscape(name)}"${shortAttribute}>`,
    ];
    for (const child of directoryChildren.get(directory) ?? []) {
      lines.push(...renderDirectory(child, `${indent}  `));
    }
    lines.push(`${indent}</Directory>`);
    return lines;
  };

  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">',
    '  <Fragment>',
    '    <DirectoryRef Id="INSTALLDIR">',
    `      <Directory Id="${rootId}" Name="runtime">`,
  ];
  for (const directory of directoryChildren.get('') ?? []) {
    lines.push(...renderDirectory(directory, '        '));
  }
  lines.push(
    '      </Directory>',
    '    </DirectoryRef>',
    '    <ComponentGroup Id="FactoryDesktopResources">',
  );
  for (const [relative, directory] of [['', rootId], ...directoryIds]) {
    const hash = createHash('sha1')
      .update(`directory\0${relative}`)
      .digest('hex')
      .toUpperCase();
    lines.push(
      `      <Component Id="ComponentDirectory${hash}" Guid="${deterministicUuid('FactoryDesktopDirectories', relative || 'runtime')}" Directory="${directory}" Win64="yes">`,
      `        <RemoveFolder Id="RemoveDirectory${hash}" Directory="${directory}" On="uninstall" />`,
      `        <RegistryValue Root="HKCU" Key="Software\\arolariu\\Software Factory\\Directories" Name="${hash}" Type="integer" Value="1" KeyPath="yes" />`,
      '      </Component>',
    );
  }
  for (const file of tree.files) {
    const relative = normalized(file.relative);
    const parent = path.posix.dirname(relative);
    const directory = parent === '.' ? rootId : directoryIds.get(parent);
    if (!directory) fail(`Cannot assign a WiX directory for ${relative}`);
    const hash = createHash('sha1').update(relative).digest('hex').toUpperCase();
    const componentId = `Component${hash}`;
    const fileId = `File${hash}`;
    const shortName = wixShortName(relative);
    const shortAttribute = shortName ? ` ShortName="${xmlEscape(shortName)}"` : '';
    const sourcePath = normalized(path.resolve(root, ...relative.split('/')));
    lines.push(
      `      <Component Id="${componentId}" Guid="${deterministicUuid('FactoryDesktopResources', relative)}" Directory="${directory}" Win64="yes">`,
      `        <File Id="${fileId}" Source="${xmlEscape(sourcePath)}" Name="${xmlEscape(path.posix.basename(relative))}"${shortAttribute} />`,
      `        <RegistryValue Root="HKCU" Key="Software\\arolariu\\Software Factory\\Components" Name="${hash}" Type="integer" Value="1" KeyPath="yes" />`,
      '      </Component>',
    );
  }
  lines.push(
    '    </ComponentGroup>',
    '  </Fragment>',
    '</Wix>',
    '',
  );
  writeFileSync(path.resolve(options.output), lines.join('\n'));
}

function normalizeMtimes(options) {
  assertOnlyOptions(options, new Set(['root', 'epoch']), ['root', 'epoch']);
  if (!/^\d+$/.test(options.epoch)) fail('epoch must be an unsigned integer');
  if (!existsSync(options.root)) fail(`Resource path does not exist: ${options.root}`);
  const root = realpathSync(options.root);
  const timestamp = new Date(Number(options.epoch) * 1000);
  if (!Number.isFinite(timestamp.valueOf())) fail('epoch is outside the supported date range');
  if (statSync(root).isFile()) {
    utimesSync(root, timestamp, timestamp);
    return;
  }
  if (!statSync(root).isDirectory()) fail(`Resource path is not a file or directory: ${root}`);
  const tree = walk(root);
  for (const file of tree.files) utimesSync(file.full, timestamp, timestamp);
  for (const directory of [...tree.directories].reverse()) {
    utimesSync(path.join(root, ...directory.split('/')), timestamp, timestamp);
  }
  utimesSync(root, timestamp, timestamp);
}

function stageFingerprint(root) {
  const tree = walk(root);
  const digest = createHash('sha256');
  const rootMetadata = lstatSync(root);
  digest.update(
    `root\0${rootMetadata.mode & 0o777}\0${Math.trunc(rootMetadata.mtimeMs)}\0`,
  );
  for (const relative of tree.directories) {
    const metadata = lstatSync(path.join(root, ...relative.split('/')));
    digest.update(
      `d\0${relative}\0${metadata.mode & 0o777}\0${Math.trunc(metadata.mtimeMs)}\0`,
    );
  }
  for (const file of tree.files) {
    const metadata = lstatSync(file.full);
    digest.update(
      `f\0${file.relative}\0${metadata.mode & 0o777}\0${metadata.size}\0${Math.trunc(metadata.mtimeMs)}\0${fileSha256(file.full)}\0`,
    );
  }
  return digest.digest('hex');
}

function freezeStage(options) {
  assertOnlyOptions(options, new Set(['root']), ['root']);
  const root = assertRoot(options.root);
  const tree = walk(root);
  for (const file of tree.files) {
    const executable = (lstatSync(file.full).mode & 0o111) !== 0;
    chmodSync(file.full, executable ? 0o555 : 0o444);
  }
  for (const directory of [...tree.directories].reverse()) {
    chmodSync(path.join(root, ...directory.split('/')), 0o555);
  }
  chmodSync(root, 0o555);
}

function printStageFingerprint(options) {
  assertOnlyOptions(options, new Set(['root']), ['root']);
  process.stdout.write(`${stageFingerprint(assertRoot(options.root))}\n`);
}

function verifyStage(options) {
  assertOnlyOptions(options, new Set(['root', 'fingerprint']), ['root', 'fingerprint']);
  if (!sha256Pattern.test(options.fingerprint)) {
    fail('Stage fingerprint must be a SHA-256 digest');
  }
  const actual = stageFingerprint(assertRoot(options.root));
  if (actual !== options.fingerprint) {
    fail('staged resources changed after the previous Tauri phase');
  }
}

function normalizeMsiCompound(options) {
  assertOnlyOptions(options, new Set(['input', 'epoch']), ['input', 'epoch']);
  if (!/^\d+$/.test(options.epoch)) fail('epoch must be an unsigned integer');
  const file = readFileSync(options.input);
  const signature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
  if (!file.subarray(0, 8).equals(signature)) fail('MSI is not a compound-file database');
  const sectorSize = 1 << file.readUInt16LE(30);
  if (sectorSize !== 512 && sectorSize !== 4096) fail('MSI compound sector size is invalid');
  const numberOfFatSectors = file.readUInt32LE(44);
  const firstDirectorySector = file.readUInt32LE(48);
  const sectorOffset = (sector) => (sector + 1) * sectorSize;
  const fatSectors = [];
  for (let index = 0; index < 109; index += 1) {
    const sector = file.readUInt32LE(76 + (index * 4));
    if (sector !== 0xffffffff) fatSectors.push(sector);
  }
  if (fatSectors.length < numberOfFatSectors) {
    fail('MSI compound DIFAT chain is unsupported');
  }
  const fat = [];
  for (const sector of fatSectors.slice(0, numberOfFatSectors)) {
    const offset = sectorOffset(sector);
    if (offset + sectorSize > file.length) fail('MSI FAT sector is outside the file');
    for (let position = 0; position < sectorSize; position += 4) {
      fat.push(file.readUInt32LE(offset + position));
    }
  }
  const followChain = (start) => {
    const result = [];
    const visited = new Set();
    let sector = start;
    while (sector !== 0xfffffffe && sector !== 0xffffffff) {
      if (visited.has(sector) || sector >= fat.length) {
        fail('MSI compound-sector chain is invalid');
      }
      visited.add(sector);
      result.push(sector);
      sector = fat[sector];
    }
    return result;
  };
  const fileTime = BigInt(options.epoch) * 10_000_000n + 116444736000000000n;
  for (const sector of followChain(firstDirectorySector)) {
    const base = sectorOffset(sector);
    if (base + sectorSize > file.length) fail('MSI directory sector is outside the file');
    for (let offset = base; offset + 128 <= base + sectorSize; offset += 128) {
      const nameLength = file.readUInt16LE(offset + 64);
      const type = file[offset + 66];
      if (nameLength < 2 || nameLength > 64 || ![1, 2, 5].includes(type)) continue;
      file.writeBigUInt64LE(fileTime, offset + 100);
      file.writeBigUInt64LE(fileTime, offset + 108);
    }
  }
  writeFileSync(options.input, file);
}

const squashfsMagic = Buffer.from('hsqs', 'ascii');

function parseSquashfsSuperblock(file, offset) {
  if (offset < 0 || offset + 96 > file.length) return null;
  if (!file.subarray(offset, offset + 4).equals(squashfsMagic)) return null;
  const inodes = file.readUInt32LE(offset + 4);
  const mkfsTime = file.readUInt32LE(offset + 8);
  const blockSize = file.readUInt32LE(offset + 12);
  const fragments = file.readUInt32LE(offset + 16);
  const compression = file.readUInt16LE(offset + 20);
  const blockLog = file.readUInt16LE(offset + 22);
  const idCount = file.readUInt16LE(offset + 26);
  const major = file.readUInt16LE(offset + 28);
  const minor = file.readUInt16LE(offset + 30);
  const bytesUsed = file.readBigUInt64LE(offset + 40);
  const remaining = BigInt(file.length - offset);
  if (
    inodes === 0
    || blockSize < 4096
    || blockSize > 1024 * 1024
    || (blockSize & (blockSize - 1)) !== 0
    || 2 ** blockLog !== blockSize
    || compression < 1
    || compression > 6
    || idCount === 0
    || (fragments > 0xfffffffe && fragments !== 0xffffffff)
    || major !== 4
    || minor !== 0
    || bytesUsed < 96n
    || bytesUsed > remaining
  ) {
    return null;
  }
  const tableOffsets = [48, 56, 64, 72, 80, 88].map((relative) => (
    file.readBigUInt64LE(offset + relative)
  ));
  if (tableOffsets.some((tableOffset) => (
    tableOffset !== 0xffffffffffffffffn
    && (tableOffset < 96n || tableOffset > bytesUsed)
  ))) {
    return null;
  }
  return { offset, mkfsTime, bytesUsed, tableOffsets };
}

function findSquashfsSuperblock(file) {
  let searchAt = 0;
  for (;;) {
    const offset = file.indexOf(squashfsMagic, searchAt);
    if (offset < 0) return null;
    const superblock = parseSquashfsSuperblock(file, offset);
    if (superblock) return superblock;
    searchAt = offset + 1;
  }
}

function parseDmgTrailer(file) {
  if (
    file.length < 512
    || file.toString('ascii', file.length - 512, file.length - 508) !== 'koly'
  ) {
    fail('DMG is missing its UDIF trailer');
  }
  const trailer = file.length - 512;
  const version = file.readUInt32BE(trailer + 4);
  const headerSize = file.readUInt32BE(trailer + 8);
  const segmentNumber = file.readUInt32BE(trailer + 56);
  const segmentCount = file.readUInt32BE(trailer + 60);
  const xmlOffset = file.readBigUInt64BE(trailer + 216);
  const xmlLength = file.readBigUInt64BE(trailer + 224);
  if (version !== 4 || headerSize !== 512) {
    fail('DMG UDIF trailer metadata is invalid');
  }
  if (![0, 1].includes(segmentNumber) || segmentCount !== 1) {
    fail('DMG must contain exactly one first UDIF segment');
  }
  if (
    xmlLength !== 0n
    && (
      xmlOffset + xmlLength > BigInt(trailer)
      || xmlLength > BigInt(Number.MAX_SAFE_INTEGER)
    )
  ) {
    fail('DMG UDIF XML metadata is outside the image');
  }
  return { trailer, xmlOffset, xmlLength };
}

function normalizeBundle(options) {
  assertOnlyOptions(
    options,
    new Set(['input', 'format', 'epoch']),
    ['input', 'format', 'epoch'],
  );
  if (!/^\d+$/.test(options.epoch)) fail('epoch must be an unsigned integer');
  if (!['appimage', 'dmg', 'msi'].includes(options.format)) {
    fail(`Unsupported bundle format ${options.format}`);
  }
  if (options.format === 'msi') {
    normalizeMsiCompound({ input: options.input, epoch: options.epoch });
  } else {
    const file = readFileSync(options.input);
    if (options.format === 'appimage') {
      const superblock = findSquashfsSuperblock(file);
      if (!superblock) fail('AppImage is missing a valid SquashFS superblock');
      const epoch = Number(options.epoch);
      if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
        fail('AppImage epoch is outside the SquashFS timestamp range');
      }
      file.writeUInt32LE(epoch, superblock.offset + 8);
      if (parseSquashfsSuperblock(file, superblock.offset)?.mkfsTime !== epoch) {
        fail('AppImage SquashFS metadata normalization did not verify');
      }
    } else {
      const { trailer } = parseDmgTrailer(file);
      file.fill(0, trailer + 64, trailer + 80);
      file.fill(0, trailer + 232, trailer + 352);
      file.fill(0, trailer + 500, trailer + 512);
      if (file.subarray(trailer + 64, trailer + 80).some(Boolean)
        || file.subarray(trailer + 232, trailer + 352).some(Boolean)
        || file.subarray(trailer + 500, trailer + 512).some(Boolean)) {
        fail('DMG metadata normalization did not verify');
      }
      parseDmgTrailer(file);
    }
    writeFileSync(options.input, file);
  }
  const timestamp = new Date(Number(options.epoch) * 1000);
  if (!Number.isFinite(timestamp.valueOf())) fail('epoch is outside the supported date range');
  utimesSync(options.input, timestamp, timestamp);
}

function deterministicBuildEnvironment(options) {
  assertOnlyOptions(
    options,
    new Set([
      'epoch',
      'revision',
      'built-at',
      'scratch',
      'build',
      'target',
      'cwd',
      'npm-user-config',
      'npm-cache',
      'rustc',
      'cargo',
    ]),
    ['epoch', 'revision', 'built-at', 'scratch', 'build', 'target', 'cwd'],
  );
  if (!/^\d+$/.test(options.epoch)) fail('epoch must be an unsigned integer');
  if (!revisionPattern.test(options.revision)) fail('revision must be a full Git SHA-1');
  if (!timestampPattern.test(options['built-at'])) {
    fail('built-at must be an ISO UTC millisecond timestamp');
  }
  const { definition } = getDefinition({ target: options.target });
  const scratch = path.resolve(options.scratch);
  const build = path.resolve(options.build);
  const cwd = path.resolve(options.cwd);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    fail(`Build working directory does not exist: ${cwd}`);
  }
  const isolated = {
    home: path.join(scratch, 'home'),
    cargoHome: path.join(scratch, 'cargo-home'),
    rustupHome: path.join(scratch, 'rustup-home'),
    appData: path.join(scratch, 'home', 'AppData', 'Roaming'),
    localAppData: path.join(scratch, 'home', 'AppData', 'Local'),
    xdgConfigHome: path.join(scratch, 'xdg', 'config-home'),
    xdgConfigDirs: path.join(scratch, 'xdg', 'config-dirs'),
    xdgCacheHome: path.join(scratch, 'xdg', 'cache'),
    xdgDataHome: path.join(scratch, 'xdg', 'data-home'),
    xdgDataDirs: path.join(scratch, 'xdg', 'data-dirs'),
    xdgStateHome: path.join(scratch, 'xdg', 'state'),
    xdgRuntimeDir: path.join(scratch, 'xdg', 'runtime'),
    tmp: path.join(scratch, 'tmp'),
  };
  for (const directory of Object.values(isolated)) {
    mkdirSync(directory, { recursive: true });
  }
  const allowed = new Set([
    'ALL_PROXY',
    'COMSPEC',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'PATH',
    'PATHEXT',
    'PROGRAMDATA',
    'SHELL',
    'SYSTEMDRIVE',
    'SYSTEMROOT',
    'WINDIR',
  ]);
  const environment = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && allowed.has(name.toUpperCase())) {
      environment[name] = value;
    }
  }
  const deterministicFlags = [
    `--remap-path-prefix=${scratch}=/factory-build`,
    `--remap-path-prefix=${build}=/factory-source`,
  ];
  if (options.target === 'x86_64-pc-windows-msvc') {
    deterministicFlags.push('-C', 'link-arg=/Brepro');
  }
  Object.assign(environment, {
    BUILD_REVISION: options.revision,
    BUILD_RUN_URL: '',
    BUILD_TIMESTAMP: options['built-at'],
    CARGO_HOME: isolated.cargoHome,
    CARGO_INCREMENTAL: '0',
    CARGO_NET_OFFLINE: 'true',
    CARGO_TERM_COLOR: 'never',
    HOME: isolated.home,
    LANG: 'C',
    LC_ALL: 'C',
    PYTHONHASHSEED: '0',
    RUSTFLAGS: deterministicFlags.join(' '),
    RUSTUP_HOME: isolated.rustupHome,
    RUSTUP_TOOLCHAIN: '1.95.0',
    SOURCE_DATE_EPOCH: options.epoch,
    TMP: isolated.tmp,
    TMPDIR: isolated.tmp,
    TZ: 'UTC',
    USERPROFILE: isolated.home,
    APPDATA: isolated.appData,
    LOCALAPPDATA: isolated.localAppData,
    XDG_CACHE_HOME: isolated.xdgCacheHome,
    XDG_CONFIG_DIRS: isolated.xdgConfigDirs,
    XDG_CONFIG_HOME: isolated.xdgConfigHome,
    XDG_DATA_DIRS: isolated.xdgDataDirs,
    XDG_DATA_HOME: isolated.xdgDataHome,
    XDG_RUNTIME_DIR: isolated.xdgRuntimeDir,
    XDG_STATE_HOME: isolated.xdgStateHome,
    ZERO_AR_DATE: '1',
  });
  if (process.platform === 'win32') {
    const parsedHome = path.parse(isolated.home);
    environment.HOMEDRIVE = parsedHome.root.slice(0, 2);
    environment.HOMEPATH = isolated.home.slice(parsedHome.root.length - 1);
  }
  const pinnedTools = new Map();
  for (const tool of ['rustc', 'cargo']) {
    if (!options[tool]) continue;
    const full = path.resolve(options[tool]);
    if (!existsSync(full) || !statSync(full).isFile()) {
      fail(`Pinned ${tool} is not a file: ${full}`);
    }
    pinnedTools.set(tool, full);
  }
  if (pinnedTools.has('rustc')) environment.RUSTC = pinnedTools.get('rustc');
  if (pinnedTools.has('cargo')) environment.CARGO = pinnedTools.get('cargo');
  if (pinnedTools.size > 0) {
    const toolDirectories = sorted(new Set(
      [...pinnedTools.values()].map((full) => path.dirname(full)),
    ));
    environment.PATH = [...toolDirectories, environment.PATH ?? '']
      .filter(Boolean)
      .join(path.delimiter);
  }
  if (definition.platform === 'linux') {
    environment.ARFLAGS = 'crD';
  }
  if (definition.platform === 'darwin') {
    environment.MACOSX_DEPLOYMENT_TARGET = '11';
  }
  if (options['npm-user-config']) {
    environment.NPM_CONFIG_USERCONFIG = path.resolve(options['npm-user-config']);
    environment.npm_config_userconfig = environment.NPM_CONFIG_USERCONFIG;
  }
  if (options['npm-cache']) {
    environment.NPM_CONFIG_CACHE = path.resolve(options['npm-cache']);
    environment.npm_config_cache = environment.NPM_CONFIG_CACHE;
  }
  return { environment, cwd };
}

function runClean(options, command) {
  if (command.length === 0) fail('run-clean requires a command after --');
  const { environment, cwd } = deterministicBuildEnvironment(options);
  const child = spawnSync(command[0], command.slice(1), {
    cwd,
    env: environment,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (child.error) fail(`Clean build command failed: ${child.error.message}`);
  if (child.status === null) fail(`Clean build command terminated by ${child.signal}`);
  process.exitCode = child.status;
}

function outputPath(options) {
  const output = path.resolve(options.output);
  const parent = path.dirname(output);
  if (!existsSync(parent) || !statSync(parent).isDirectory()) {
    fail('The output parent must be an existing directory');
  }
  return output;
}

function reservationToken(options) {
  if (!/^[0-9a-f]{64}$/.test(options.token ?? '')) {
    fail('Output reservation token is invalid');
  }
  return options.token;
}

function assertOutputReservation(options) {
  const output = outputPath(options);
  const token = reservationToken(options);
  if (!existsSync(output) || !lstatSync(output).isDirectory()) {
    fail('output reservation is missing');
  }
  const marker = path.join(output, outputReservationFile);
  const entries = sorted(readdirSync(output));
  if (
    entries.length !== 1
    || entries[0] !== outputReservationFile
    || !existsSync(marker)
    || !lstatSync(marker).isFile()
    || readFileSync(marker, 'utf8') !== `${token}\n`
  ) {
    fail('output reservation changed during packaging');
  }
  return { output, marker, token };
}

function reserveOutput(options) {
  assertOnlyOptions(options, new Set(['output']), ['output']);
  const output = outputPath(options);
  try {
    mkdirSync(output);
  } catch (error) {
    if (error.code === 'EEXIST') fail('output path already exists');
    fail(`Cannot reserve output path: ${error.message}`);
  }
  const token = randomBytes(32).toString('hex');
  const marker = path.join(output, outputReservationFile);
  try {
    writeFileSync(marker, `${token}\n`, { flag: 'wx' });
  } catch (error) {
    try {
      rmdirSync(output);
    } catch {
      // Do not remove a reservation if another actor changed it.
    }
    fail(`Cannot mark output reservation: ${error.message}`);
  }
  process.stdout.write(`${token}\n`);
}

function cleanupOutput(options) {
  assertOnlyOptions(options, new Set(['output', 'token']), ['output', 'token']);
  const output = outputPath(options);
  const token = reservationToken(options);
  if (!existsSync(output) || !lstatSync(output).isDirectory()) return;
  const marker = path.join(output, outputReservationFile);
  const entries = sorted(readdirSync(output));
  if (
    entries.length !== 1
    || entries[0] !== outputReservationFile
    || !existsSync(marker)
    || !lstatSync(marker).isFile()
    || readFileSync(marker, 'utf8') !== `${token}\n`
  ) {
    return;
  }
  try {
    unlinkSync(marker);
    rmdirSync(output);
  } catch {
    // Never delete a path that has ceased to be the empty owner reservation.
  }
}

function publishOutput(options) {
  assertOnlyOptions(
    options,
    new Set(['source', 'output', 'token']),
    ['source', 'output', 'token'],
  );
  const { output, marker } = assertOutputReservation(options);
  const source = assertRoot(options.source);
  const files = sorted(readdirSync(source));
  if (files.length === 0) fail('Completed output is empty');
  for (const name of files) {
    const full = path.join(source, name);
    if (!lstatSync(full).isFile() || name === outputReservationFile) {
      fail(`Completed output contains unsupported entry ${name}`);
    }
  }
  for (const name of files) {
    try {
      copyFileSync(
        path.join(source, name),
        path.join(output, name),
        fsConstants.COPYFILE_EXCL,
      );
    } catch (error) {
      fail(`Cannot publish completed output ${name}: ${error.message}`);
    }
  }
  const expectedEntries = sorted([...files, outputReservationFile]);
  const actualEntries = sorted(readdirSync(output));
  if (
    JSON.stringify(actualEntries) !== JSON.stringify(expectedEntries)
    || !existsSync(marker)
    || readFileSync(marker, 'utf8') !== `${options.token}\n`
    || files.some((name) => (
      fileSha256(path.join(source, name)) !== fileSha256(path.join(output, name))
    ))
  ) {
    fail('output reservation changed while publishing');
  }
  unlinkSync(marker);
}

function prepareWixTemplate(options) {
  assertOnlyOptions(
    options,
    new Set(['input', 'product-code', 'package-code']),
    ['input', 'product-code', 'package-code'],
  );
  for (const [name, value] of [
    ['product', options['product-code']],
    ['package', options['package-code']],
  ]) {
    if (!/^\{[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$/.test(
      value,
    )) {
      fail(`MSI ${name} code is not a deterministic UUID`);
    }
  }
  let source = readFileSync(options.input, 'utf8');
  for (const [token, value] of [
    ['__FACTORY_PRODUCT_CODE__', options['product-code']],
    ['__FACTORY_PACKAGE_CODE__', options['package-code']],
  ]) {
    if (source.split(token).length !== 2) {
      fail(`WiX ${token} placeholder count is invalid`);
    }
    source = source.replace(token, value);
  }
  for (const [start, end] of [
    ['FACTORY_PACKAGER_RESOURCES_START', 'FACTORY_PACKAGER_RESOURCES_END'],
    ['FACTORY_PACKAGER_RESOURCE_REFS_START', 'FACTORY_PACKAGER_RESOURCE_REFS_END'],
  ]) {
    const startMarker = `<!-- ${start} -->`;
    const endMarker = `<!-- ${end} -->`;
    const startIndex = source.indexOf(startMarker);
    const endIndex = source.indexOf(endMarker, startIndex + startMarker.length);
    if (startIndex < 0 || endIndex < 0) fail(`Missing ${start} block`);
    let endAt = endIndex + endMarker.length;
    if (source[endAt] === '\n') endAt += 1;
    source = `${source.slice(0, startIndex)}${source.slice(endAt)}`;
  }
  writeFileSync(options.input, source);
}

function registryPackagesFromLock(lockFile) {
  const packages = new Map();
  const source = readFileSync(lockFile, 'utf8').replaceAll('\r\n', '\n');
  for (const block of source.split('\n[[package]]\n').slice(1)) {
    const registry = /^source = "(registry\+[^"]+)"$/m.test(block);
    if (!registry) continue;
    const name = /^name = "([^"]+)"$/m.exec(block)?.[1];
    const version = /^version = "([^"]+)"$/m.exec(block)?.[1];
    const checksum = /^checksum = "([^"]+)"$/m.exec(block)?.[1];
    if (
      !name
      || !version
      || !/^[A-Za-z0-9_.+-]+$/.test(name)
      || !/^[A-Za-z0-9_.+-]+$/.test(version)
      || !sha256Pattern.test(checksum ?? '')
    ) {
      fail('Cargo lock contains invalid registry package metadata');
    }
    packages.set(`${name}\0${version}`, { name, version, checksum });
  }
  return sorted([...packages.keys()]).map((key) => packages.get(key));
}

function cachedCargoArchive(cacheRoot, name, version) {
  const archives = path.join(cacheRoot, 'registry', 'cache');
  if (!existsSync(archives) || !statSync(archives).isDirectory()) return null;
  const archive = `${name}-${version}.crate`;
  for (const registry of sorted(readdirSync(archives))) {
    const candidate = path.join(archives, registry, archive);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function verifyCargoChecksum(root, checksum) {
  const checksumFile = path.join(root, '.cargo-checksum.json');
  if (!existsSync(checksumFile)) fail(`Cargo vendor source is missing ${checksumFile}`);
  let value;
  try {
    value = JSON.parse(readFileSync(checksumFile, 'utf8'));
  } catch (error) {
    fail(`Cargo vendor checksum is invalid in ${root}: ${error.message}`);
  }
  if (value?.package !== checksum) {
    fail(`Cargo vendor package checksum mismatch for ${path.basename(root)}`);
  }
}

function createCargoChecksum(root, checksum) {
  const files = {};
  for (const file of walk(root).files) {
    if (normalized(file.relative) === '.cargo-checksum.json') continue;
    files[normalized(file.relative)] = fileSha256(file.full);
  }
  writeFileSync(
    path.join(root, '.cargo-checksum.json'),
    `${JSON.stringify({
      files: Object.fromEntries(sorted(Object.keys(files)).map((name) => (
        [name, files[name]]
      ))),
      package: checksum,
    })}\n`,
  );
}

async function materializeCargoSource(output, item, cacheRoot) {
  const archiveName = `${item.name}-${item.version}.crate`;
  const archive = path.join(output, `.${archiveName}`);
  const destination = path.join(output, `${item.name}-${item.version}`);
  const url = `https://static.crates.io/crates/${encodeURIComponent(item.name)}/${encodeURIComponent(archiveName)}`;
  let bytes = null;
  const cached = cacheRoot ? cachedCargoArchive(cacheRoot, item.name, item.version) : null;
  if (cached) {
    bytes = readFileSync(cached);
  } else {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
        if (response.ok) {
          bytes = Buffer.from(await response.arrayBuffer());
          break;
        }
        lastError = new Error(`HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }
      if (attempt < 2) {
        await new Promise((resolve) => {
          setTimeout(resolve, 250 * (attempt + 1));
        });
      }
    }
    if (!bytes) {
      fail(
        `Cannot download locked Cargo package ${item.name} ${item.version}`
        + (lastError ? `: ${lastError.message}` : ''),
      );
    }
  }
  if (createHash('sha256').update(bytes).digest('hex') !== item.checksum) {
    fail(`Cargo package archive checksum mismatch for ${item.name} ${item.version}`);
  }
  writeFileSync(archive, bytes);
  const tar = process.platform === 'win32'
    ? path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
  const extracted = spawnSync(tar, ['-xf', archive, '-C', output], {
    encoding: 'utf8',
    windowsHide: true,
  });
  unlinkSync(archive);
  if (extracted.error || extracted.status !== 0) {
    rmSync(destination, { force: true, recursive: true });
    fail(`Cannot extract locked Cargo package ${item.name} ${item.version}`);
  }
  if (!existsSync(destination) || !statSync(destination).isDirectory()) {
    rmSync(destination, { force: true, recursive: true });
    fail(`Cargo package ${item.name} ${item.version} archive layout is invalid`);
  }
  createCargoChecksum(destination, item.checksum);
}

async function vendorCargo(options) {
  assertOnlyOptions(options, new Set(['lock', 'cache', 'output']), ['lock', 'output']);
  const output = path.resolve(options.output);
  const cache = options.cache ? path.resolve(options.cache) : null;
  if (existsSync(output) && readdirSync(output).length > 0) {
    fail(`Cargo vendor output is not empty: ${output}`);
  }
  mkdirSync(output, { recursive: true });
  const packages = registryPackagesFromLock(path.resolve(options.lock));
  if (packages.length === 0) fail('Cargo lock has no registry packages');
  let index = 0;
  const worker = async () => {
    for (;;) {
      const packageIndex = index;
      index += 1;
      if (packageIndex >= packages.length) return;
      const item = packages[packageIndex];
      const destination = path.join(output, `${item.name}-${item.version}`);
      await materializeCargoSource(output, item, cache);
      verifyCargoChecksum(destination, item.checksum);
    }
  };
  await Promise.all(Array.from({ length: 8 }, () => worker()));
}

async function main() {
  const [command, ...arguments_] = process.argv.slice(2);
  const separator = arguments_.indexOf('--');
  const optionArguments = separator < 0 ? arguments_ : arguments_.slice(0, separator);
  const commandArguments = separator < 0 ? [] : arguments_.slice(separator + 1);
  const options = parseOptions(optionArguments);
  if (command !== 'run-clean' && commandArguments.length > 0) {
    fail(`${command} does not accept a command`);
  }
  if (command === 'create') {
    create(options);
  } else if (command === 'check') {
    check(options);
  } else if (command === 'validate-icons') {
    validateIcons(options);
  } else if (command === 'collect-licenses') {
    collectLicenses(options);
  } else if (command === 'msi-product-code') {
    msiProductCode(options);
  } else if (command === 'msi-package-code') {
    msiPackageCode(options);
  } else if (command === 'msi-upgrade-code') {
    msiUpgradeCode(options);
  } else if (command === 'wix-resources') {
    writeWixResources(options);
  } else if (command === 'normalize-mtimes') {
    normalizeMtimes(options);
  } else if (command === 'freeze-stage') {
    freezeStage(options);
  } else if (command === 'stage-fingerprint') {
    printStageFingerprint(options);
  } else if (command === 'verify-stage') {
    verifyStage(options);
  } else if (command === 'normalize-msi-compound') {
    normalizeMsiCompound(options);
  } else if (command === 'normalize-bundle') {
    normalizeBundle(options);
  } else if (command === 'run-clean') {
    runClean(options, commandArguments);
  } else if (command === 'reserve-output') {
    reserveOutput(options);
  } else if (command === 'cleanup-output') {
    cleanupOutput(options);
  } else if (command === 'publish-output') {
    publishOutput(options);
  } else if (command === 'prepare-wix-template') {
    prepareWixTemplate(options);
  } else if (command === 'vendor-cargo') {
    await vendorCargo(options);
  } else if (command === 'validate-targets') {
    if (Object.keys(options).length) fail('validate-targets takes no options');
    readTargets();
  } else if (command === 'target') {
    selectTarget(options);
  } else {
    fail(
      'Usage: desktop-resource-manifest.mjs <check|cleanup-output|collect-licenses|create|freeze-stage|msi-package-code|msi-product-code|msi-upgrade-code|normalize-bundle|normalize-msi-compound|normalize-mtimes|prepare-wix-template|publish-output|reserve-output|run-clean|stage-fingerprint|target|validate-icons|validate-targets|vendor-cargo|verify-stage|wix-resources> --...',
    );
  }
}

try {
  await main();
} catch (error) {
  console.error(`Invalid desktop resources: ${error.message}`);
  process.exitCode = 1;
}
