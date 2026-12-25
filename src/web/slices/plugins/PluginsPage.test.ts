import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { McpServerDetail } from '../../../shared/slices/mcp-servers/schemas.js';
import type {
  PluginDetail, PluginRow, PluginSaved, PluginVersionFiles, PluginZipPreview,
} from '../../../shared/slices/plugins/schemas.js';
import AppShell from '../../routes/Portal.test-helper.svelte';
import { load } from '../../routes/plugins/+page.js';
import { shellContext } from '../../shell/context.js';
import { bytesToBase64 } from '../../shell/ui/base64.js';
import {
  acceptPluginServerListing, addPluginVersion, archivePlugin, confirmPluginServerSecret,
  createPlugin, deletePlugin, deletePluginServerSecret, estimateFileBytes, formatByteCount,
  getPluginDetail, getPluginVersion, importPluginZip, listPlugins, listPluginServerTools, pluginFieldMessage,
  pluginProblemMessage, restorePlugin, setPluginServerSecret, starterFileStub, starterPluginFiles,
} from './api.js';
import PluginsPage from './PluginsPage.svelte';

let cleanup: (() => Promise<void>) | undefined;
let unexpected: string[] = [];

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  const seen = unexpected;
  unexpected = [];
  expect(seen).toEqual([]);
});

function mountPlugins(context?: ReturnType<typeof shellContext>) {
  const root = document.createElement('div');
  document.body.append(root);
  const previous = location.href;
  history.replaceState(null, '', '/settings/plugins');
  try {
    const app = context ? mount(PluginsPage, { target: root, props: load({ depends: vi.fn() }), context }) : mount(AppShell, { target: root });
    cleanup = async () => { await unmount(app); root.remove(); };
  } finally {
    history.replaceState(null, '', previous);
  }
  return root;
}

const json = (value: unknown, status = 200) => Response.json(value, { status });
const problem = (status: number, code: string, extra: object = {}) => Response.json(
  { type: 'about:blank', title: code, status, code, requestId: 'req-1', ...extra },
  { status, headers: { 'Content-Type': 'application/problem+json' } },
);

function serve(routes: Record<string, (body: unknown, init?: RequestInit) => Response | Promise<Response>>, writes?: string[]) {
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') writes?.push(`${method} ${path}`);
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/auth/csrf' && !routes['GET /api/auth/csrf']) return json({ csrfToken: 'tok' });
    if (method === 'GET' && path === '/api/me') return json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (method === 'GET' && ['/api/copilot/accounts', '/api/connections', '/api/updates'].includes(path)) {
      return new Response(null, { status: 401 });
    }
    const handler = routes[`${method} ${path}`];
    if (!handler || (method !== 'GET' && new Headers(init?.headers).get('X-CSRF-Token') !== 'tok')) {
      unexpected.push(`${method} ${path}`);
      return new Response(null, { status: 500 });
    }
    return handler(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, init);
  });
  vi.stubGlobal('fetch', wire);
  return wire;
}

const at = '2026-12-13T12:00:00.000Z';
const hash1 = 'a'.repeat(64);
const hash2 = 'b'.repeat(64);

function makeServer(state: 'unset' | 'set' | 'unconfirmed' = 'unset', pending = false): McpServerDetail {
  return {
    server: {
      id: 'srv-1',
      name: 'acme-kit-tracker',
      origin: 'owner',
      archived: false,
      latestVersion: 1,
      transport: 'http',
      target: 'https://tracker.acme.example',
      tools: { count: 1, source: 'declared' },
      secrets: { total: 1, ready: state === 'set' ? 1 : 0 },
      reviewPending: pending,
      incomplete: state !== 'set',
      listingNeeded: false,
      updatedAt: at,
    },
    versions: [{
      version: 1,
      transport: 'http',
      settings: { url: 'https://tracker.acme.example/mcp', headers: { Authorization: 'Bearer ${TRACKER_TOKEN}' } },
      timeoutMs: 60_000,
      target: 'https://tracker.acme.example',
      declaredTools: [{ name: 'list_milestones' }],
      author: 'owner',
      note: null,
      createdAt: at,
      sourceRelease: null,
    }],
    secrets: [{
      name: 'TRACKER_TOKEN',
      state,
      referenced: true,
      confirmedTarget: state === 'unset' ? null : 'https://tracker.acme.example',
      changedAt: state === 'unset' ? null : at,
    }],
    acceptedListing: null,
    pendingListing: pending ? {
      id: 'lst-1',
      listedAt: at,
      acceptedAt: null,
      target: 'https://tracker.acme.example',
      tools: [{ name: 'list_milestones', description: 'List milestones', inputSchema: {}, readOnly: true, definitionHash: hash1, hiddenCharacters: 0 }],
      changes: { added: ['list_milestones'], removed: [], changed: [] },
    } : null,
  };
}

function makePluginRow(overrides: Partial<PluginRow> = {}): PluginRow {
  return {
    id: 'p1',
    name: 'acme-kit',
    description: 'Release workflow plugin',
    sourceKind: 'authored',
    archived: false,
    latestVersion: 2,
    treeHash: hash2,
    parts: { agents: 1, skills: 1, mcpServers: 1, docs: 1, scripts: 1, unsupported: 0 },
    secrets: { total: 1, ready: 0 },
    needsSecret: true,
    hiddenCharacters: 0,
    updatedAt: at,
    ...overrides,
  };
}

function makeDetail(secretState: 'unset' | 'set' | 'unconfirmed' = 'unset', pending = false, overrides: Partial<PluginRow> = {}): PluginDetail {
  const row = makePluginRow({
    secrets: { total: 1, ready: secretState === 'set' ? 1 : 0 },
    needsSecret: secretState !== 'set',
    ...overrides,
  });
  return {
    plugin: row,
    versions: [
      {
        version: 2, treeHash: hash2, sourceKind: 'authored', sourceArchiveSha256: null, description: row.description,
        author: 'owner', note: 'Add script', createdAt: at, hiddenCharacters: 0, parts: row.parts,
        files: [
          { path: 'com.github.copilot/agents/planner.md', mode: '100644', encoding: 'text', bytes: 42, partKind: 'agent' },
          { path: 'skills/semver/SKILL.md', mode: '100644', encoding: 'text', bytes: 60, partKind: 'skill' },
          { path: 'mcp.json', mode: '100644', encoding: 'text', bytes: 80, partKind: 'mcp_server' },
          { path: 'scripts/check.sh', mode: '100755', encoding: 'text', bytes: 24, partKind: 'script' },
          { path: 'plugin.json', mode: '100644', encoding: 'text', bytes: 22, partKind: 'manifest' },
        ],
      },
      {
        version: 1, treeHash: hash1, sourceKind: 'authored', sourceArchiveSha256: null, description: row.description,
        author: 'owner', note: 'Initial', createdAt: at, hiddenCharacters: 0, parts: row.parts,
        files: [
          { path: 'com.github.copilot/agents/planner.md', mode: '100644', encoding: 'text', bytes: 30, partKind: 'agent' },
        ],
      },
    ],
    mcpServers: [makeServer(secretState, pending)],
  };
}

const v2Files: PluginVersionFiles = {
  version: 2,
  treeHash: hash2,
  description: 'Release workflow plugin',
  files: [
    { path: 'com.github.copilot/agents/planner.md', mode: '100644', partKind: 'agent', text: '---\nname: planner\n---\n\n# Planner v2\n' },
    { path: 'skills/semver/SKILL.md', mode: '100644', partKind: 'skill', text: '---\nname: semver\ndescription: Bump\n---\n\n# Semver\n' },
    { path: 'mcp.json', mode: '100644', partKind: 'mcp_server', text: '{"mcpServers":{}}\n' },
    { path: 'scripts/check.sh', mode: '100755', partKind: 'script', text: '#!/usr/bin/env bash\necho ok\n' },
    { path: 'plugin.json', mode: '100644', partKind: 'manifest', text: '{"name":"acme-kit"}\n' },
  ],
};

const v1Files: PluginVersionFiles = {
  version: 1,
  treeHash: hash1,
  description: 'Release workflow plugin',
  files: [
    { path: 'com.github.copilot/agents/planner.md', mode: '100644', partKind: 'agent', text: '---\nname: planner\n---\n\n# Planner v1\n' },
  ],
};

it('renders empty state and scaffolds a new plugin from scratch into the IDE', async () => {
  let items: PluginRow[] = [];
  const createdDetail = makeDetail('set', false, { id: 'p-new', name: 'api-kit', latestVersion: 1 });
  const createdV1: PluginVersionFiles = { ...v1Files, version: 1 };

  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items, nextCursor: null }),
    'POST /api/settings/plugins': () => {
      items = [createdDetail.plugin];
      const saved: PluginSaved = { detail: createdDetail, version: 1, created: true, strippedSecrets: [] };
      return json(saved, 201);
    },
    'GET /api/settings/plugins/p-new': () => json(createdDetail),
    'GET /api/settings/plugins/p-new/versions/1': () => json(createdV1),
  });

  mountPlugins();
  await expect.element(page.getByText('No plugin selected.')).toBeVisible();

  await userEvent.click(page.getByRole('button', { name: '+ New plugin' }).first());
  await expect.element(page.getByRole('heading', { name: 'New plugin from scratch' })).toBeVisible();

  // Invalid name reports client validation error
  await userEvent.fill(page.getByLabelText(/Plugin name/i), 'Bad Name!');
  await userEvent.click(page.getByRole('button', { name: 'Create & open in IDE' }));
  await expect.element(page.getByRole('alert')).toBeVisible();

  // Valid name creates and loads in IDE
  await userEvent.clear(page.getByLabelText(/Plugin name/i));
  await userEvent.fill(page.getByLabelText(/Plugin name/i), 'api-kit');
  await userEvent.fill(page.getByLabelText('Description'), 'API contract helpers');
  await userEvent.click(page.getByRole('button', { name: 'Create & open in IDE' }));

  await expect.element(page.getByRole('status')).toHaveTextContent('Created api-kit v1.');
  await expect.element(page.getByRole('heading', { name: 'api-kit' })).toBeVisible();
});

it('saves an exported version, and says why if there is none to save', async () => {
  const saved: { name: string; content: Promise<string> }[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
    saved.push({ name: this.download, content: fetchPage(this.href).then((file) => file.text()) });
  });
  const fetchPage = window.fetch.bind(window);
  let answer = () => new Response('zip bytes', { headers: { 'Content-Type': 'application/zip' } });
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [makePluginRow()], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(makeDetail('unset')),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'GET /api/settings/plugins/p1/export?version=2': () => answer(),
  });
  try {
    mountPlugins();
    const button = page.getByRole('button', { name: 'Export .zip' });
    await button.click();
    await expect.poll(() => saved.length).toBe(1);
    expect(saved[0]!.name).toBe('acme-kit-v2.zip');
    await expect(saved[0]!.content).resolves.toBe('zip bytes');

    answer = () => problem(404, 'NOT_FOUND');
    await button.click();
    await expect.element(page.getByRole('alert')).toBeVisible();
    expect(saved).toHaveLength(1);
  } finally { click.mockRestore(); }
});

it('keeps the selected file when collapsing the register', async () => {
  const wire = serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [makePluginRow()], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(makeDetail('unset')),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
  });
  await page.viewport(1440, 900);
  mountPlugins();
  await page.getByRole('button', { name: 'scripts/check.sh', exact: true }).click();
  const editor = page.getByLabelText('Edit scripts/check.sh');
  await editor.fill('Unpublished script text');
  await page.getByRole('button', { name: 'Hide list' }).click();
  await page.getByRole('button', { name: 'Show list' }).click();
  await page.getByRole('tab', { name: 'Edit' }).click();
  await expect.element(editor).toHaveValue('Unpublished script text');
  await expect.element(page.getByRole('separator', { name: 'Package tree width' })).toBeVisible();
  await page.getByRole('tab', { name: 'Edit' }).click();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(page.getByRole('tab', { name: 'Preview' })).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('Unpublished script text')).toBeVisible();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(page.getByRole('heading', { name: /Unsaved draft \(1 file\)/ })).toBeVisible();
  expect(wire.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('reopens a changed file after closing all tabs without removing it from the draft', async () => {
  const wire = serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [makePluginRow()], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(makeDetail()),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
  });
  mountPlugins();
  const open = page.getByRole('button', { name: 'scripts/check.sh', exact: true });
  await open.click();
  const editor = page.getByLabelText('Edit scripts/check.sh');
  await editor.fill('Pending edits');
  await page.getByRole('button', { name: 'Close others' }).click();
  const tab = page.getByRole('tab', { name: 'check.sh' });
  await expect.element(tab).toHaveAccessibleDescription(/Unsaved/);
  await tab.click();
  await userEvent.keyboard('{Delete}');
  await expect.element(page.getByText('Select a package file to open it.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Remove file' })).toBeDisabled();
  await open.click();
  await expect.element(editor).toHaveValue('Pending edits');
  expect(wire.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('undoes a plugin draft removal without replacing sibling edits, executable mode, order or binary bytes', async () => {
  const binary = { path: 'data.bin', mode: '100644', partKind: 'doc', base64: 'AAECAw==' };
  const bodies: unknown[] = [];
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [makePluginRow()], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(makeDetail()),
    'GET /api/settings/plugins/p1/versions/2': () => json({ ...v2Files, files: [...v2Files.files, binary] }),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'POST /api/settings/plugins/p1/versions': (body) => { bodies.push(body); return problem(422, 'INVALID_PLUGIN'); },
  });
  const root = mountPlugins();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const remove = button('Remove file');
  const undo = button('Undo removal');
  const script = page.getByLabelText('Edit scripts/check.sh');
  await button('scripts/check.sh').click();
  await script.fill('Edited script');
  await remove.click();
  expect(root.textContent).toContain('Removed scripts/check.sh');
  const planner = page.getByLabelText('Edit com.github.copilot/agents/planner.md');
  await planner.fill('Edited sibling');
  await undo.click();
  await expect.element(script).toHaveValue('Edited script');
  await button('data.bin').click();
  await remove.click();
  await undo.click();
  expect(bodies).toEqual([]);
  await button('Save as v3').click();
  await vi.waitFor(() => expect(bodies).toEqual([{ baseVersion: 2, files: [
    { path: 'com.github.copilot/agents/planner.md', mode: '100644', text: 'Edited sibling' },
    { path: 'skills/semver/SKILL.md', mode: '100644', text: v2Files.files[1]!.text },
    { path: 'mcp.json', mode: '100644', text: '{"mcpServers":{}}\n' },
    { path: 'scripts/check.sh', mode: '100755', text: 'Edited script' },
    { path: 'plugin.json', mode: '100644', text: '{"name":"acme-kit"}\n' },
    { path: 'data.bin', mode: '100644', base64: 'AAECAw==' },
  ] }]));
  await button('scripts/check.sh').click();
  await remove.click();
  await button('+ File').click();
  await page.getByLabelText('New file path').fill('Scripts/Check.sh');
  await button('Add file').click();
  await expect.element(undo).not.toBeInTheDocument();
  expect(root.textContent).toContain('already in use');
  await remove.click();
  await button('Discard').click();
  await expect.element(undo).not.toBeInTheDocument();
});

it('returns to the package draft and its note without leaking input into the other package', async () => {
  const other = makeDetail('unset', false, { id: 'p2', name: 'build-kit' });
  const binary = { path: 'data.bin', mode: '100644', partKind: 'doc', base64: 'AAECAw==' };
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [makePluginRow(), other.plugin], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(makeDetail()),
    'GET /api/settings/plugins/p1/versions/2': () => json({ ...v2Files, files: [...v2Files.files, binary] }),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'GET /api/settings/plugins/p2': () => json(other),
    'GET /api/settings/plugins/p2/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p2/versions/1': () => json(v1Files),
  });
  mountPlugins();
  const path = page.getByRole('button', { name: 'scripts/check.sh', exact: true });
  const file = page.getByLabelText('Edit scripts/check.sh');
  const note = page.getByLabelText('Version change note');
  await path.click();
  await file.fill('Unpublished');
  await note.fill('Describe verification');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await page.getByRole('tab', { name: /MCP/ }).click();
  const input = page.getByLabelText('Secret value for TRACKER_TOKEN');
  await input.fill('placeholder');
  await page.getByRole('button', { name: /build-kit/ }).click();
  await expect.element(page.getByRole('heading', { name: 'build-kit' })).toBeVisible();
  await expect.element(input).toHaveValue('');
  await path.click();
  await expect.element(note).toHaveValue('');
  await expect.element(file).not.toHaveValue('Unpublished');
  await page.getByRole('button', { name: /acme-kit v2/ }).click();
  await expect.element(page.getByRole('heading', { name: 'acme-kit' })).toBeVisible();
  await expect.element(file).toHaveValue('Unpublished');
  await expect.element(note).toHaveValue('Describe verification');
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect.element(note).toHaveValue('');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  await page.getByRole('tab', { name: 'Diff' }).click();
  await expect.element(page.getByText('Binary file changed.')).toBeVisible();
});

it('compares a parked plugin with the latest tree and requires another review if it advances again', async () => {
  const other = makeDetail('set', false, { id: 'p2', name: 'build-kit' });
  const posts: unknown[] = [];
  let savedVersionReads = 0;
  let latestVersion = 2;
  const current = () => makeDetail('set', false, { latestVersion, treeHash: latestVersion === 2 ? hash2 : hash1 });
  const version = (number: number, text: string) => json({
    ...v2Files, version: number, treeHash: hash1,
    files: v2Files.files.map((f) => f.path === 'scripts/check.sh' ? { ...f, text } : f),
  });
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [current().plugin, other.plugin], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(current()),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/3': () => version(3, 'Changed elsewhere'),
    'GET /api/settings/plugins/p1/versions/4': () => version(4, 'Changed again'),
    'GET /api/settings/plugins/p1/versions/5': () => { savedVersionReads++; return version(5, 'Revised locally'); },
    'GET /api/settings/plugins/p2': () => json(other),
    'GET /api/settings/plugins/p2/versions/1': () => json(v1Files),
    'GET /api/settings/plugins/p2/versions/2': () => json(v2Files),
    'POST /api/settings/plugins/p1/versions': (body) => {
      posts.push(body);
      if (++latestVersion === 4) return problem(409, 'PLUGIN_CHANGED');
      return json({ detail: current(), version: 5, created: true, strippedSecrets: [] }, 201);
    },
  });
  const root = mountPlugins();
  const file = page.getByLabelText('Edit scripts/check.sh');
  const note = page.getByLabelText('Version change note');
  await page.getByRole('button', { name: 'scripts/check.sh' }).click();
  await file.fill('Local work');
  await note.fill('Verify locally');
  await page.getByRole('button', { name: /build-kit/ }).click();
  await page.getByRole('button', { name: 'scripts/check.sh' }).click();
  await file.fill('Other package work');
  latestVersion = 3;
  await page.getByRole('button', { name: /acme-kit v2/ }).click();
  await expect.element(page.getByRole('heading', { name: /Changes: v3 → Unsaved draft/ })).toBeVisible();
  expect(root.querySelector('.diff-lines del')?.textContent).toBe('- Changed elsewhere');
  expect(root.querySelector('.diff-lines ins')?.textContent).toBe('+ Local work');
  expect(root.textContent).not.toContain('Other package work');
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(file).toHaveValue('Local work');
  await expect.element(note).toHaveValue('Verify locally');
  await file.fill('Revised locally');
  await page.getByRole('button', { name: 'Review against v3' }).click();
  expect(posts).toEqual([]);
  await page.getByRole('button', { name: 'Save on top of v3' }).click();
  await expect.element(page.getByRole('heading', { name: /Changes: v4 → Unsaved draft/ })).toBeVisible();
  await expect.element(page.getByText(/Draft · base v2.*bbbbbbbb/)).toBeVisible();
  expect(root.querySelector('.diff-lines del')?.textContent).toBe('- Changed again');
  expect(root.querySelector('.diff-lines ins')?.textContent).toBe('+ Revised locally');
  expect(posts).toHaveLength(1);
  await page.getByRole('button', { name: 'Save on top of v4' }).click();
  await expect.element(page.getByText('Saved acme-kit v5.')).toBeVisible();
  expect(savedVersionReads).toBe(1);
  expect(posts).toEqual([3, 4].map((baseVersion) => ({
    baseVersion, note: 'Verify locally', files: v2Files.files.map(({ path, text, mode }) =>
      ({ path, mode, text: path === 'scripts/check.sh' ? 'Revised locally' : text })),
  })));
});

it('recovers a plugin draft on a hash-only refresh without mixing it with a historical view', async () => {
  let current = v2Files;
  const wire = serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [makePluginRow()], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(makeDetail('set', false, { treeHash: current.treeHash })),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'GET /api/settings/plugins/p1/versions/2': () => json(current),
  });
  const root = mountPlugins();
  const picker = page.getByLabelText('Inspect plugin version');
  const file = page.getByLabelText('Edit scripts/check.sh');
  await page.getByRole('button', { name: 'scripts/check.sh' }).click();
  await file.fill('Changed locally');
  await page.getByLabelText('Version change note').fill('Script note');
  current = { ...v2Files, treeHash: hash1, files: v2Files.files.map((f) =>
    f.path === 'scripts/check.sh' ? { ...f, text: 'Changed tree' } : f) };
  await picker.selectOptions('1');
  await expect.element(page.getByText('Read-only')).toBeVisible();
  await page.getByRole('tab', { name: 'Diff' }).click();
  await expect.element(page.getByText(/Only one version exists/)).toBeVisible();
  expect(root.textContent).not.toContain('Changed locally');
  await picker.selectOptions('2');
  await expect.element(page.getByRole('heading', { name: /Changes: v2 → Unsaved draft/ })).toBeVisible();
  expect(root.querySelector('.diff-lines del')?.textContent).toBe('- Changed tree');
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(file).toHaveValue('Changed locally');
  await expect.element(page.getByLabelText('Version change note')).toHaveValue('Script note');
  await page.getByRole('tab', { name: 'Diff' }).click();
  await page.getByRole('button', { name: 'Discard draft' }).click();
  await expect.element(file).toHaveValue('Changed tree');
  await expect.element(page.getByLabelText('Version change note')).toHaveValue('');
  expect(wire.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('supports Blueprint filtering, IDE editing, adding/removing files, Preview/Diff tabs, historical read-only, and conflict errors', async () => {
  let detail = makeDetail('unset');
  let failConflict = false;

  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [detail.plugin], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(detail),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'POST /api/settings/plugins/p1/versions': (body) => {
      if (failConflict) return problem(409, 'PLUGIN_CHANGED');
      const sent = body as { note?: string };
      detail = makeDetail('unset', false, { latestVersion: 3 });
      const saved: PluginSaved = { detail, version: 3, created: true, strippedSecrets: [] };
      expect(sent.note).toBe('Updated planner');
      return json(saved, 201);
    },
    'GET /api/settings/plugins/p1/versions/3': () => json({ ...v2Files, version: 3 }),
  });

  mountPlugins();
  await expect.element(page.getByRole('heading', { name: 'acme-kit' })).toBeVisible();

  // Hide & show list
  await userEvent.click(page.getByRole('button', { name: 'Hide list' }));
  await expect.element(page.getByRole('button', { name: 'Show list' })).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Show list' }));

  // Click Blueprint Agents segment to filter tree, then click again to clear
  await userEvent.click(page.getByRole('button', { name: /^Agents/i }));
  await expect.element(page.getByText('Filtered: agent')).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: /^Agents/i }));
  await expect.element(page.getByText('Package files (5)')).toBeVisible();

  await userEvent.click(page.getByRole('tab', { name: 'Preview' }));
  await expect.element(page.getByRole('heading', { name: 'Planner v2' })).toBeVisible();

  await userEvent.click(page.getByRole('tab', { name: 'Diff' }));
  await expect.element(page.getByText(/Changes: v1 → v2/)).toBeVisible();

  // Switch back to Edit, add a new file via + File template, edit content, test conflict, then save v3
  await userEvent.click(page.getByRole('tab', { name: 'Edit' }));
  const files = page.getByRole('tablist', { name: 'Open files' });
  await page.getByRole('region', { name: 'Package files' }).getByRole('button', { name: 'plugin.json' }).click();
  const manifest = files.getByRole('tab', { name: 'plugin.json' });
  await expect.element(manifest).toHaveAttribute('aria-selected', 'true');
  manifest.element().dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
  await expect.element(manifest).not.toBeInTheDocument();
  await expect.element(files.getByRole('tab', { name: /planner\.md/ })).toHaveAttribute('aria-selected', 'true');
  await userEvent.click(page.getByRole('button', { name: '+ File' }));
  await userEvent.click(page.getByRole('button', { name: '+ Doc' }));
  await userEvent.click(page.getByRole('button', { name: 'Add file' }));
  await expect.element(page.getByText('Unsaved draft')).toBeVisible();

  // Remove the newly added file, then edit planner.md
  await userEvent.click(page.getByRole('button', { name: 'Remove file' }));
  const editor = page.getByLabelText(/Edit com\.github\.copilot\/agents\/planner\.md/i);
  await userEvent.fill(editor, '---\nname: planner\n---\n\n# Planner v3\n');
  await userEvent.fill(page.getByLabelText('Version change note'), 'Updated planner');

  // Stale conflict surfaces alert cleanly
  failConflict = true;
  await userEvent.click(page.getByRole('button', { name: 'Save as v3' }));
  await expect.element(page.getByText(/changed while you were editing/i)).toBeVisible();

  // Retry succeeds
  failConflict = false;
  editor.element().dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true }));
  await expect.element(page.getByText('Saved acme-kit v3.')).toBeVisible();

  // Switching to historical v1 marks IDE read-only and disables Save/Remove
  await userEvent.selectOptions(page.getByLabelText('Inspect plugin version'), '1');
  await expect.element(page.getByText('Read-only')).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Save as/i })).toBeDisabled();
});

it('shows the proposed tool definitions separately from the accepted listing before accepting the reviewed ID', async () => {
  const detail = makeDetail('set', true);
  const server = detail.mcpServers[0]!;
  const pending = server.pendingListing!;
  const old = pending.tools[0]!;
  server.acceptedListing = { ...pending, id: 'prior', acceptedAt: at, tools: [old] };
  pending.tools = [{ ...old, name: 'find_work', description: 'Find by title', inputSchema: { type: 'string' }, definitionHash: hash2 }];
  pending.changes = { added: ['find_work'], removed: ['list_milestones'], changed: [] };
  const writes: string[] = [];
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [detail.plugin], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(detail),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'POST /api/settings/mcp-servers/srv-1/tool-listings/lst-1/accept': () => {
      server.acceptedListing = { ...pending, acceptedAt: at };
      server.pendingListing = null;
      return json(server);
    },
  }, writes);
  mountPlugins();
  await page.getByRole('tab', { name: /MCP/ }).click();
  await expect.element(page.getByRole('button', { name: 'Review removed tool list_milestones' })).toBeVisible();
  await page.getByRole('button', { name: 'Review added tool find_work' }).click();
  await expect.element(page.getByRole('row', { name: /find_work/ })).toMatchTextContent(/Find by title.*"string"/);
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: 'Accept listing' }).click();
  await expect.element(page.getByText('Accepted tool listing.')).toBeVisible();
  await expect.element(page.getByText('find_work', { exact: true })).toBeVisible();
  expect(writes).toEqual(['POST /api/settings/mcp-servers/srv-1/tool-listings/lst-1/accept']);
});

it('keeps local and streaming plugin tools inspectable without offering execution or HTTP discovery', async () => {
  const secrets = { total: 0, ready: 0 };
  const detail = makeDetail('set', false, { secrets, parts: { ...makePluginRow().parts, mcpServers: 2 } });
  const base = detail.mcpServers[0]!;
  const version = base.versions[0]!;
  const command = { command: 'docs', args: [], env: {} };
  const target = JSON.stringify([command.command]);
  detail.mcpServers = [
    {
      ...base, secrets: [],
      server: { ...base.server, transport: 'local', secrets, target },
      versions: [{ ...version, transport: 'local', target, settings: command }],
    },
    {
      ...base, secrets: [],
      server: { ...base.server, id: 'stream', name: 'acme-kit-feed', transport: 'sse', secrets, tools: { count: 0, source: 'none' } },
      versions: [{ ...version, transport: 'sse', settings: { url: `${version.target}/feed`, headers: {} }, declaredTools: [] }],
    },
  ];
  const writes: string[] = [];
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [detail.plugin], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(detail),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
  }, writes);
  mountPlugins();
  const tabs = page.getByRole('tablist', { name: 'Plugin inspector view' });
  await tabs.getByRole('tab', { name: 'Edit' }).click();
  await userEvent.keyboard('{End}');
  await expect.element(tabs.getByRole('tab', { name: /MCP/ })).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('list_milestones', { exact: true })).toBeVisible();
  await expect.element(page.getByText('None listed yet')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'List tools' })).not.toBeInTheDocument();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(tabs.getByRole('tab', { name: 'Edit' })).toHaveAttribute('aria-selected', 'true');
  expect(writes).toEqual([]);
});

it('manages inline MCP vault secrets, tool listing/acceptance, .zip import preview, archive, and confirmed delete', async () => {
  let secretState: 'unset' | 'set' | 'unconfirmed' = 'unset';
  let pendingListing = false;
  let archived = false;
  let deleted = false;

  const currentDetail = () => makeDetail(secretState, pendingListing, { archived });
  const zipPreview: PluginZipPreview = {
    name: 'zip-kit',
    description: 'From zip',
    isUpdate: false,
    targetPluginId: null,
    nextVersion: 1,
    treeHash: hash1,
    archiveSha256: hash2,
    hiddenCharacters: 0,
    parts: { agents: 1, skills: 0, mcpServers: 1, docs: 0, scripts: 0, unsupported: 0 },
    files: [{ path: 'mcp.json', mode: '100644', encoding: 'text', bytes: 42, partKind: 'mcp_server' }],
    strippedSecrets: [{ server: 'api', kind: 'header', key: 'X-Key', secretName: 'X_KEY' }],
    conflict: false,
  };

  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: deleted || archived ? [] : [currentDetail().plugin], nextCursor: null }),
    'GET /api/settings/plugins?archived=true': () => json({ items: archived && !deleted ? [currentDetail().plugin] : [], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(currentDetail()),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'PUT /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN': () => { secretState = 'set'; return new Response(null, { status: 204 }); },
    'DELETE /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN': () => { secretState = 'unset'; return new Response(null, { status: 204 }); },
    'POST /api/settings/mcp-servers/srv-1/tool-listing': () => { pendingListing = true; return json(makeServer('set', true).pendingListing); },
    'POST /api/settings/mcp-servers/srv-1/tool-listings/lst-1/accept': () => { pendingListing = false; return json(makeServer('set', false)); },
    'POST /api/settings/plugins/import-zip': (body) => {
      const req = body as { dryRun: boolean };
      if (req.dryRun) return json(zipPreview);
      return json({ detail: currentDetail(), version: 1, created: true, strippedSecrets: zipPreview.strippedSecrets }, 201);
    },
    'POST /api/settings/plugins/p1/archive': () => { archived = true; return json(currentDetail()); },
    'POST /api/settings/plugins/p1/restore': () => { archived = false; return json(currentDetail()); },
    'DELETE /api/settings/plugins/p1': () => { deleted = true; return new Response(null, { status: 204 }); },
  });

  mountPlugins();
  await expect.element(page.getByText(/needs secret TRACKER_TOKEN/i)).toBeVisible();

  // Jump to MCP tab from amber banner, store secret, list tools, accept listing, and clear secret
  await userEvent.click(page.getByRole('button', { name: 'Configure secret →' }));
  await userEvent.fill(page.getByLabelText('Secret value for TRACKER_TOKEN'), 'super-secret');
  await userEvent.click(page.getByRole('button', { name: 'Store in vault' }));
  await expect.element(page.getByText('Stored in vault')).toBeVisible();

  await userEvent.click(page.getByRole('button', { name: 'List tools' }));
  await expect.element(page.getByRole('button', { name: 'Accept listing' })).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Accept listing' }));
  await expect.element(page.getByText('Accepted tool listing.')).toBeVisible();

  // Upload .zip preview & install flow
  await userEvent.click(page.getByRole('button', { name: 'Upload .zip…' }));
  const zipFile = new File([new Uint8Array([80, 75, 5, 6])], 'zip-kit.zip', { type: 'application/zip' });
  const drop = (file: File) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    page.getByLabelText(/Choose \.zip file/i).element().dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
  };
  drop(zipFile);
  await expect.element(page.getByText(/1 literal secret moved to vault/i)).toBeVisible();
  drop(new File(['{}'], 'not-an-archive.json'));
  await expect.element(page.getByText('Drop one .zip file.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Install zip-kit v1' })).not.toBeInTheDocument();
  drop(new File([new Uint8Array(10_485_761)], 'too-big.zip'));
  await expect.element(page.getByText(/no larger than 10 MiB/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Re-preview' })).not.toBeInTheDocument();
  drop(zipFile);
  await userEvent.click(page.getByRole('button', { name: 'Install zip-kit v1' }));
  await expect.element(page.getByText(/Installed acme-kit v1 from archive/i)).toBeVisible();

  // Archive, switch to Archived filter, restore
  await userEvent.click(page.getByRole('button', { name: 'Archive' }));
  await userEvent.click(page.getByRole('button', { name: 'Archived' }));
  await expect.element(page.getByRole('button', { name: 'Restore' })).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Restore' }));
  await userEvent.click(page.getByRole('button', { name: 'All' }));

  // Delete inline confirmation (cancel then confirm)
  await userEvent.click(page.getByRole('button', { name: 'Delete' }));
  await expect.element(page.getByRole('button', { name: 'Delete permanently' })).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
  await userEvent.click(page.getByRole('button', { name: 'Delete' }));
  await userEvent.click(page.getByRole('button', { name: 'Delete permanently' }));
  await expect.element(page.getByText('Deleted acme-kit.')).toBeVisible();
});

it('handles search/Needs-secret filter, Discard draft, invalid +File paths, binary file notice, and secret Confirm/Clear', async () => {
  let secretState: 'unconfirmed' | 'set' | 'unset' = 'unconfirmed';
  const binVersion: PluginVersionFiles = {
    version: 2,
    treeHash: hash2,
    description: 'With binary',
    files: [
      { path: 'com.github.copilot/agents/planner.md', mode: '100644', partKind: 'agent', text: '# Planner\n' },
      { path: 'assets/icon.bin', mode: '100644', partKind: 'doc', base64: 'AAECAw==' },
    ],
  };
  const currentDetail = () => makeDetail(secretState);

  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [currentDetail().plugin], nextCursor: 'next-1' }),
    'GET /api/settings/plugins?archived=false&cursor=next-1': () => json({
      items: [makePluginRow({ id: 'p2', name: 'beta-kit', needsSecret: false, secrets: { total: 0, ready: 0 } })],
      nextCursor: null,
    }),
    'GET /api/settings/plugins/p1': () => json(currentDetail()),
    'GET /api/settings/plugins/p1/versions/2': () => json(binVersion),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'POST /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN/confirm': () => { secretState = 'set'; return new Response(null, { status: 204 }); },
    'DELETE /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN': () => { secretState = 'unset'; return new Response(null, { status: 204 }); },
  });

  mountPlugins();
  await expect.element(page.getByRole('button', { name: 'Show more plugins' })).toBeVisible();
  const query = page.getByLabelText('Filter plugins');
  await query.fill('acme-kit');
  await expect.element(page.getByText('1 match in loaded items')).toBeVisible();
  await query.fill('beta-kit');
  await expect.element(page.getByText(/in loaded items/)).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Show more plugins' }));
  await expect.element(query).toHaveValue('beta-kit');
  await expect.element(page.getByText('beta-kit')).toBeVisible();
  await query.fill('');

  // Filter by Needs secret & search
  await userEvent.click(page.getByRole('button', { name: /Needs secret/i }));
  await userEvent.fill(page.getByLabelText('Filter plugins'), 'acme');

  // + File error paths (unsafe path + duplicate) and Discard draft
  await userEvent.click(page.getByRole('button', { name: '+ File' }));
  await userEvent.fill(page.getByLabelText('New file path'), '../bad.md');
  await userEvent.click(page.getByRole('button', { name: 'Add file' }));
  await expect.element(page.getByText(/safe relative path/i)).toBeVisible();
  await userEvent.clear(page.getByLabelText('New file path'));
  await userEvent.fill(page.getByLabelText('New file path'), 'com.github.copilot/agents/planner.md');
  await userEvent.click(page.getByRole('button', { name: 'Add file' }));
  await expect.element(page.getByText(/already exists/i)).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: '+ Script' }));
  await userEvent.click(page.getByRole('button', { name: 'Add file' }));
  await userEvent.click(page.getByRole('button', { name: 'Discard' }));
  await expect.element(page.getByText('Discarded unsaved draft changes.')).toBeVisible();

  // Binary file view
  await userEvent.click(page.getByRole('button', { name: /icon\.bin/i }));
  await expect.element(page.getByText('Binary file')).toBeVisible();
  await expect.element(page.getByText(/icon\.bin \(4B\)/)).toBeVisible();
  await userEvent.click(page.getByRole('tab', { name: 'Preview' }));
  await expect.element(page.getByText(/Binary file preview is not available/i)).toBeVisible();

  // Confirm unconfirmed secret, then Clear it
  await userEvent.click(page.getByRole('button', { name: /MCP Servers/i }));
  await userEvent.click(page.getByRole('button', { name: 'Confirm' }));
  await expect.element(page.getByText('Stored in vault')).toBeVisible();
  const clear = page.getByRole('button', { name: 'Clear' });
  const dialog = page.getByRole('dialog');
  await clear.click();
  await expect.element(dialog.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(clear).toHaveFocus();
  await clear.click();
  await dialog.getByRole('button', { name: 'Remove secret' }).click();
  await expect.element(page.getByLabelText('Secret value for TRACKER_TOKEN')).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Plugin-owned MCP servers' })).toHaveFocus();
});

function serveSecret(detail: PluginDetail, readCsrf?: () => Promise<Response>, deleted?: Promise<Response>) {
  const writes: string[] = [];
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [detail.plugin], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(detail),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    ...(readCsrf && { 'GET /api/auth/csrf': readCsrf }),
    'DELETE /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN': () => {
      detail.mcpServers = [makeServer('unset')];
      return deleted ?? new Response(null, { status: 204 });
    },
  }, writes);
  return writes;
}

it('remove and clear confirm only reference metadata', async () => {
  const detail = makeDetail('set');
  const writes = serveSecret(detail);
  const answer = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockResolvedValueOnce(false).mockReturnValueOnce(answer.promise).mockResolvedValue(true);
  mountPlugins(shellContext({ confirm: ask }));
  await page.getByRole('tab', { name: /MCP/ }).click();
  const clear = page.getByRole('button', { name: 'Clear' });
  await expect.element(clear).toHaveAccessibleDescription(/TRACKER_TOKEN.*acme-kit-tracker/);
  await clear.click();
  expect(ask.mock.calls[0]?.[0]).toMatchObject({ tone: 'danger', confirmLabel: 'Remove secret' });
  const copy = Object.values(ask.mock.calls[0]![0]).join(' ');
  expect(copy).toContain('TRACKER_TOKEN');
  expect(copy).toContain('acme-kit-tracker');
  expect(copy).toContain('https://tracker.acme.example');
  expect(copy).toContain('headers.Authorization');
  expect(copy).not.toMatch(/Bearer|\$\{|\/mcp\b/);
  expect(writes).toHaveLength(0);

  await clear.click();
  detail.mcpServers[0]!.server.target = 'https://moved.example';
  await page.getByRole('button', { name: /acme-kit v2/ }).click();
  await expect.element(page.getByText('https://moved.example')).toBeVisible();
  answer.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Review the updated server first\./);
  expect(writes).toHaveLength(0);
  await clear.click();
  await expect.element(page.getByText('Cleared secret TRACKER_TOKEN.')).toBeVisible();
  expect(writes).toEqual(['DELETE /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN']);
});

it('does not clear a secret if the owner leaves the MCP tab while fetching CSRF', async () => {
  const csrf = Promise.withResolvers<Response>();
  const readCsrf = vi.fn(() => csrf.promise);
  const writes = serveSecret(makeDetail('set'), readCsrf);
  mountPlugins(shellContext({ confirm: async () => true }));
  await page.getByRole('tab', { name: /MCP/ }).click();
  await page.getByRole('button', { name: 'Clear' }).click();
  await vi.waitFor(() => expect(readCsrf).toHaveBeenCalledOnce());
  await page.getByRole('tab', { name: 'Edit', exact: true }).click();
  csrf.resolve(json({ csrfToken: 'tok' }));
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Review the updated server first\./);
  expect(writes).toHaveLength(0);
});

it('reloads the plugin after a dispatched removal even if the owner changes tabs', async () => {
  const deleted = Promise.withResolvers<Response>();
  const writes = serveSecret(makeDetail('set'), undefined, deleted.promise);
  mountPlugins(shellContext({ confirm: async () => true }));
  const tab = page.getByRole('tab', { name: /MCP/ });
  await tab.click();
  await page.getByRole('button', { name: 'Clear' }).click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  await page.getByRole('tab', { name: 'Edit', exact: true }).click();
  deleted.resolve(new Response(null, { status: 204 }));
  await expect.element(page.getByText('Cleared secret TRACKER_TOKEN.')).toBeVisible();
  await tab.click();
  await expect.element(page.getByLabelText('Secret value for TRACKER_TOKEN')).toBeVisible();
  expect(writes).toEqual(['DELETE /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN']);
});

it('preserves unsaved IDE drafts across historical version inspection & MCP secret saves, and invalidates stale zip conflict preview on rename', async () => {
  let secretState: 'unset' | 'set' = 'unset';
  let lastImportBody: Record<string, unknown> | undefined;
  const currentDetail = () => makeDetail(secretState);

  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [currentDetail().plugin], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(currentDetail()),
    'GET /api/settings/plugins/p1/versions/2': () => json(v2Files),
    'GET /api/settings/plugins/p1/versions/1': () => json(v1Files),
    'PUT /api/settings/mcp-servers/srv-1/secrets/TRACKER_TOKEN': () => { secretState = 'set'; return new Response(null, { status: 204 }); },
    'POST /api/settings/plugins/import-zip': (body) => {
      const req = body as Record<string, unknown>;
      lastImportBody = req;
      if (req['dryRun']) {
        const preview: PluginZipPreview = {
          name: String(req['name'] || 'acme-kit'),
          description: 'Zip',
          isUpdate: false,
          targetPluginId: req['name'] === 'acme-copy' ? null : 'p1',
          nextVersion: req['name'] === 'acme-copy' ? 1 : 3,
          treeHash: hash1,
          archiveSha256: hash2,
          hiddenCharacters: 0,
          parts: { agents: 1, skills: 0, mcpServers: 0, docs: 0, scripts: 0, unsupported: 0 },
          files: [{ path: 'docs/a.md', mode: '100644', encoding: 'text', bytes: 4, partKind: 'doc' }],
          strippedSecrets: [],
          conflict: req['name'] !== 'acme-copy',
        };
        return json(preview);
      }
      return json({ detail: currentDetail(), version: 1, created: true, strippedSecrets: [] }, 201);
    },
  });

  mountPlugins();
  await expect.element(page.getByRole('heading', { name: 'acme-kit' })).toBeVisible();

  // Edit planner.md to create an unsaved draft
  const editor = page.getByLabelText(/Edit com\.github\.copilot\/agents\/planner\.md/i);
  await userEvent.fill(editor, '---\nname: planner\n---\n\n# Unsaved Draft Work\n');
  await expect.element(page.getByText('Unsaved draft')).toBeVisible();

  // Inspect historical v1, then switch back to v2 -> unsaved draft MUST survive!
  await userEvent.selectOptions(page.getByLabelText('Inspect plugin version'), '1');
  await expect.element(page.getByText('Read-only')).toBeVisible();
  await page.getByRole('tab', { name: 'Diff' }).click();
  await expect.element(page.getByText(/Only one version exists/)).toBeVisible();
  await page.getByRole('tab', { name: 'Edit' }).click();
  await userEvent.selectOptions(page.getByLabelText('Inspect plugin version'), '2');
  await expect.element(page.getByText('Unsaved draft')).toBeVisible();
  await expect.element(editor).toHaveValue('---\nname: planner\n---\n\n# Unsaved Draft Work\n');

  // Store MCP secret inline -> unsaved draft MUST STILL survive!
  await userEvent.click(page.getByRole('button', { name: 'Configure secret →' }));
  await userEvent.fill(page.getByLabelText('Secret value for TRACKER_TOKEN'), 'tok-safe');
  await userEvent.click(page.getByRole('button', { name: 'Store in vault' }));
  await expect.element(page.getByText('Stored in vault')).toBeVisible();
  await userEvent.click(page.getByRole('tab', { name: 'Edit' }));
  await expect.element(page.getByText('Unsaved draft')).toBeVisible();
  await expect.element(editor).toHaveValue('---\nname: planner\n---\n\n# Unsaved Draft Work\n');

  // Upload .zip conflict -> editing plugin name invalidates stale conflict preview so it cannot overwrite p1
  await userEvent.click(page.getByRole('button', { name: 'Upload .zip…' }));
  const zipFile = new File([new Uint8Array([80, 75, 5, 6])], 'acme-kit.zip', { type: 'application/zip' });
  await userEvent.upload(page.getByLabelText(/Choose \.zip file/i), zipFile);
  await expect.element(page.getByText(/will add as next version/i)).toBeVisible();
  const nameInput = page.getByLabelText(/Plugin name \(for new install\)/i);
  await userEvent.clear(nameInput);
  await userEvent.fill(nameInput, 'acme-copy');
  await expect.element(page.getByText(/will add as next version/i)).not.toBeInTheDocument();
  await userEvent.click(page.getByRole('button', { name: 'Re-preview' }));
  await userEvent.click(page.getByRole('button', { name: 'Install acme-copy v1' }));
  await expect.element(page.getByText(/Installed acme-kit v1 from archive/i)).toBeVisible();
  expect(lastImportBody?.['pluginId']).toBeUndefined();
  expect(lastImportBody?.['name']).toBe('acme-copy');
});

it('covers empty catalog intake cancel/back, upload target switch, conflict commit, no-op saves, and field errors', async () => {
  // Empty catalog: test empty-state + New plugin (Back + Cancel) and Upload .zip (Back)
  serve({ 'GET /api/settings/plugins?archived=false': () => json({ items: [], nextCursor: null }) });
  mountPlugins();
  await expect.element(page.getByText('No plugin selected.')).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: '+ New plugin' }).last());
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  await page.getByLabelText(/Plugin name/i).fill('unpublished');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await userEvent.click(page.getByRole('button', { name: '← Back to plugins' }));
  await userEvent.click(page.getByRole('button', { name: '+ New plugin' }).last());
  await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  await userEvent.click(page.getByRole('button', { name: 'Upload .zip…' }).last());
  await userEvent.click(page.getByRole('button', { name: '← Back to plugins' }));
  await cleanup?.();
  cleanup = undefined;

  const p1Detail = makeDetail('set');
  p1Detail.plugin.parts = { agents: 2, skills: 2, mcpServers: 1, docs: 1, scripts: 0, unsupported: 0 };
  p1Detail.mcpServers[0]!.acceptedListing = {
    id: 'acc-1',
    listedAt: at,
    acceptedAt: at,
    target: 'https://tracker.acme.example',
    tools: [{ name: 'list_milestones', description: 'List milestones', inputSchema: {}, readOnly: true, definitionHash: hash1, hiddenCharacters: 0 }],
    changes: { added: [], removed: [], changed: [] },
  };
  const p2Row = makePluginRow({
    id: 'p2',
    name: 'solo-kit',
    description: 'Standalone rules and hooks bundle',
    treeHash: hash2,
    latestVersion: 1,
    needsSecret: false,
    secrets: { total: 0, ready: 0 },
    parts: { agents: 0, skills: 0, mcpServers: 0, docs: 1, scripts: 0, unsupported: 1 },
  });
  const p2Detail: PluginDetail = {
    plugin: p2Row,
    versions: [{
      version: 1,
      treeHash: hash2,
      sourceKind: 'authored',
      sourceArchiveSha256: null,
      description: p2Row.description,
      author: 'owner',
      note: null,
      createdAt: at,
      hiddenCharacters: 0,
      parts: p2Row.parts,
      files: [
        { path: 'com.github.copilot/rules/style.md', mode: '100644', encoding: 'text', bytes: 8, partKind: 'doc' },
        { path: 'hooks/pre.sh', mode: '100755', encoding: 'text', bytes: 10, partKind: 'unsupported' },
      ],
    }],
    mcpServers: [],
  };
  const p2Files: PluginVersionFiles = {
    version: 1,
    treeHash: hash2,
    description: p2Row.description,
    files: [
      { path: 'com.github.copilot/rules/style.md', mode: '100644', partKind: 'doc', text: '# Style\n' },
      { path: 'hooks/pre.sh', mode: '100755', partKind: 'unsupported', text: '#!/bin/sh\n' },
    ],
  };
  const p1V1WithBin: PluginVersionFiles = {
    version: 1,
    treeHash: hash1,
    description: 'v1',
    files: [
      { path: 'com.github.copilot/agents/planner.md', mode: '100644', partKind: 'agent', text: '# Old Planner\n' },
      { path: 'assets/logo.bin', mode: '100644', partKind: 'doc', base64: 'AAAA' },
      { path: 'docs/old.md', mode: '100644', partKind: 'doc', text: 'old\n' },
    ],
  };
  const p1V2WithBin: PluginVersionFiles = {
    version: 2,
    treeHash: hash2,
    description: 'v2',
    files: [
      { path: 'com.github.copilot/agents/planner.md', mode: '100644', partKind: 'agent', text: '# New Planner\n' },
      { path: 'assets/logo.bin', mode: '100644', partKind: 'doc', base64: 'BBBB' },
      { path: 'docs/new.md', mode: '100644', partKind: 'doc', text: 'new\n' },
    ],
  };

  let createCalls = 0;
  let importCommits = 0;
  serve({
    'GET /api/settings/plugins?archived=false': () => json({ items: [p1Detail.plugin, p2Row], nextCursor: null }),
    'GET /api/settings/plugins/p1': () => json(p1Detail),
    'GET /api/settings/plugins/p1/versions/2': () => json(p1V2WithBin),
    'GET /api/settings/plugins/p1/versions/1': () => json(p1V1WithBin),
    'GET /api/settings/plugins/p2': () => json(p2Detail),
    'GET /api/settings/plugins/p2/versions/1': () => json(p2Files),
    'POST /api/settings/plugins': () => {
      createCalls += 1;
      return createCalls === 1
        ? problem(422, 'INVALID_PLUGIN', { fields: [{ field: 'name', code: 'INVALID' }] })
        : json({ detail: p2Detail, version: 1, created: true, strippedSecrets: [] } satisfies PluginSaved, 201);
    },
    'POST /api/settings/plugins/p1/versions': () => json({ detail: p1Detail, version: 2, created: false, strippedSecrets: [] } satisfies PluginSaved, 200),
    'POST /api/settings/plugins/import-zip': (body) => {
      const req = body as Record<string, unknown>;
      if (req['dryRun']) {
        const preview: PluginZipPreview = {
          name: 'acme-kit',
          description: 'Zip update',
          isUpdate: Boolean(req['pluginId']),
          targetPluginId: 'p1',
          nextVersion: 3,
          treeHash: hash2,
          archiveSha256: hash1,
          hiddenCharacters: 0,
          parts: { agents: 1, skills: 0, mcpServers: 1, docs: 0, scripts: 0, unsupported: 0 },
          files: [{ path: 'mcp.json', mode: '100644', encoding: 'text', bytes: 20, partKind: 'mcp_server' }],
          strippedSecrets: [
            { server: 'api', kind: 'header', key: 'A', secretName: 'A_SEC' },
            { server: 'api', kind: 'header', key: 'B', secretName: 'B_SEC' },
          ],
          conflict: true,
        };
        return json(preview);
      }
      importCommits += 1;
      return json({
        detail: p1Detail,
        version: 2,
        created: false,
        strippedSecrets: [],
      }, 200);
    },
  });

  const root = mountPlugins();
  await expect.element(page.getByRole('heading', { name: 'acme-kit' })).toBeVisible();

  await userEvent.click(page.getByRole('tab', { name: /MCP/i }));
  await expect.element(page.getByText('list_milestones')).toBeVisible();
  await userEvent.click(page.getByRole('region', { name: 'Package blueprint anatomy' }).getByRole('button', { name: /^Skills/i }));
  await userEvent.click(page.getByRole('button', { name: /^Docs & Scripts/i }));
  await userEvent.click(page.getByRole('button', { name: /^Docs & Scripts/i })); // toggle off
  await userEvent.click(page.getByRole('button', { name: /planner\.md/i }));
  // Diff tab with Added, Removed, Modified, and Binary changes
  await userEvent.click(page.getByRole('tab', { name: 'Diff' }));
  await expect.element(page.getByText(/Binary file changed/i)).toBeVisible();

  // + File template buttons (+ Agent, + Skill, Cancel) + textarea scroll + no-op save ("Nothing changed")
  await userEvent.click(page.getByRole('tab', { name: 'Edit' }));
  await userEvent.click(page.getByRole('button', { name: '+ File' }));
  await userEvent.click(page.getByRole('button', { name: '+ Agent' }));
  await userEvent.click(page.getByRole('button', { name: '+ Skill' }));
  await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
  const textarea = root.querySelector<HTMLTextAreaElement>('textarea')!;
  textarea.scrollTop = 20;
  textarea.dispatchEvent(new Event('scroll'));
  await userEvent.fill(textarea, '# Edited once\n');
  await userEvent.click(page.getByRole('button', { name: 'Save as v3' }));
  await expect.element(page.getByText(/Nothing changed:/i)).toBeVisible();

  // Search by description and treeHash, then switch to p2 in register (rules/hooks, no MCP servers, no previous version diff)
  await userEvent.fill(page.getByLabelText('Filter plugins'), 'Standalone rules');
  await expect.element(page.getByText('solo-kit')).toBeVisible();
  await userEvent.clear(page.getByLabelText('Filter plugins'));
  await userEvent.fill(page.getByLabelText('Filter plugins'), hash2.slice(0, 8));
  await userEvent.click(page.getByRole('button', { name: /solo-kit/i }));
  await expect.element(page.getByRole('heading', { name: 'solo-kit' })).toBeVisible();
  await userEvent.click(page.getByRole('tab', { name: 'Diff' }));
  await expect.element(page.getByText(/Only one version exists so far/i)).toBeVisible();
  await userEvent.click(page.getByRole('tab', { name: /MCP/i }));
  await expect.element(page.getByText(/This plugin has no MCP servers declared/i)).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: /hooks\/pre\.sh/i }));

  // New plugin validation error with fields, then create without description
  await userEvent.click(page.getByRole('button', { name: '+ New plugin' }));
  await userEvent.fill(page.getByLabelText(/^Plugin name/i), 'bad-plugin');
  await userEvent.click(page.getByRole('button', { name: 'Create & open in IDE' }));
  await expect.element(page.getByRole('alert')).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Create & open in IDE' }));
  await expect.element(page.getByRole('heading', { name: 'solo-kit' })).toBeVisible();

  // Upload .zip: change target select (clears preview), plural stripped secrets, Cancel, then conflict commit returning created: false
  await userEvent.click(page.getByRole('button', { name: 'Upload .zip…' }));
  const zipFile = new File([new Uint8Array([80, 75, 5, 6])], 'acme-kit.zip', { type: 'application/zip' });
  await userEvent.upload(page.getByLabelText(/Choose \.zip file/i), zipFile);
  await expect.element(page.getByText(/2 literal secrets moved to vault/i)).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
  await userEvent.click(page.getByRole('button', { name: 'Upload .zip…' }));
  await userEvent.upload(page.getByLabelText(/Choose \.zip file/i), zipFile);
  await expect.element(page.getByText(/2 literal secrets moved to vault/i)).toBeVisible();
  await userEvent.selectOptions(page.getByRole('combobox', { name: /Or update existing plugin/i }), 'p1');
  await userEvent.click(page.getByRole('button', { name: 'Re-preview' }));
  await expect.element(page.getByRole('button', { name: 'Install acme-kit v3' })).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Install acme-kit v3' }));
  await expect.element(page.getByText(/Nothing changed:/i)).toBeVisible();
  expect(importCommits).toBe(1);
});

it('scaffolds starter plugin files and per-part file stubs cleanly', () => {
  const all = starterPluginFiles('acme-kit', 'Release tools', { agent: true, skill: true, mcp: true, doc: true });
  expect(all.map((f) => f.path)).toEqual([
    'plugin.json',
    'com.github.copilot/agents/specialist.md',
    'skills/starter-check/SKILL.md',
    'mcp.json',
    'com.github.copilot/rules/guidelines.md',
    'scripts/verify.sh',
  ]);
  expect(all.find((f) => f.path === 'scripts/verify.sh')?.mode).toBe('100755');

  const minimal = starterPluginFiles('bare-kit', '', { agent: false, skill: false, mcp: false, doc: false });
  expect(minimal.map((f) => f.path)).toEqual(['plugin.json']);

  expect(starterFileStub('scripts/check.sh')).toContain('#!/usr/bin/env bash');
  expect(starterFileStub('skills/lint/SKILL.md')).toContain('name: lint');
  expect(starterFileStub('com.github.copilot/agents/auditor.md')).toContain('name: auditor');
  expect(starterFileStub('mcp.json')).toContain('"mcpServers"');
  expect(starterFileStub('docs/runbook.md')).toContain('# runbook');
});

it('encodes bytes to base64, estimates file bytes, formats byte counts, and maps error messages', () => {
  expect(bytesToBase64(new Uint8Array([72, 105, 33]))).toBe('SGkh');
  expect(estimateFileBytes({ text: 'hello' })).toBe(5);
  expect(estimateFileBytes({ base64: '' })).toBe(0);
  expect(estimateFileBytes({ base64: 'SGkh' })).toBe(3);
  expect(estimateFileBytes({ base64: 'YQ==' })).toBe(1);
  expect(estimateFileBytes({ base64: 'YWI=' })).toBe(2);
  expect(formatByteCount(512)).toBe('512B');
  expect(formatByteCount(2048)).toBe('2.0K');
  expect(pluginProblemMessage('PLUGIN_NAME_TAKEN')).toContain('already exists');
  expect(pluginProblemMessage('PLUGIN_CHANGED')).toContain('changed');
  expect(pluginProblemMessage('UNKNOWN_CODE')).toContain('could not be completed');
  expect(pluginFieldMessage({ field: 'name', code: 'NAME_INVALID' })).toContain('lowercase');
  expect(pluginFieldMessage({ field: 'archive', code: 'LINK_NOT_ALLOWED' })).toContain('Symbolic');
  expect(pluginFieldMessage({ field: 'files[0]', code: 'OTHER_CODE' })).toContain('files[0]');
});

it('calls the expected plugin API endpoints with CSRF tokens on writes', async () => {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'tok' }), { status: 200 });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }));

  const { signal } = new AbortController();
  await listPlugins({ archived: true, cursor: 'abc' }, signal);
  await getPluginDetail('p1', signal);
  await getPluginVersion('p1', 2, signal);
  await createPlugin({ name: 'a', files: [{ path: 'docs/a.md', text: 'x' }] }, signal);
  await addPluginVersion('p1', { baseVersion: 1, files: [{ path: 'docs/a.md', text: 'y' }] }, signal);
  await importPluginZip({ zipBase64: 'UEs=', dryRun: true }, signal);
  await archivePlugin('p1', signal);
  await restorePlugin('p1', signal);
  await deletePlugin('p1', signal);
  await setPluginServerSecret('s1', 'TOK', 'val', signal);
  await deletePluginServerSecret('s1', 'TOK', signal, () => true);
  await confirmPluginServerSecret('s1', 'TOK', signal);
  await listPluginServerTools('s1', signal);
  await acceptPluginServerListing('s1', 'l1', signal);

  expect(calls.filter((c) => c.url !== '/api/auth/csrf')).toEqual([
    { url: '/api/settings/plugins?archived=true&cursor=abc', method: 'GET' },
    { url: '/api/settings/plugins/p1', method: 'GET' },
    { url: '/api/settings/plugins/p1/versions/2', method: 'GET' },
    { url: '/api/settings/plugins', method: 'POST' },
    { url: '/api/settings/plugins/p1/versions', method: 'POST' },
    { url: '/api/settings/plugins/import-zip', method: 'POST' },
    { url: '/api/settings/plugins/p1/archive', method: 'POST' },
    { url: '/api/settings/plugins/p1/restore', method: 'POST' },
    { url: '/api/settings/plugins/p1', method: 'DELETE' },
    { url: '/api/settings/mcp-servers/s1/secrets/TOK', method: 'PUT' },
    { url: '/api/settings/mcp-servers/s1/secrets/TOK', method: 'DELETE' },
    { url: '/api/settings/mcp-servers/s1/secrets/TOK/confirm', method: 'POST' },
    { url: '/api/settings/mcp-servers/s1/tool-listing', method: 'POST' },
    { url: '/api/settings/mcp-servers/s1/tool-listings/l1/accept', method: 'POST' },
  ]);
});
