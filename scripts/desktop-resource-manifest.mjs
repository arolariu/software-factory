#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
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
const maximumResourceBytes = 256 * 1024 * 1024;
const sha256Pattern = /^[0-9a-f]{64}$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const targetDefinitions = new Map([
  [
    'x86_64-unknown-linux-gnu',
    {
      platform: 'linux',
      arch: 'x64',
      guardian: 'factory-desktop-guardian',
      archive: 'node-v24.22.3-linux-x64.tar.xz',
      sha256: '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb',
      nodeExecutable: 'bin/node',
      sqlitePrebuild: 'linux-x64.node',
      copilotPackage: '@github/copilot-sdk-linux-x64',
      koffiPackage: '@koromix/koffi-linux-x64',
      bundle: 'appimage',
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

const forbiddenFile = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.package-lock\.json|npm-debug\.log(?:\..*)?|Thumbs\.db|\.DS_Store)$/i;
const forbiddenSuffix = /\.(?:map|sqlite(?:-(?:wal|shm))?|db(?:-(?:wal|shm))?|key|pem|pfx|p12|p8|der|cer|crt|jks|keystore|snk|sig|asc|orig|rej)$/i;
const developmentFile = /(?:^|\/)(?:\.cache|\.github|\.git|coverage|__tests__|tests?|fixtures?|benchmarks?)(?:\/|$)|(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/i;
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
  }
  for (const file of tree.files) {
    const relative = normalized(file.relative);
    if (
      forbiddenFile.test(relative)
      || forbiddenSuffix.test(relative)
      || developmentFile.test(relative)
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
      || relative.includes('/signing/')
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
      if (entry.startsWith('.')) {
        if (entry === '.bin' || entry === '.cache') {
          fail(`development dependency metadata ${normalized(path.join(prefix, entry))}`);
        }
        continue;
      }
      if (entry.startsWith('@')) {
        const scope = path.join(modules, entry);
        if (!statSync(scope).isDirectory()) continue;
        for (const name of sorted(readdirSync(scope))) {
          visitPackage(path.join(scope, name), `${prefix}/${entry}/${name}`);
        }
        continue;
      }
      visitPackage(path.join(modules, entry), `${prefix}/${entry}`);
    }
  };
  const visitPackage = (directory, prefix) => {
    if (!existsSync(directory) || !statSync(directory).isDirectory()) return;
    const packageFile = path.join(directory, 'package.json');
    if (!existsSync(packageFile)) return;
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

function dependencyDirectory(root, fromDirectory, dependency) {
  let directory = fromDirectory;
  while (directory.startsWith(root)) {
    const candidate = path.join(directory, 'node_modules', packageNamePath(dependency));
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const top = path.join(root, 'node_modules', packageNamePath(dependency));
  return existsSync(path.join(top, 'package.json')) ? top : null;
}

function validateProductionPackages(root) {
  const packageJson = parsePackageJson(
    path.join(root, 'package.json'),
    'package.json',
  );
  const dependencies = packageJson.dependencies ?? {};
  if (
    typeof dependencies !== 'object'
    || dependencies === null
    || Array.isArray(dependencies)
  ) {
    fail('Root production dependencies are invalid');
  }
  const packages = enumeratePackages(root);
  const topLevelPaths = new Set(
    packages.filter((item) => item.path.split('/node_modules/').length === 1)
      .map((item) => item.path),
  );

  for (const [name] of Object.entries(dependencies)) {
    const expectedPath = `node_modules/${name}`;
    if (!topLevelPaths.has(expectedPath)) {
      fail(`Missing production dependency ${name}`);
    }
  }
  for (const item of [{ directory: root, metadata: packageJson, path: '.' }, ...packages]) {
    for (const [name] of Object.entries(item.metadata.dependencies ?? {})) {
      if (!dependencyDirectory(root, item.directory, name)) {
        fail(`Missing production dependency ${name} required by ${item.name ?? 'root'}`);
      }
    }
    for (const [name] of Object.entries(item.metadata.optionalDependencies ?? {})) {
      const installed = dependencyDirectory(root, item.directory, name);
      if (!installed) continue;
    }
    for (const [name] of Object.entries(item.metadata.peerDependencies ?? {})) {
      if (item.metadata.peerDependenciesMeta?.[name]?.optional) continue;
      if (!dependencyDirectory(root, item.directory, name)) {
        fail(`Missing production peer dependency ${name} required by ${item.name ?? 'root'}`);
      }
    }
  }
  const byDirectory = new Map(
    packages.map((item) => [path.resolve(item.directory), item]),
  );
  const reachable = new Set();
  const pending = [];
  const enqueueDependency = (fromDirectory, name, optional = false) => {
    const directory = dependencyDirectory(root, fromDirectory, name);
    if (!directory) {
      if (!optional) fail(`Missing production dependency ${name}`);
      return;
    }
    const item = byDirectory.get(path.resolve(directory));
    if (!item) fail(`Production dependency ${name} is outside the inventory`);
    pending.push(item);
  };
  for (const name of Object.keys(dependencies)) {
    enqueueDependency(root, name);
  }
  while (pending.length > 0) {
    const item = pending.pop();
    if (reachable.has(item.path)) continue;
    reachable.add(item.path);
    for (const name of Object.keys(item.metadata.dependencies ?? {})) {
      enqueueDependency(item.directory, name);
    }
    for (const name of Object.keys(item.metadata.optionalDependencies ?? {})) {
      enqueueDependency(item.directory, name, true);
    }
    for (const name of Object.keys(item.metadata.peerDependencies ?? {})) {
      enqueueDependency(
        item.directory,
        name,
        item.metadata.peerDependenciesMeta?.[name]?.optional === true,
      );
    }
  }
  const unreachable = packages.find((item) => !reachable.has(item.path));
  if (unreachable) fail(`development dependency ${unreachable.name}`);
  return packages.map(({ path: packagePath, name, version }) => ({
    path: packagePath,
    name,
    version,
  }));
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
      return { format: 'pe', architecture, executable: true };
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
    const executable = native.format === 'pe'
      ? /\.(?:exe|com)$/i.test(relative)
      : native.executable;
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
  return fileSha256(guardian);
}

function validateSqlite(root, definition) {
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
    const inspected = inspectExecutable(file.full, normalized(file.relative));
    if (!inspected || inspected.format === 'script') {
      fail(`Invalid native module ${normalized(file.relative)}`);
    }
    if (inspected.architecture !== definition.arch) {
      fail(`Architecture mismatch in ${normalized(file.relative)}: ${inspected.architecture}`);
    }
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
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bnpm_[A-Za-z0-9]{20,}\b/,
    /\bglpat-[A-Za-z0-9_-]{20,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
    /\bAIza[0-9A-Za-z_-]{30,}\b/,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  ];
  for (const file of tree.files) {
    const bytes = readFileSync(file.full);
    if (bytes.includes(0)) continue;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      continue;
    }
    if (credentialPatterns.some((pattern) => pattern.test(text))) {
      fail(`credential-like content in ${normalized(file.relative)}`);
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

function validateInvariants(root, definition, revision, builtAt) {
  const tree = walk(root);
  validateForbidden(root, tree);
  const copilotSha256 = validateCopilot(root, definition);
  const productionPackages = validateProductionPackages(root);
  validateDist(root, revision, builtAt);
  const nodeSha256 = validateNode(root, definition);
  const guardianSha256 = validateGuardian(root, definition);
  const sqlite = validateSqlite(root, definition);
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
    guardian: {
      executable: definition.guardian,
      sha256: invariants.components.guardianSha256,
    },
    sqlite: {
      package: 'better-sqlite3',
      version: '13.2.0',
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
    guardian: {
      executable: definition.guardian,
      sha256: invariants.components.guardianSha256,
    },
    sqlite: {
      package: 'better-sqlite3',
      version: '13.2.0',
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
    new Set(['root', 'target', 'revision', 'built-at', 'targets']),
    ['root', 'target', 'revision', 'built-at'],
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
  const invariants = validateInvariants(
    root,
    definition,
    options.revision,
    options['built-at'],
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
  check(options);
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
  const tree = walk(root);
  validateForbidden(root, tree);
  const invariants = validateInvariants(root, definition, options.revision, builtAt);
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
  process.stdout.write(canonicalJson({ ...row, ...definition, copilotExecutables: undefined }));
}

function msiCode(options, purpose) {
  assertOnlyOptions(options, new Set(['revision']), ['revision']);
  if (!revisionPattern.test(options.revision)) {
    fail('revision must be a full Git SHA-1');
  }
  const digest = createHash('sha1')
    .update(`Software Factory desktop MSI ${purpose}\0${options.revision}`)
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
      `        <File Id="${fileId}" Source="${xmlEscape(sourcePath)}" Name="${xmlEscape(path.posix.basename(relative))}"${shortAttribute} KeyPath="yes" />`,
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

function main() {
  const [command, ...arguments_] = process.argv.slice(2);
  const options = parseOptions(arguments_);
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
  } else if (command === 'wix-resources') {
    writeWixResources(options);
  } else if (command === 'normalize-mtimes') {
    normalizeMtimes(options);
  } else if (command === 'normalize-msi-compound') {
    normalizeMsiCompound(options);
  } else if (command === 'prepare-wix-template') {
    prepareWixTemplate(options);
  } else if (command === 'validate-targets') {
    if (Object.keys(options).length) fail('validate-targets takes no options');
    readTargets();
  } else if (command === 'target') {
    selectTarget(options);
  } else {
    fail(
      'Usage: desktop-resource-manifest.mjs <create|check|collect-licenses|msi-package-code|msi-product-code|normalize-msi-compound|normalize-mtimes|prepare-wix-template|validate-icons|validate-targets|target|wix-resources> --...',
    );
  }
}

try {
  main();
} catch (error) {
  console.error(`Invalid desktop resources: ${error.message}`);
  process.exitCode = 1;
}
