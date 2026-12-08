import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { isAbsolute, normalize, resolve } from 'node:path';

const appValue = process.env['FACTORY_DESKTOP_APP'];
if (!appValue) {
  throw new Error('FACTORY_DESKTOP_APP must name an installed desktop executable');
}
const appPath = normalize(isAbsolute(appValue)
  ? appValue
  : resolve(process.cwd(), appValue));
type ProcessIdentity = {
  pid: number;
  startIdentity: string;
  executable: string;
};

function windowsProcessIdentity(pid: number): ProcessIdentity | undefined {
  const script = `
    $row = Get-CimInstance Win32_Process -Filter "ProcessId = $env:FACTORY_DESKTOP_PID" |
      Select-Object -First 1 ProcessId, CreationDate, ExecutablePath
    if ($row -and $row.CreationDate -and $row.ExecutablePath) {
      ConvertTo-Json -Compress ([pscustomobject]@{
        pid = [int]$row.ProcessId
        startIdentity = ([DateTime]$row.CreationDate).ToUniversalTime().Ticks.ToString()
        executable = [string]$row.ExecutablePath
      })
    }
  `;
  const output = execFileSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FACTORY_DESKTOP_PID: String(pid),
    },
  }).trim();
  return output ? JSON.parse(output) as ProcessIdentity : undefined;
}

function unixProcessIdentity(pid: number): ProcessIdentity | undefined {
  try {
    const startIdentity = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
    }).trim();
    const executable = process.platform === 'linux'
      ? execFileSync('readlink', ['-f', `/proc/${pid}/exe`], { encoding: 'utf8' }).trim()
      : execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], {
        encoding: 'utf8',
      }).trim();
    if (!startIdentity || !executable) return undefined;
    return { pid, startIdentity, executable };
  } catch {
    return undefined;
  }
}

function processIdentity(pid: number): ProcessIdentity | undefined {
  return process.platform === 'win32'
    ? windowsProcessIdentity(pid)
    : unixProcessIdentity(pid);
}

function processTree(): ProcessIdentity[] {
  if (process.platform === 'win32') {
    const script = `
      $expected = [IO.Path]::GetFullPath($env:FACTORY_DESKTOP_APP)
      $rows = @(Get-CimInstance Win32_Process |
        Select-Object ProcessId, ParentProcessId, CreationDate, ExecutablePath)
      $owned = New-Object 'System.Collections.Generic.HashSet[int]'
      foreach ($row in $rows) {
        if ($row.ExecutablePath -and
            [IO.Path]::GetFullPath($row.ExecutablePath) -eq $expected) {
          [void]$owned.Add([int]$row.ProcessId)
        }
      }
      do {
        $before = $owned.Count
        foreach ($row in $rows) {
          if ($owned.Contains([int]$row.ParentProcessId)) {
            [void]$owned.Add([int]$row.ProcessId)
          }
        }
      } while ($owned.Count -ne $before)
      $rows | Where-Object {
        $owned.Contains([int]$_.ProcessId) -and $_.CreationDate -and $_.ExecutablePath
      } | ForEach-Object {
        [pscustomobject]@{
          pid = [int]$_.ProcessId
          startIdentity = ([DateTime]$_.CreationDate).ToUniversalTime().Ticks.ToString()
          executable = [string]$_.ExecutablePath
        }
      } | ConvertTo-Json -Compress
    `;
    const output = execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ], {
      encoding: 'utf8',
      env: { ...process.env, FACTORY_DESKTOP_APP: appPath },
    }).trim();
    const parsed = JSON.parse(output || '[]') as ProcessIdentity | ProcessIdentity[];
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  const output = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8',
  });
  const rows = output
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match
        ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3]! }]
        : [];
    });
  const roots = rows.filter((row) => row.command.includes(appPath)).map((row) => row.pid);
  const owned = new Set(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (owned.has(row.parent) && !owned.has(row.pid)) {
        owned.add(row.pid);
        changed = true;
      }
    }
  }
  return [...owned]
    .map(processIdentity)
    .filter((identity): identity is ProcessIdentity => identity !== undefined);
}

const journeyResults: Array<{ name: string; status: string }> = [];

describe('installed Software Factory desktop package', () => {
  afterEach(function () {
    const test = this.currentTest;
    if (!test) return;
    journeyResults.push({
      name: test.title,
      status: test.state ?? 'unknown',
    });
  });

  after(() => {
    const taskRoot = process.env['FACTORY_DESKTOP_E2E_TASK_ROOT'];
    if (!taskRoot) throw new Error('FACTORY_DESKTOP_E2E_TASK_ROOT is unavailable');
    writeFileSync(
      resolve(taskRoot, 'journey-results.json'),
      `${JSON.stringify(journeyResults, null, 2)}\n`,
      { mode: 0o600 },
    );
  });

  before(async () => {
    await browser.tauri.switchWindow('main');
    const ready = await browser.$('#app[data-factory-app-ready="true"]');
    await ready.waitForDisplayed({ timeout: 30_000 });
  });

  it('renders_the_packaged_Fastify_origin', async () => {
    const address = await browser.getUrl();
    assert.match(address, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*\//);
    assert.equal(await browser.$('h1').getText(), 'Overview');

    const settings = await browser.$('#rail nav a[href="/settings"]');
    await settings.click();
    await browser.waitUntil(async () => /\/settings$/.test(await browser.getUrl()));
    assert.equal(await browser.$('h1').getText(), 'Settings');
  });

  it('reaches_health_through_the_native_proxy', async () => {
    const result = await browser.execute(async () => {
      const response = await fetch('/healthz');
      return { status: response.status, body: await response.json() };
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { status: 'ok' });
  });

  it('keeps_the_channel_out_of_page_state', async () => {
    const matches = await browser.execute(() => {
      const secret = /[0-9a-f]{64}/i;
      const seen = new Set<unknown>();
      const queue: Array<{ value: unknown; depth: number }> = [
        { value: globalThis, depth: 0 },
      ];
      let count = 0;
      while (queue.length > 0 && seen.size < 200) {
        const next = queue.shift();
        if (!next || (typeof next.value !== 'object' && typeof next.value !== 'function')
          || next.value === null || seen.has(next.value)) {
          continue;
        }
        seen.add(next.value);
        for (const name of Object.getOwnPropertyNames(next.value)) {
          const descriptor = Object.getOwnPropertyDescriptor(next.value, name);
          if (!descriptor || !('value' in descriptor)) continue;
          if (typeof descriptor.value === 'string' && secret.test(descriptor.value)) count += 1;
          if (next.depth < 2 && descriptor.value !== null
            && typeof descriptor.value === 'object'
            && (Array.isArray(descriptor.value)
              || Object.getPrototypeOf(descriptor.value) === Object.prototype)) {
            queue.push({ value: descriptor.value, depth: next.depth + 1 });
          }
        }
      }
      for (const storage of [localStorage, sessionStorage]) {
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (key && secret.test(key)) count += 1;
          if (key && secret.test(storage.getItem(key) ?? '')) count += 1;
        }
      }
      if (secret.test(document.cookie)) count += 1;
      return count;
    });
    assert.equal(matches, 0);
  });

  it('reports_expected_api_errors', async () => {
    const result = await browser.execute(async () => {
      const response = await fetch('/api/__desktop_e2e_missing__');
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
      };
    });
    assert.equal(result.status, 404);
    assert.match(result.contentType ?? '', /json/i);

    const overview = await browser.$('#rail nav a[href="/overview"]');
    await overview.click();
    await browser.waitUntil(async () => /\/overview$/.test(await browser.getUrl()));
    await browser.execute(() => {
      const state = globalThis as unknown as {
        fetch: typeof fetch;
        __factoryOriginalFetch: typeof fetch;
      };
      state.__factoryOriginalFetch = state.fetch;
      state.fetch = async (input, init) => (
        String(input) === '/api/me'
          ? new Response(JSON.stringify({ title: 'Unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/problem+json' },
          })
          : state.__factoryOriginalFetch(input, init)
      );
    });
    const settings = await browser.$('#rail nav a[href="/settings"]');
    await settings.click();
    const alert = await browser.$('[role="alert"]');
    await alert.waitForDisplayed();
    assert.match(await alert.getText(), /could not be completed/i);
    await browser.execute(() => {
      const state = globalThis as unknown as {
        fetch: typeof fetch;
        __factoryOriginalFetch?: typeof fetch;
      };
      if (state.__factoryOriginalFetch) state.fetch = state.__factoryOriginalFetch;
      delete state.__factoryOriginalFetch;
    });
  });

  it('stays_on_the_factory_origin_for_unapproved_navigation', async () => {
    const origin = await browser.getUrl();
    await browser.url('https://example.invalid/factory-desktop-e2e');
    assert.equal(await browser.getUrl(), origin);
  });

  it('rejects_native_capability_access', async () => {
    const rejections = await browser.execute(async () => {
      const internals = (globalThis as unknown as {
        __TAURI_INTERNALS__: {
          invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
        };
      }).__TAURI_INTERNALS__;
      const attempts = [
        [
          'plugin:opener|open_url',
          { url: 'https://example.invalid/factory-desktop-e2e' },
          /denied|not allowed|permission/i,
        ],
        ['plugin:dialog|open', { title: 'blocked' }, /denied|not allowed|permission/i],
        [
          'plugin:process|restart',
          {},
          /denied|not allowed|permission/i,
        ],
        [
          'plugin:fs|read_file',
          { path: 'factory-desktop-e2e' },
          /denied|not allowed|permission/i,
        ],
      ] as const;
      const rejected = [];
      for (const [command, args, expected] of attempts) {
        try {
          await internals.invoke(command, args);
          rejected.push({ command, matched: false, message: '' });
        } catch (error) {
          const message = String(error);
          rejected.push({ command, matched: expected.test(message), message });
        }
      }
      return rejected;
    });
    assert.ok(
      rejections.every((rejection) => rejection.matched),
      JSON.stringify(rejections),
    );
  });

  it('supervises_guardian_and_node_children', () => {
    const ownedProcesses = processTree();
    const executables = ownedProcesses.map((process) => process.executable.toLowerCase());
    assert.ok(
      executables.some((executable) => /factory-desktop-guardian(?:\.exe)?$/.test(executable)),
      'expected the native guardian child',
    );
    assert.ok(
      executables.some((executable) => /(?:^|[\\/])node(?:\.exe)?$/.test(executable)),
      'expected the packaged Node child',
    );
    const taskRoot = process.env['FACTORY_DESKTOP_E2E_TASK_ROOT'];
    if (!taskRoot) throw new Error('FACTORY_DESKTOP_E2E_TASK_ROOT is unavailable');
    writeFileSync(
      resolve(taskRoot, 'process-identities.json'),
      `${JSON.stringify(ownedProcesses, null, 2)}\n`,
      { mode: 0o600 },
    );
  });
});
