import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { basename, dirname, normalize, resolve } from 'node:path';

const repo = fileURLToPath(new URL('..', import.meta.url));
const taskParent = resolve(repo, '.desktop-e2e-tasks');
mkdirSync(taskParent, { mode: 0o700, recursive: true });
const taskRoot = mkdtempSync(resolve(taskParent, 'run-'));
const startedAt = new Date();
const result = spawnSync(
  process.execPath,
  [
    resolve(repo, 'node_modules/@wdio/cli/bin/wdio.js'),
    'run',
    resolve(repo, 'tests/desktop/wdio.conf.ts'),
    ...process.argv.slice(2),
  ],
  {
    cwd: repo,
    env: {
      ...process.env,
      FACTORY_DESKTOP_E2E_TASK_ROOT: taskRoot,
    },
    stdio: 'inherit',
  },
);

function windowsProcessIdentity(pid) {
  const output = execFileSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `
      $row = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" |
        Select-Object -First 1 ProcessId, CreationDate, ExecutablePath
      if ($row -and $row.CreationDate -and $row.ExecutablePath) {
        ConvertTo-Json -Compress ([pscustomobject]@{
          pid = [int]$row.ProcessId
          startIdentity = ([DateTime]$row.CreationDate).ToUniversalTime().Ticks.ToString()
          executable = [string]$row.ExecutablePath
        })
      }
    `,
  ], { encoding: 'utf8' }).trim();
  return output ? JSON.parse(output) : undefined;
}

function unixProcessIdentity(pid) {
  try {
    const startIdentity = execFileSync(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      { encoding: 'utf8' },
    ).trim();
    const executable = process.platform === 'linux'
      ? execFileSync(
        'readlink',
        ['-f', `/proc/${pid}/exe`],
        { encoding: 'utf8' },
      ).trim()
      : execFileSync(
        'ps',
        ['-o', 'comm=', '-p', String(pid)],
        { encoding: 'utf8' },
      ).trim();
    if (!startIdentity || !executable) return undefined;
    return { pid, startIdentity, executable };
  } catch {
    return undefined;
  }
}

function processIdentity(pid) {
  return process.platform === 'win32'
    ? windowsProcessIdentity(pid)
    : unixProcessIdentity(pid);
}

function processStillMatches(identity) {
  const current = processIdentity(identity.pid);
  return current !== undefined
    && current.startIdentity === identity.startIdentity
    && normalize(current.executable) === normalize(identity.executable);
}

async function verifyProcessesExited() {
  const identities = JSON.parse(readFileSync(
    resolve(taskRoot, 'process-identities.json'),
    'utf8',
  ));
  if (!Array.isArray(identities) || identities.length < 3) {
    throw new Error('Installed-app E2E did not record its process tree');
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (identities.every((identity) => !processStillMatches(identity))) {
      return identities;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  const remaining = identities.filter(processStillMatches).map((identity) => identity.pid);
  throw new Error(`Installed-app E2E left process identities alive: ${remaining.join(', ')}`);
}

try {
  const exitedProcesses = result.status === 0
    ? await verifyProcessesExited()
    : [];

  const evidencePath = process.env['FACTORY_DESKTOP_E2E_EVIDENCE'];
  if (evidencePath) {
    const packagePath = process.env['FACTORY_DESKTOP_E2E_PACKAGE'];
    if (!packagePath) {
      throw new Error(
        'FACTORY_DESKTOP_E2E_PACKAGE must accompany FACTORY_DESKTOP_E2E_EVIDENCE',
      );
    }
    const directory = dirname(packagePath);
    const buildEvidence = JSON.parse(readFileSync(
      resolve(directory, 'build-evidence.json'),
      'utf8',
    ));
    const packageBytes = statSync(packagePath).size;
    const packageSha256 = createHash('sha256')
      .update(readFileSync(packagePath))
      .digest('hex');
    if (
      buildEvidence.mode !== 'e2e'
      || buildEvidence.package?.name !== packagePath.split(/[\\/]/).at(-1)
      || buildEvidence.package?.sha256 !== packageSha256
      || buildEvidence.package?.bytes !== packageBytes
    ) {
      throw new Error('Installed-app E2E package evidence is inconsistent');
    }
    const journeys = [
      'renders_the_packaged_Fastify_origin',
      'reaches_health_through_the_native_proxy',
      'keeps_the_channel_out_of_page_state',
      'reports_expected_api_errors',
      'stays_on_the_factory_origin_for_unapproved_navigation',
      'rejects_native_capability_access',
      'supervises_guardian_and_node_children',
    ];
    const journeyResults = JSON.parse(readFileSync(
      resolve(taskRoot, 'journey-results.json'),
      'utf8',
    ));
    if (
      result.status !== 0
      || !Array.isArray(journeyResults)
      || journeyResults.length !== journeys.length
      || journeys.some((name, index) => (
        journeyResults[index]?.name !== name
        || journeyResults[index]?.status !== 'passed'
      ))
    ) {
      throw new Error('Installed-app E2E did not pass every required journey');
    }
    const finishedAt = new Date();
    const evidence = {
      schemaVersion: 1,
      kind: 'desktop-e2e',
      revision: buildEvidence.revision,
      target: buildEvidence.target,
      mode: 'e2e',
      package: {
        name: buildEvidence.package.name,
        bytes: packageBytes,
        sha256: packageSha256,
      },
      status: 'pass',
      journeys: journeyResults.map(({ name }) => ({ name, status: 'pass' })),
      processExit: {
        status: 'pass',
        processes: exitedProcesses.map((identity) => ({
          ...identity,
          executable: basename(identity.executable),
        })),
      },
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
    };
    mkdirSync(dirname(evidencePath), { recursive: true });
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  }

  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(taskRoot, {
    force: true,
    maxRetries: 20,
    recursive: true,
    retryDelay: 250,
  });
}
