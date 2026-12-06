import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isAbsolute, normalize, resolve } from 'node:path';

const appValue = process.env['FACTORY_DESKTOP_APP'];
if (!appValue) {
  throw new Error('FACTORY_DESKTOP_APP must name an installed desktop executable');
}
const appPath = normalize(isAbsolute(appValue)
  ? appValue
  : resolve(process.cwd(), appValue));
let ownedProcesses: number[] = [];

function processTree(): number[] {
  if (process.platform === 'win32') {
    const script = `
      $expected = [IO.Path]::GetFullPath($env:FACTORY_DESKTOP_APP)
      $rows = @(Get-CimInstance Win32_Process |
        Select-Object ProcessId, ParentProcessId, ExecutablePath)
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
      ConvertTo-Json -Compress @($owned)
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
    const parsed = JSON.parse(output || '[]') as number | number[];
    return (Array.isArray(parsed) ? parsed : [parsed]).map(Number);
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
  return [...owned];
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForProcessesToExit(pids: number[]) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !processAlive(pid))) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.deepEqual(
    pids.filter(processAlive),
    [],
    'the installed native app and its child process tree must exit',
  );
}

describe('installed Software Factory desktop package', () => {
  before(async () => {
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

  it('rejects_native_capability_access', async () => {
    const rejected = await browser.execute(async () => {
      const internals = (globalThis as unknown as {
        __TAURI_INTERNALS__: {
          invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
        };
      }).__TAURI_INTERNALS__;
      try {
        await internals.invoke('plugin:opener|open_url', {
          url: 'https://example.invalid/factory-desktop-e2e',
        });
        return false;
      } catch (error) {
        return /denied|not allowed|permission/i.test(String(error));
      }
    });
    assert.equal(rejected, true);
  });

  it('exits_without_child_processes', async () => {
    ownedProcesses = processTree();
    assert.ok(ownedProcesses.length > 1, 'expected the native guardian and Node child');
    try {
      await browser.closeWindow();
    } catch (error) {
      if (!/All window handles were removed/i.test(String(error))) throw error;
    }
    await waitForProcessesToExit(ownedProcesses);
  });
});
