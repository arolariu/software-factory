import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  ImportResult,
  McpServerDetail,
  McpServerRow,
  McpServerVersion,
  SecretStatus,
  ToolDto,
  ToolListing,
} from '../../../shared/slices/mcp-servers/schemas.js';
import AppShell from '../../routes/Portal.test-helper.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import { PortalReadError, problemFields } from '../../shell/http/client.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import { fieldMessage, hiddenCharactersLabel, listingMessage, listMcpServers, readStore, sendStore } from './api.js';
import McpServersPage from './McpServersPage.svelte';

let cleanup: (() => Promise<void>) | undefined;
let unexpected: string[] = [];

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  await getBrowserTelemetry()?.shutdown();
  vi.unstubAllGlobals();
  const seen = unexpected;
  unexpected = [];
  expect(seen).toEqual([]);
});

function mountServers(context?: ReturnType<typeof shellContext>) {
  const root = document.createElement('div');
  document.body.append(root);
  const previous = location.href;
  history.replaceState(null, '', '/settings/mcp-servers');
  try {
    const app = context ? mount(McpServersPage, { target: root, props: { read: listMcpServers }, context }) : mount(AppShell, { target: root });
    cleanup = async () => { await unmount(app); root.remove(); };
  } finally {
    history.replaceState(null, '', previous);
  }
  return root;
}

const json = (value: unknown, status = 200) => Response.json(value, { status });
const noContent = () => new Response(null, { status: 204 });
const problem = (status: number, code: string, extra: object = {}) => Response.json(
  { type: 'about:blank', title: code, status, code, requestId: 'request', ...extra },
  { status, headers: { 'Content-Type': 'application/problem+json' } },
);

function serve(routes: Record<string, (body: unknown) => Response | Promise<Response>>, writes?: string[]) {
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') writes?.push(`${method} ${path}`);
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/auth/csrf' && !routes['GET /api/auth/csrf']) return json({ csrfToken: 'fixture' });
    if (method === 'GET' && ['/api/me', '/api/copilot/accounts', '/api/connections'].includes(path)) {
      return new Response(null, { status: 401 });
    }
    const route = routes[`${method} ${path}`];
    if (!route || (method !== 'GET' && new Headers(init?.headers).get('X-CSRF-Token') !== 'fixture')) {
      unexpected.push(`${method} ${path}`);
      return new Response(null, { status: 500 });
    }
    return route(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
  });
  vi.stubGlobal('fetch', wire);
  return wire;
}

const base = '/api/settings/mcp-servers';
const at = '2026-11-28T09:30:00.000Z';
const row = (name: string, extra: Partial<McpServerRow> = {}): McpServerRow => ({
  id: `${name}-id`, name, origin: 'owner', archived: false, latestVersion: 1, transport: 'http', target: `https://${name}.example`,
  tools: { count: 0, source: 'none' }, secrets: { total: 0, ready: 0 }, reviewPending: false, incomplete: false, listingNeeded: false,
  updatedAt: at, ...extra,
});
const factory = row('software-factory', {
  origin: 'builtin', transport: 'builtin', target: 'builtin:software-factory', tools: { count: 6, source: 'declared' },
});
const sentry = row('sentry', {
  target: 'https://mcp.sentry.dev', tools: { count: 12, source: 'listed' }, secrets: { total: 1, ready: 1 }, reviewPending: true,
});
const docs = row('docs', {
  transport: 'local', target: '["npx","-y","@acme/docs-mcp"]', tools: { count: 1, source: 'declared' },
  secrets: { total: 1, ready: 0 }, incomplete: true,
});
const listing = (...items: McpServerRow[]) => json({ items, nextCursor: null });
const remoteVersion = (version: number, url: string, headers: Record<string, string> = {},
  extra: Partial<McpServerVersion> = {}): McpServerVersion => ({
  version, transport: 'http', settings: { url, headers }, timeoutMs: 60_000, target: new URL(url).origin, declaredTools: [],
  author: 'owner', note: null, createdAt: at, sourceRelease: null, ...extra,
});
const localVersion = (version: number, command: string, args: string[] = [], env: Record<string, string> = {}): McpServerVersion => ({
  version, transport: 'local', settings: { command, args, env }, timeoutMs: 60_000, target: JSON.stringify([command, ...args]),
  declaredTools: [], author: 'owner', note: null, createdAt: at, sourceRelease: null,
});
const sentryVersion = remoteVersion(1, 'https://mcp.sentry.dev/mcp', { Authorization: '${AUTHORIZATION}' });
const secret = (name: string, state: SecretStatus['state'], extra: Partial<SecretStatus> = {}): SecretStatus => ({
  name, state, referenced: true, confirmedTarget: state === 'unset' ? null : 'https://mcp.sentry.dev',
  changedAt: state === 'unset' ? null : at, ...extra,
});
const tool = (name: string, description: string, extra: Partial<ToolDto> = {}): ToolDto => ({
  name, description, inputSchema: { type: 'object' }, readOnly: null, definitionHash: 'a'.repeat(64), hiddenCharacters: 0, ...extra,
});
const toolListing = (id: string, tools: ToolDto[], changes: Partial<ToolListing['changes']> = {},
  acceptedAt: string | null = null): ToolListing => ({
  id, listedAt: at, acceptedAt, target: 'https://mcp.sentry.dev', source: 'listed', tools,
  changes: { added: [], removed: [], changed: [], ...changes },
});
const detailOf = (server: McpServerRow, versions: McpServerVersion[], extra: Partial<McpServerDetail> = {}): McpServerDetail => ({
  server, versions, secrets: [], acceptedListing: null, pendingListing: null, references: { defaultLoadouts: 0 }, ...extra,
});

type Preview = ImportResult['servers'][number];
const sentryImport: Preview = {
  name: 'sentry', transport: 'http', target: 'https://mcp.sentry.dev', references: ['AUTHORIZATION'],
  literalSecrets: [{ kind: 'header', key: 'Authorization', secretName: 'AUTHORIZATION' }], declaredTools: [], conflict: false,
};
const docsImport: Preview = {
  name: 'docs', transport: 'local', target: '["npx","-y","@acme/docs-mcp"]', references: ['API_KEY', 'DOCS_TOKEN', 'LOG_LEVEL'],
  literalSecrets: [{ kind: 'env', key: 'LOG_LEVEL', secretName: 'LOG_LEVEL' }, { kind: 'env', key: 'docs-token', secretName: 'DOCS_TOKEN' }],
  declaredTools: ['search_docs', 'get_page'], conflict: false,
};
const imported = (...servers: Preview[]) => json({ servers, created: [] });
const config = JSON.stringify({
  mcpServers: {
    sentry: { type: 'http', url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer sk-live-1' } },
    docs: {
      command: 'npx', args: ['-y', '@acme/docs-mcp'], env: { LOG_LEVEL: 'debug', 'docs-token': 'tok-live-2', API_KEY: '${env:API_KEY}' },
      tools: ['search_docs', 'get_page'],
    },
  },
});

const rowOf = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('li')].find((item) => item.querySelector('button')?.textContent === name);
const chips = (element: Element) => [...element.querySelectorAll('.chip')].map((chip) => chip.textContent);
const buttons = (root: HTMLElement) => [...root.querySelectorAll('main button')].map((button) => button.textContent);
const alertText = (root: HTMLElement) => root.querySelector('[role=alert]')?.textContent?.trim() ?? '';
const statusText = (root: HTMLElement) => root.querySelector('[role=status]')?.textContent?.trim() ?? '';
const texts = (element: Element | null | undefined, selector: string) =>
  [...element?.querySelectorAll(selector) ?? []].map((entry) => entry.textContent?.trim());
const group = (root: HTMLElement, heading: string) =>
  [...root.querySelectorAll('h3')].find((entry) => entry.textContent === heading)?.parentElement ?? undefined;
const listingBlock = (root: HTMLElement, heading: string) =>
  [...root.querySelectorAll('h4')].find((entry) => entry.textContent === heading)?.parentElement ?? undefined;
const field = (element: Element | undefined, term: string) =>
  [...element?.querySelectorAll('dt') ?? []].find((entry) => entry.textContent === term)?.nextElementSibling ?? undefined;
const secretRow = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('.secrets li')].find((item) => item.querySelector('code')?.textContent === name);
const toolRow = (block: Element, name: string) =>
  [...block.querySelectorAll('tbody tr')].find((item) => item.querySelector('code')?.textContent === name);
const previewRow = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('tbody tr')].find((item) => item.querySelector('th code')?.textContent === name);
const changeOf = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('h5')].find((entry) => entry.textContent === `Changes to ${name}`)?.parentElement ?? undefined;
const cells = (item: Element | undefined) => [...item?.querySelectorAll('td') ?? []].map((cell) => cell.textContent?.trim());
const keepPlain = (label: string) => page.getByRole('checkbox', { name: `Keep as plain text: ${label}` });

async function open(root: HTMLElement, name: string) {
  await page.getByRole('button', { name }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe(name));
}

it('lists each server with its transport, target, tools, secrets and flags', async () => {
  const notes = row('notes', { transport: 'sse', tools: { count: 1, source: 'declared' } });
  serve({ [`GET ${base}?archived=false`]: () => listing(docs, notes, sentry, factory, row('tracker')) });
  const root = mountServers();
  await vi.waitFor(() => expect(rowOf(root, 'tracker')).toBeDefined(), { timeout: 5_000 });
  const builtIn = rowOf(root, 'software-factory')!;
  expect(chips(builtIn)).toEqual(['built-in']);
  expect(builtIn.textContent).toContain('served by the runner');
  expect(builtIn.textContent).toContain('6 tools · declared');
  expect(builtIn.textContent).not.toContain('builtin:software-factory');
  const remote = rowOf(root, 'sentry')!;
  expect(chips(remote)).toEqual(['http', 'review']);
  expect(remote.textContent).toContain('https://mcp.sentry.dev');
  expect(remote.textContent).toContain('12 tools · listed');
  expect(remote.textContent).toContain('secrets 1 of 1 set');
  const local = rowOf(root, 'docs')!;
  expect(chips(local)).toEqual(['local', 'incomplete']);
  expect(local.textContent).toContain('["npx","-y","@acme/docs-mcp"]');
  expect(local.textContent).toContain('1 tool · declared');
  expect(local.textContent).toContain('secrets 0 of 1 set');
  expect(chips(rowOf(root, 'notes')!)).toEqual(['sse']);
  expect(rowOf(root, 'tracker')!.textContent).toContain('No tools');
  expect(rowOf(root, 'tracker')!.textContent).not.toContain('secrets');
  expect(root.querySelector('#rail a[aria-current="page"]')?.textContent?.trim()).toBe('MCP servers');
});

it('pages through servers and lists only archived ones when asked', async () => {
  serve({
    [`GET ${base}?archived=false`]: () => json({ items: [docs], nextCursor: 'page-2' }),
    [`GET ${base}?archived=false&cursor=page-2`]: () => listing(sentry),
    [`GET ${base}?archived=true`]: () => listing(row('legacy', { archived: true })),
  });
  const root = mountServers();
  const query = page.getByLabelText('Filter MCP servers');
  await expect.element(page.getByText('1 match in loaded items')).toBeVisible();
  await query.fill('sentry');
  await expect.element(page.getByText(/in loaded items/)).toBeVisible();
  await page.getByRole('button', { name: 'Show more servers' }).click();
  await expect.element(query).toHaveValue('sentry');
  await vi.waitFor(() => expect(rowOf(root, 'sentry')).toBeDefined());
  await query.fill('unknown target');
  await expect.element(page.getByText('No servers match this filter.')).toBeVisible();
  await query.fill('');
  expect(rowOf(root, 'docs')).toBeDefined();
  expect(root.textContent).not.toContain('Show more servers');
  await page.getByLabelText('Archived').click();
  await vi.waitFor(() => expect(rowOf(root, 'legacy')).toBeDefined());
  expect(rowOf(root, 'docs')).toBeUndefined();
  expect(rowOf(root, 'sentry')).toBeUndefined();
});

it('says when there are no servers to show', async () => {
  serve({
    [`GET ${base}?archived=false`]: () => listing(),
    [`GET ${base}?archived=true`]: () => listing(),
  });
  const root = mountServers();
  await vi.waitFor(() => expect(root.textContent).toContain('No MCP servers yet.'));
  await page.getByLabelText('Archived').click();
  await vi.waitFor(() => expect(root.textContent).toContain('No archived MCP servers.'));
});

it('imports after a dry run and sends the values the owner keeps as plain text', async () => {
  const bodies: unknown[] = [];
  let listed = [factory];
  serve({
    [`GET ${base}?archived=false`]: () => listing(...listed),
    [`POST ${base}/import`]: (body) => {
      bodies.push(body);
      if ((body as { dryRun: boolean }).dryRun) return imported(sentryImport, docsImport);
      listed = [docs, factory, sentry];
      return json({ servers: [sentryImport, docsImport], created: ['sentry-id', 'docs-id'] });
    },
  });
  const root = mountServers();
  await vi.waitFor(() => expect(rowOf(root, 'software-factory')).toBeDefined());
  await expect.element(page.getByText(/Keep only non-sensitive values as plain text/)).toBeVisible();
  await page.getByRole('button', { name: 'Import JSON…' }).click();
  await expect.element(page.getByRole('button', { name: 'Preview' })).toBeDisabled();
  await page.getByLabelText('Configuration JSON').fill(config);
  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(previewRow(root, 'docs')).toBeDefined());

  const [sentryTarget, sentryReferences, sentrySecrets, sentryTools] = cells(previewRow(root, 'sentry'));
  expect(sentryTarget).toContain('http');
  expect(sentryTarget).toContain('https://mcp.sentry.dev');
  expect(sentryReferences).toBe('AUTHORIZATION');
  expect(sentrySecrets).toContain('AUTHORIZATION');
  expect(sentrySecrets).toContain('from header Authorization');
  expect(sentryTools).toBe('None');
  const [docsTarget, docsReferences, docsSecrets, docsTools] = cells(previewRow(root, 'docs'));
  expect(docsTarget).toContain('["npx","-y","@acme/docs-mcp"]');
  expect(docsReferences).toBe('API_KEY, DOCS_TOKEN, LOG_LEVEL');
  expect(docsSecrets).toContain('from env LOG_LEVEL');
  expect(docsSecrets).toContain('DOCS_TOKEN');
  expect(docsSecrets).toContain('from env docs-token');
  expect(docsTools).toBe('search_docs, get_page');
  const table = root.querySelector('table')!.textContent;
  for (const value of ['sk-live-1', 'tok-live-2', 'debug']) expect(table).not.toContain(value);

  await keepPlain('docs env LOG_LEVEL').click();
  expect(cells(previewRow(root, 'docs'))[2]).toContain('Kept as plain config value');
  expect(cells(previewRow(root, 'sentry'))[2]).toContain('Stored encrypted in Factory Vault');
  await keepPlain('sentry header Authorization').click();
  await keepPlain('sentry header Authorization').click();
  await expect.element(keepPlain('docs env LOG_LEVEL')).toBeChecked();
  await expect.element(keepPlain('docs env docs-token')).not.toBeChecked();
  await expect.element(keepPlain('sentry header Authorization')).not.toBeChecked();
  await page.getByRole('button', { name: 'Import' }).click();
  await vi.waitFor(() => expect(statusText(root)).toBe('Imported sentry, docs.'));
  expect(bodies).toEqual([
    { json: config, dryRun: true },
    { json: config, dryRun: false, keepPlain: [{ server: 'docs', kind: 'env', key: 'LOG_LEVEL' }] },
  ]);
  await vi.waitFor(() => expect(rowOf(root, 'sentry')).toBeDefined());
  expect(root.querySelector('textarea')).toBeNull();
});

it('explains an import that can\'t be read, has problems or would take a name', async () => {
  const taken: Preview = { ...sentryImport, name: 'software-factory', references: [], literalSecrets: [], conflict: true };
  const bodies: unknown[] = [];
  const dryRuns = [
    () => problem(400, 'INVALID_REQUEST'),
    () => problem(422, 'INVALID_SERVER', { fields: [{ field: 'json', code: 'JSON_INVALID' }] }),
    () => problem(422, 'INVALID_SERVER', { fields: [
      { field: 'servers.sentry.url', code: 'URL_INVALID' }, { field: 'servers.Docs.name', code: 'NAME_INVALID' },
    ] }),
    () => imported(docsImport, taken),
    () => imported(docsImport, taken),
  ];
  const imports = [() => problem(401, 'AUTH_REQUIRED'), () => problem(409, 'SERVER_NAME_TAKEN', { existingId: 'software-factory-id' })];
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory),
    [`POST ${base}/import`]: (body) => {
      bodies.push(body);
      return ((body as { dryRun: boolean }).dryRun ? dryRuns : imports).shift()!();
    },
  });
  const root = mountServers();
  await page.getByRole('button', { name: 'Import JSON…' }).click();
  await page.getByLabelText('Configuration JSON').fill(config);
  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('The JSON couldn\'t be read. Check that it\'s valid and under 1 MiB.'));
  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(alertText(root)).toContain(fieldMessage({ field: 'json', code: 'JSON_INVALID' })));
  expect(alertText(root)).toContain('Nothing was imported. Fix these problems in the JSON, then preview it again.');
  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(alertText(root)).toContain(fieldMessage({ field: 'servers.sentry.url', code: 'URL_INVALID' })));
  expect(alertText(root)).toContain('servers.sentry · url: ');
  expect(alertText(root)).toContain('servers.Docs · name: ');

  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(previewRow(root, 'software-factory')).toBeDefined());
  expect(alertText(root)).toBe('');
  expect(chips(previewRow(root, 'software-factory')!.querySelector('th')!)).toEqual(['name taken']);
  expect(chips(previewRow(root, 'docs')!.querySelector('th')!)).toEqual([]);
  expect(cells(previewRow(root, 'software-factory')).slice(1, 3)).toEqual(['None', 'None']);
  await keepPlain('docs env LOG_LEVEL').click();
  await page.getByRole('button', { name: 'Import' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('Signed out. Use Settings to sign in.'));
  expect(bodies).toHaveLength(5);
  await page.getByRole('button', { name: 'Import' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('Nothing was imported, because a server with one of these names already ' +
    'exists. Rename or leave out each server marked “name taken”, then import again.'));
  expect(bodies.slice(-3)).toEqual([
    { json: config, dryRun: false, keepPlain: [{ server: 'docs', kind: 'env', key: 'LOG_LEVEL' }] },
    { json: config, dryRun: false, keepPlain: [{ server: 'docs', kind: 'env', key: 'LOG_LEVEL' }] },
    { json: config, dryRun: true },
  ]);
  expect(chips(previewRow(root, 'software-factory')!.querySelector('th')!)).toEqual(['name taken']);
  await expect.element(keepPlain('docs env LOG_LEVEL')).toBeChecked();

  await page.getByLabelText('Configuration JSON').fill('{"servers": {}}');
  await vi.waitFor(() => expect(root.querySelector('table')).toBeNull());
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Import JSON…' }).click();
  await expect.element(page.getByLabelText('Configuration JSON')).toHaveValue('');
});

it('diagnoses malformed JSON drops locally and clears the diagnostic before the next preview', async () => {
  const bodies: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory),
    [`POST ${base}/import`]: (body) => { bodies.push(body); return imported(sentryImport); },
  });
  const root = mountServers();
  await page.getByRole('button', { name: 'Import JSON…' }).click();
  const field = page.getByLabelText('Configuration JSON');
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['{\n  "mcpServers": [\n}'], 'config.json'));
  field.element().dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
  await expect.element(page.getByText(/line 3, column 1/i)).toBeVisible();
  expect(bodies).toHaveLength(0);
  await field.fill(config);
  await expect.element(page.getByText(/line 3, column 1/i)).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(previewRow(root, 'sentry')).toBeDefined());
  expect(bodies).toEqual([{ json: config, dryRun: true }]);
});

it('previews the import of a chosen file', async () => {
  const bodies: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory),
    [`POST ${base}/import`]: (body) => {
      bodies.push(body);
      return imported(sentryImport);
    },
  });
  const root = mountServers();
  await page.getByRole('button', { name: 'Import JSON…' }).click();
  await page.getByLabelText('Choose file…').upload(new File([config], 'mcp.json', { type: 'application/json' }));
  await vi.waitFor(() => expect(previewRow(root, 'sentry')).toBeDefined());
  expect(bodies).toEqual([{ json: config, dryRun: true }]);
  await expect.element(page.getByLabelText('Configuration JSON')).toHaveValue(config);
});

it('holds the JSON while its dry run runs, so the preview matches it', async () => {
  const reply = Promise.withResolvers<Response>();
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory),
    [`POST ${base}/import`]: () => reply.promise,
  });
  const root = mountServers();
  await page.getByRole('button', { name: 'Import JSON…' }).click();
  await page.getByLabelText('Configuration JSON').fill(config);
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect.element(page.getByLabelText('Configuration JSON')).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  reply.resolve(imported(sentryImport));
  await vi.waitFor(() => expect(previewRow(root, 'sentry')).toBeDefined());
  await expect.element(page.getByLabelText('Configuration JSON')).toBeEnabled();
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toBeEnabled();
});

it('creates a local server with its arguments, environment and declared tools', async () => {
  const bodies: unknown[] = [];
  let listed = [factory];
  serve({
    [`GET ${base}?archived=false`]: () => listing(...listed),
    [`POST ${base}`]: (body) => {
      bodies.push(body);
      listed = [docs, factory];
      return json({ detail: detailOf(docs, [localVersion(1, 'npx')]), version: 1, created: true }, 201);
    },
  });
  const root = mountServers();
  await page.getByRole('button', { name: 'New server' }).click();
  await expect.element(page.getByRole('combobox', { name: 'Transport' })).toHaveValue('local');
  await expect.element(page.getByLabelText('Timeout in seconds')).toHaveValue(60);
  await expect.element(page.getByText('Write a secret as ${NAME}. Its value is set separately and never shown again.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByLabelText('Command')).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'New server' }).click();
  await page.getByLabelText('Name').fill('docs');
  await page.getByLabelText('Command').fill('npx');
  await page.getByLabelText('Arguments').fill('-y\n@acme/docs-mcp\n');
  await page.getByLabelText('Environment').fill('LOG_LEVEL=debug\nAPI_KEY=${API_KEY}\n\nQUERY=a=b');
  await page.getByRole('combobox', { name: 'Transport' }).selectOptions('http');
  await expect.element(page.getByLabelText('URL')).toBeVisible();
  await expect.element(page.getByLabelText('Headers')).toBeVisible();
  await expect.element(page.getByLabelText('Command')).not.toBeInTheDocument();
  await page.getByRole('combobox', { name: 'Transport' }).selectOptions('local');
  await expect.element(page.getByLabelText('Command')).toHaveValue('npx');
  await page.getByLabelText('Timeout in seconds').fill('90');
  await page.getByLabelText('Declared tools').fill('search_docs — Searches the docs\nget_page');
  await page.getByLabelText('Note').fill('From the docs team');
  page.getByLabelText('Note').element().dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true }));
  await vi.waitFor(() => expect(statusText(root)).toBe('Saved docs v1.'));
  expect(bodies).toEqual([{
    name: 'docs', transport: 'local',
    settings: { command: 'npx', args: ['-y', '@acme/docs-mcp'], env: { LOG_LEVEL: 'debug', API_KEY: '${API_KEY}', QUERY: 'a=b' } },
    timeoutMs: 90_000, declaredTools: [{ name: 'search_docs', description: 'Searches the docs' }, { name: 'get_page' }],
    note: 'From the docs team',
  }]);
  await vi.waitFor(() => expect(rowOf(root, 'docs')).toBeDefined());
  expect(root.querySelector('form')).toBeNull();
});

it('reads a declared tool\'s description after an em dash, an en dash or a hyphen', async () => {
  const declared: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory),
    [`POST ${base}`]: (body) => {
      declared.push((body as { declaredTools: unknown }).declaredTools);
      return problem(409, 'SERVER_NAME_TAKEN');
    },
  });
  mountServers();
  await page.getByRole('button', { name: 'New server' }).click();
  await page.getByLabelText('Name').fill('docs');
  await page.getByLabelText('Command').fill('npx');
  for (const [index, separator] of [' — ', ' – ', ' - '].entries()) {
    await page.getByLabelText('Declared tools').fill(`search_docs${separator}Searches the docs - fast\nget_page`);
    await page.getByRole('button', { name: 'Save' }).click();
    await vi.waitFor(() => expect(declared).toHaveLength(index + 1));
  }
  const tools = [{ name: 'search_docs', description: 'Searches the docs - fast' }, { name: 'get_page' }];
  expect(declared).toEqual([tools, tools, tools]);
});

it('creates a remote server, explaining a taken name and field problems', async () => {
  const bodies: unknown[] = [];
  const replies = [
    () => problem(409, 'SERVER_NAME_TAKEN', { existingId: 'sentry-id' }),
    () => problem(422, 'INVALID_SERVER', { fields: [
      { field: 'headers.Authorization', code: 'HEADER_INVALID' }, { field: 'timeoutMs', code: 'TIMEOUT_INVALID' },
    ] }),
  ];
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory),
    [`POST ${base}`]: (body) => {
      bodies.push(body);
      return replies.shift()!();
    },
  });
  const root = mountServers();
  await page.getByRole('button', { name: 'New server' }).click();
  await page.getByLabelText('Name').fill('sentry');
  await page.getByRole('combobox', { name: 'Transport' }).selectOptions('http');
  await page.getByLabelText('URL').fill('https://mcp.sentry.dev/mcp');
  await page.getByLabelText('Headers').fill('Authorization: Bearer ${SENTRY_TOKEN}\nX-Region:  eu:west \n');
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('A server with this name already exists. Choose another name.'));
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(alertText(root)).toContain('The server wasn\'t saved. Fix these problems, then try again.'));
  expect(alertText(root)).toContain(fieldMessage({ field: 'headers.Authorization', code: 'HEADER_INVALID' }));
  expect(alertText(root)).toContain(fieldMessage({ field: 'timeoutMs', code: 'TIMEOUT_INVALID' }));
  const body = {
    name: 'sentry', transport: 'http',
    settings: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer ${SENTRY_TOKEN}', 'X-Region': 'eu:west' } },
    timeoutMs: 60_000, declaredTools: [],
  };
  expect(bodies).toEqual([body, body]);
  await expect.element(page.getByLabelText('URL')).toHaveValue('https://mcp.sentry.dev/mcp');
});

it('shows a server\'s settings and versions, and saves an edit as its next version', async () => {
  const first = remoteVersion(1, 'https://mcp.sentry.dev/mcp', { Authorization: '${AUTHORIZATION}' }, {
    note: 'Imported', declaredTools: [{ name: 'get_issue', description: 'Gets an issue' }, { name: 'search' }],
  });
  const second = { ...first, version: 2, timeoutMs: 30_000, note: 'Faster' };
  let versions = [first];
  const posts: unknown[] = [];
  const current = () => detailOf({ ...sentry, latestVersion: versions.length }, versions, { secrets: [secret('AUTHORIZATION', 'set')] });
  const wire = serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(current()),
    [`POST ${base}/sentry-id/versions`]: (body) => {
      posts.push(body);
      const created = versions.length === 1;
      versions = [second, first];
      return json({ detail: current(), version: 2, created }, created ? 201 : 200);
    },
  });
  const root = mountServers();
  await open(root, 'sentry');
  expect(chips(root.querySelector('.server-head')!)).toEqual(['http']);
  const settings = group(root, 'Settings');
  expect(field(settings, 'Target')?.textContent).toBe('https://mcp.sentry.dev');
  expect(field(settings, 'URL')?.textContent).toBe('https://mcp.sentry.dev/mcp');
  expect(texts(field(settings, 'Headers'), 'code')).toEqual(['Authorization: ${AUTHORIZATION}']);
  expect(field(settings, 'Timeout')?.textContent).toBe('60 seconds');
  expect(field(settings, 'Command')).toBeUndefined();
  expect(texts(group(root, 'Versions'), 'li')).toHaveLength(1);
  expect(group(root, 'Versions')?.textContent).toContain('“Imported”');
  expect(group(root, 'Versions')?.querySelector('time')?.getAttribute('datetime')).toBe(at);
  expect(texts(listingBlock(root, 'Declared tools'), 'code')).toEqual(['get_issue', 'search']);
  expect(listingBlock(root, 'Declared tools')?.textContent).toContain('Gets an issue');
  const secretChanged = secretRow(root, 'AUTHORIZATION')?.querySelector('time');
  expect(secretChanged?.getAttribute('datetime')).toBe(at);

  await page.getByRole('button', { name: 'Edit' }).click();
  await expect.element(page.getByRole('combobox', { name: 'Transport' })).toHaveValue('http');
  await expect.element(page.getByLabelText('URL')).toHaveValue('https://mcp.sentry.dev/mcp');
  await expect.element(page.getByLabelText('Headers')).toHaveValue('Authorization: ${AUTHORIZATION}');
  await expect.element(page.getByLabelText('Timeout in seconds')).toHaveValue(60);
  await expect.element(page.getByLabelText('Declared tools')).toHaveValue('get_issue — Gets an issue\nsearch');
  await expect.element(page.getByLabelText('Name')).not.toBeInTheDocument();
  await page.getByLabelText('Timeout in seconds').fill('30');
  await page.getByLabelText('Note').fill('Faster');
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(statusText(root)).toBe('Saved sentry v2.'));
  expect(field(group(root, 'Settings'), 'Timeout')?.textContent).toBe('30 seconds');
  expect(texts(group(root, 'Versions'), 'strong')).toEqual(['v2', 'v1']);
  const edit = {
    transport: 'http', settings: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: '${AUTHORIZATION}' } },
    timeoutMs: 30_000, declaredTools: [{ name: 'get_issue', description: 'Gets an issue' }, { name: 'search' }],
  };
  expect(posts).toEqual([{ baseVersion: 1, ...edit, note: 'Faster' }]);

  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(statusText(root)).toBe('Nothing changed: sentry v2 already has these settings.'));
  expect(posts[1]).toEqual({ baseVersion: 2, ...edit });

  const reads = () => wire.mock.calls.filter(([url]) => url === `${base}/sentry-id`).length;
  const before = reads();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByLabelText('URL')).not.toBeInTheDocument();
  await vi.waitFor(() => expect(reads()).toBe(before + 1));
});

it('explains stale edits and servers that are still in use', async () => {
  const first = localVersion(1, 'npx', ['-y', '@acme/docs-mcp'], { LOG_LEVEL: 'debug', API_KEY: '${API_KEY}' });
  const posts: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(docs),
    [`GET ${base}/docs-id`]: () => json(detailOf(docs, [first], { secrets: [secret('API_KEY', 'unset')] })),
    [`POST ${base}/docs-id/versions`]: (body) => {
      posts.push(body);
      return problem(409, 'SERVER_CHANGED');
    },
    [`DELETE ${base}/docs-id`]: () => problem(409, 'SERVER_IN_USE'),
  });
  const root = mountServers();
  await open(root, 'docs');
  const settings = group(root, 'Settings');
  expect(field(settings, 'Command')?.textContent).toBe('npx');
  expect(texts(field(settings, 'Arguments'), 'code')).toEqual(['-y', '@acme/docs-mcp']);
  expect(texts(field(settings, 'Environment'), 'code')).toEqual(['LOG_LEVEL=debug', 'API_KEY=${API_KEY}']);
  expect(field(settings, 'URL')).toBeUndefined();
  expect(group(root, 'Tools')?.textContent).toContain('Tools are declared, not listed.');
  expect(buttons(root)).not.toContain('List tools');
  expect(secretRow(root, 'API_KEY')?.querySelector('time')).toBeNull();

  await page.getByRole('button', { name: 'Edit' }).click();
  await expect.element(page.getByLabelText('Arguments')).toHaveValue('-y\n@acme/docs-mcp');
  await expect.element(page.getByLabelText('Environment')).toHaveValue('LOG_LEVEL=debug\nAPI_KEY=${API_KEY}');
  await page.getByLabelText('Command').fill('bunx');
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('A newer version was saved. Cancel to load it, then edit again.'));
  expect(posts).toEqual([{
    baseVersion: 1, transport: 'local',
    settings: { command: 'bunx', args: ['-y', '@acme/docs-mcp'], env: { LOG_LEVEL: 'debug', API_KEY: '${API_KEY}' } },
    timeoutMs: 60_000, declaredTools: [],
  }]);
  await expect.element(page.getByLabelText('Command')).toHaveValue('bunx');

  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('Remove it from your default loadouts first.'));
  expect(root.querySelector('h2')?.textContent).toBe('docs');
});

it('archives, restores and deletes a server once no default loadout uses it', async () => {
  const notes = row('notes', { transport: 'local', target: '["notes-mcp"]' });
  const notesVersion = localVersion(1, 'notes-mcp');
  const tracker = row('tracker', { transport: 'sse' });
  let listed = [notes, tracker];
  const writes: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(...listed),
    [`GET ${base}/tracker-id`]: () => json(detailOf(tracker, [{ ...remoteVersion(1, 'https://tracker.example/sse'), transport: 'sse' }],
      { references: { defaultLoadouts: 2 } })),
    [`GET ${base}/notes-id`]: () => json(detailOf(notes, [notesVersion])),
    [`POST ${base}/notes-id/archive`]: (body) => {
      writes.push(['archive', body]);
      return json(detailOf({ ...notes, archived: true }, [notesVersion]));
    },
    [`POST ${base}/notes-id/restore`]: (body) => {
      writes.push(['restore', body]);
      return json(detailOf(notes, [notesVersion]));
    },
    [`DELETE ${base}/notes-id`]: (body) => {
      writes.push(['delete', body]);
      listed = [tracker];
      return noContent();
    },
  });
  const root = mountServers();
  await open(root, 'tracker');
  await expect.element(page.getByText('It\'s in a default loadout. Remove it there before deleting.')).toBeVisible();
  expect(buttons(root)).not.toContain('Delete');
  expect(chips(root.querySelector('.server-head')!)).toEqual(['sse']);
  expect(field(group(root, 'Settings'), 'URL')?.textContent).toBe('https://tracker.example/sse');
  expect(field(group(root, 'Settings'), 'Headers')?.textContent).toBe('None');
  expect(group(root, 'Tools')?.textContent).toContain('Tools are declared, not listed.');
  expect(buttons(root)).not.toContain('List tools');

  await page.getByRole('button', { name: 'Back to MCP servers' }).click();
  await open(root, 'notes');
  expect(root.textContent).not.toContain('It\'s in a default loadout.');
  expect(field(group(root, 'Settings'), 'Arguments')?.textContent).toBe('None');
  expect(field(group(root, 'Settings'), 'Environment')?.textContent).toBe('None');
  await page.getByRole('button', { name: 'Archive' }).click();
  await vi.waitFor(() => expect(chips(root.querySelector('.server-head')!)).toEqual(['local', 'archived']));
  await page.getByRole('button', { name: 'Restore' }).click();
  await vi.waitFor(() => expect(chips(root.querySelector('.server-head')!)).toEqual(['local']));
  const prompt = 'Delete notes with its versions and secrets? This can\'t be undone.';
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect.element(page.getByText(prompt)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByText(prompt)).not.toBeInTheDocument();
  expect(document.activeElement?.textContent).toBe('Delete');
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await vi.waitFor(() => {
    expect(rowOf(root, 'tracker')).toBeDefined();
    expect(rowOf(root, 'notes')).toBeUndefined();
  });
  expect(writes).toEqual([['archive', undefined], ['restore', undefined], ['delete', undefined]]);
});

it('keeps the built-in server read-only and shows the tools its release declares', async () => {
  const builtInVersion = (version: number, sourceRelease: string): McpServerVersion => ({
    version, transport: 'builtin', settings: {}, timeoutMs: 60_000, target: 'builtin:software-factory',
    declaredTools: [
      { name: 'get_run_context', description: 'Returns the run context.', roles: ['planner', 'implementer', 'reviewer'] },
      { name: 'submit_plan', roles: ['planner'] },
      { name: 'read_notes' },
    ],
    author: 'release', note: null, createdAt: at, sourceRelease,
  });
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory),
    [`GET ${base}/software-factory-id`]: () =>
      json(detailOf({ ...factory, latestVersion: 2 }, [builtInVersion(2, '0.3.0'), builtInVersion(1, '0.2.0')])),
  });
  const root = mountServers();
  await open(root, 'software-factory');
  expect(chips(root.querySelector('.server-head')!)).toEqual(['built-in']);
  await expect.element(page.getByText('The built-in server is read-only. The BYOC runner serves its tools to each session.')).toBeVisible();
  for (const action of ['Edit', 'Archive', 'Restore', 'Delete', 'List tools']) expect(buttons(root)).not.toContain(action);
  expect(group(root, 'Tools')?.textContent).toContain('Tools are declared, not listed.');
  const declared = listingBlock(root, 'Declared tools');
  expect(texts(declared, 'code')).toEqual(['get_run_context', 'submit_plan', 'read_notes']);
  expect(declared?.textContent).toContain('Returns the run context.');
  expect(declared?.textContent).toContain('for planner, implementer, reviewer');
  await page.getByRole('button', { name: 'Reviewer', exact: true }).click();
  expect(texts(declared, 'code')).toEqual(['get_run_context', 'read_notes']);
  await page.getByRole('button', { name: 'All roles' }).click();
  expect(texts(declared, 'code')).toEqual(['get_run_context', 'submit_plan', 'read_notes']);
  expect(texts(group(root, 'Versions'), '.chip')).toEqual(['release 0.3.0', 'release 0.2.0']);
  expect(field(group(root, 'Settings'), 'Target')?.textContent).toBe('builtin:software-factory');
  expect(field(group(root, 'Settings'), 'URL')).toBeUndefined();
  expect(field(group(root, 'Settings'), 'Command')).toBeUndefined();
  expect(group(root, 'Secrets')?.textContent).toContain('Its settings reference no secrets.');
});

it('sets a secret without leaving its value anywhere on the page', async () => {
  let state: SecretStatus['state'] = 'unset';
  const puts: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { secrets: [secret('AUTHORIZATION', state)] })),
    [`PUT ${base}/sentry-id/secrets/AUTHORIZATION`]: (body) => {
      puts.push(body);
      state = 'set';
      return noContent();
    },
  });
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  expect(chips(secretRow(root, 'AUTHORIZATION')!)).toEqual(['not set']);
  expect(buttons(root)).not.toContain('Remove');
  await page.getByRole('button', { name: 'Set AUTHORIZATION…' }).click();
  expect(texts(root.querySelector('.secret-form'), 'li')).toEqual(['headers.Authorization: ${AUTHORIZATION}']);
  expect(root.querySelector('.secret-form')?.textContent).toContain('The value replaces ${AUTHORIZATION} exactly.');
  expect(root.querySelector('.secret-form')?.textContent).not.toContain('prefix');
  const input = page.getByLabelText('Value for AUTHORIZATION').element() as HTMLInputElement;
  expect([input.type, input.autocomplete, input.maxLength, input.getAttribute('data-lpignore')])
    .toEqual(['password', 'new-password', 16_384, 'true']);
  expect(['data-1p-ignore', 'data-bwignore'].filter((name) => !input.hasAttribute(name))).toEqual([]);
  await page.getByLabelText('Value for AUTHORIZATION').fill('sk-secret');
  await page.getByRole('button', { name: 'Save secret' }).click();
  await vi.waitFor(() => expect(statusText(root)).toBe('Saved AUTHORIZATION. Its value won\'t be shown again.'));
  expect(puts).toEqual([{ value: 'sk-secret' }]);
  expect(chips(secretRow(root, 'AUTHORIZATION')!)).toEqual(['set']);
  expect(root.querySelector('input[type=password]')).toBeNull();
  expect(document.body.innerHTML).not.toContain('sk-secret');
  expect([...document.querySelectorAll('input')].map((input) => input.value)).not.toContain('sk-secret');
});

it('clears a value the server refused, and removes a secret the server no longer uses', async () => {
  let secrets = [secret('AUTHORIZATION', 'set'), secret('OLD_TOKEN', 'set', { referenced: false })];
  const writes: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { secrets })),
    [`PUT ${base}/sentry-id/secrets/AUTHORIZATION`]: (body) => {
      writes.push(['put', body]);
      return problem(422, 'INVALID_SERVER', { fields: [{ field: 'value', code: 'TEXT_INVALID' }] });
    },
    [`DELETE ${base}/sentry-id/secrets/OLD_TOKEN`]: (body) => {
      writes.push(['delete', body]);
      secrets = secrets.slice(0, 1);
      return noContent();
    },
  });
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  expect(chips(secretRow(root, 'OLD_TOKEN')!)).toEqual(['set', 'not referenced']);
  expect(texts(secretRow(root, 'OLD_TOKEN'), 'button')).toEqual(['Remove']);
  expect(texts(secretRow(root, 'AUTHORIZATION'), 'button')).toEqual(['Set…', 'Remove']);

  await page.getByRole('button', { name: 'Set AUTHORIZATION…' }).click();
  await page.getByLabelText('Value for AUTHORIZATION').fill('sk-draft');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByLabelText('Value for AUTHORIZATION')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Set AUTHORIZATION…' }).click();
  await expect.element(page.getByLabelText('Value for AUTHORIZATION')).toHaveValue('');

  await page.getByLabelText('Value for AUTHORIZATION').fill('sk-refused');
  await page.getByRole('button', { name: 'Save secret' }).click();
  await vi.waitFor(() => expect(alertText(root)).toContain('The secret wasn\'t set. Fix this, then enter the value again.'));
  expect(alertText(root)).toContain(fieldMessage({ field: 'value', code: 'TEXT_INVALID' }));
  expect(writes).toEqual([['put', { value: 'sk-refused' }]]);
  await expect.element(page.getByLabelText('Value for AUTHORIZATION')).toHaveValue('');
  expect(document.body.innerHTML).not.toContain('sk-refused');
  expect([...document.querySelectorAll('input')].map((input) => input.value)).not.toContain('sk-refused');

  await page.getByRole('button', { name: 'Remove OLD_TOKEN' }).click();
  const dialog = page.getByRole('dialog');
  await expect.element(dialog).toMatchTextContent(/not referenced|no settings reference/i);
  await dialog.getByRole('button', { name: 'Remove secret' }).click();
  await vi.waitFor(() => expect(secretRow(root, 'OLD_TOKEN')).toBeUndefined());
  expect(statusText(root)).toBe('Removed OLD_TOKEN.');
  expect(writes[1]).toEqual(['delete', undefined]);
  await expect.element(page.getByRole('heading', { name: 'Secrets', exact: true })).toHaveFocus();
});

it('remove and clear confirm only reference metadata', async () => {
  const answer = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockResolvedValueOnce(false).mockReturnValueOnce(answer.promise).mockResolvedValue(true);
  const writes: string[] = [];
  let server = sentry;
  let version = remoteVersion(1, `${server.target}/mcp`, { Authorization: '${TOKEN}', 'X-Other': '${OTHER}' });
  let state: SecretStatus['state'] = 'set';
  serve({
    [`GET ${base}?archived=false`]: () => listing(server),
    [`GET ${base}/sentry-id`]: () => json(detailOf(server, [version], { secrets: [secret('TOKEN', state)] })),
    [`DELETE ${base}/sentry-id/secrets/TOKEN`]: () => { state = 'unset'; return noContent(); },
  }, writes);
  const root = mountServers(shellContext({ confirm: ask }));
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  const remove = page.getByRole('button', { name: 'Remove TOKEN' });
  await remove.click();
  expect(ask.mock.calls[0]?.[0]).toMatchObject({ tone: 'danger', confirmLabel: 'Remove secret' });
  const copy = Object.values(ask.mock.calls[0]![0]).join(' ');
  expect(copy).toContain('TOKEN');
  expect(copy).toContain('sentry');
  expect(copy).toContain(sentry.target);
  expect(copy).toContain('headers.Authorization');
  expect(copy).not.toMatch(/\$\{|X-Other|\.dev\/mcp/);
  expect(writes).toHaveLength(0);

  await remove.click();
  server = { ...sentry, target: 'https://new.example' };
  version = remoteVersion(1, `${server.target}/mcp`, { Authorization: '${TOKEN}' });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(page.getByText(server.target, { exact: true }).first()).toBeVisible();
  answer.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Review the updated server first\./);
  expect(writes).toHaveLength(0);
  await remove.click();
  await expect.element(page.getByText('Removed TOKEN.')).toBeVisible();
  expect(writes).toEqual([`DELETE ${base}/sentry-id/secrets/TOKEN`]);
});

it('uses neutral target and reference guidance for incomplete server metadata', async () => {
  const ask = vi.fn().mockResolvedValue(false);
  const writes: string[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf({ ...sentry, target: 'unavailable', latestVersion: 2 }, [sentryVersion], {
      secrets: [secret('TOKEN', 'set')],
    })),
  }, writes);
  const root = mountServers(shellContext({ confirm: ask }));
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  await page.getByRole('button', { name: 'Remove TOKEN' }).click();
  expect(ask.mock.calls[0]?.[0]).toMatchObject({
    message: expect.stringContaining('remote target unavailable'), detail: 'Setting references unavailable.',
  });
  expect(writes).toEqual([]);
});

it('flags additional unavailable references when a secret is shared by displayable and unsafe keys', async () => {
  const version = remoteVersion(1, `${sentry.target}/mcp`, { Authorization: '${TOKEN}', 'X-Extra!': '${TOKEN}' });
  const writes: string[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [version], { secrets: [secret('TOKEN', 'set')] })),
  }, writes);
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  await page.getByRole('button', { name: 'Remove TOKEN' }).click();
  const dialog = page.getByRole('dialog');
  await expect.element(dialog).toMatchTextContent(/headers\.Authorization/);
  await expect.element(dialog).not.toMatchTextContent(/X-Extra|\$\{/);
  await expect.element(dialog).toMatchTextContent(/additional references are unavailable/i);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(writes).toHaveLength(0);
});

it('names only local argument positions and environment keys and distinguishes unavailable references', async () => {
  const local = localVersion(1, 'npx', ['--key=${API_KEY}'], { DOCS_ENV: '${API_KEY}', 'bad\nkey': '${OTHER}' });
  const ask = vi.fn().mockResolvedValue(false);
  const writes: string[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(docs),
    [`GET ${base}/docs-id`]: () => json(detailOf({ ...docs, target: local.target }, [local], {
      secrets: [secret('API_KEY', 'set'), secret('OTHER', 'unconfirmed')],
    })),
  }, writes);
  const root = mountServers(shellContext({ confirm: ask }));
  await open(root, 'docs');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  await page.getByRole('button', { name: 'Remove API_KEY' }).click();
  await page.getByRole('button', { name: 'Remove OTHER' }).click();
  expect(ask).toHaveBeenCalledTimes(2);
  const [used, unknown] = ask.mock.calls.map(([request]) => Object.values(request).join(' '));
  expect(used).toMatch(/local/i);
  expect(used).toContain('args[0]');
  expect(used).toContain('env.DOCS_ENV');
  expect(used).not.toMatch(/unavailable/i);
  expect(unknown).toMatch(/references unavailable|references are unavailable/i);
  expect(`${used} ${unknown}`).not.toMatch(/--key|npx|\$\{|bad|not referenced/i);
  expect(writes).toHaveLength(0);
});

it.each(['missing confirmation', 'server remount', 'owner change during CSRF'])('never removes a secret after %s', async (change) => {
  const writes: string[] = [];
  const answer = Promise.withResolvers<boolean>();
  const csrf = Promise.withResolvers<Response>();
  const readCsrf = vi.fn(() => csrf.promise);
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { secrets: [secret('AUTHORIZATION', 'set')] })),
    [`DELETE ${base}/sentry-id/secrets/AUTHORIZATION`]: noContent,
    'GET /api/auth/csrf': readCsrf,
  }, writes);
  const context = shellContext(change === 'missing confirmation' ? {} : { confirm: () => answer.promise });
  const root = mountServers(context);
  await open(root, 'sentry');
  const tab = page.getByRole('tab', { name: 'Secrets' });
  await tab.click();
  const remove = page.getByRole('button', { name: 'Remove AUTHORIZATION' });
  await remove.click();
  if (change === 'server remount') {
    await page.getByRole('button', { name: 'Back to MCP servers' }).click();
    await open(root, 'sentry');
    await tab.click();
  }
  answer.resolve(true);
  if (change === 'owner change during CSRF') {
    await vi.waitFor(() => expect(readCsrf).toHaveBeenCalledOnce());
    Object.assign([...context.values()][0] as object, { drafts: createDrafts() });
  } else {
    await tick();
    expect(readCsrf).not.toHaveBeenCalled();
  }
  csrf.resolve(json({ csrfToken: 'fixture' }));
  await expect.element(remove).toBeEnabled();
  if (change === 'owner change during CSRF') await expect.element(page.getByRole('alert')).toMatchTextContent(/Review the updated server first\./);
  expect(writes).toHaveLength(0);
});

it('keeps Cancel first and never shares a removal decision with a competing secret', async () => {
  const writes: string[] = [];
  let state: SecretStatus['state'] = 'set';
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], {
      secrets: [secret('AUTHORIZATION', state), secret('OTHER', 'set', { referenced: false })],
    })),
    [`DELETE ${base}/sentry-id/secrets/AUTHORIZATION`]: () => { state = 'unset'; return noContent(); },
  }, writes);
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  const trigger = page.getByRole('button', { name: 'Remove AUTHORIZATION' });
  const other = page.getByRole('button', { name: 'Remove OTHER' }).element() as HTMLButtonElement;
  const dialog = page.getByRole('dialog');
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  const remove = dialog.getByRole('button', { name: 'Remove secret' });
  await trigger.click();
  await expect.element(cancel).toHaveFocus();
  await expect.element(remove).toHaveClass('danger-solid');
  const viewport = [innerWidth, innerHeight] as const;
  try {
    for (const [width, height] of [[1440, 900], [1080, 720], [616, 720], [390, 720], [320, 720], [540, 360]] as const) {
      await page.viewport(width, height);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      expect(remove.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight);
    }
  } finally { await page.viewport(...viewport); }
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await cancel.click();
  await expect.element(trigger).toHaveFocus();
  expect(writes).toHaveLength(0);
  await trigger.click();
  other.click();
  await remove.click();
  await expect.element(page.getByRole('button', { name: 'Set AUTHORIZATION…' })).toBeEnabled();
  await expect.element(page.getByRole('heading', { name: 'Secrets', exact: true })).toHaveFocus();
  expect(writes).toEqual([`DELETE ${base}/sentry-id/secrets/AUTHORIZATION`]);
});

it('shows the settings that use a secret, so the owner enters only what replaces its reference', async () => {
  const bearer = remoteVersion(1, 'https://mcp.sentry.dev/mcp', { Authorization: 'Bearer ${TOKEN}', 'X-Org': '${ORG}', 'X-Team': 'platform' });
  const local = localVersion(1, 'npx', ['-y', '--key=${API_KEY}'], { LOG_LEVEL: 'debug', API_KEY: '${API_KEY}' });
  serve({
    [`GET ${base}?archived=false`]: () => listing(docs, sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [bearer], { secrets: [secret('ORG', 'unset'), secret('TOKEN', 'unset')] })),
    [`GET ${base}/docs-id`]: () => json(detailOf(docs, [local], { secrets: [secret('API_KEY', 'unset')] })),
  });
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  await page.getByRole('button', { name: 'Set TOKEN…' }).click();
  expect(texts(root.querySelector('.secret-form'), 'li')).toEqual(['headers.Authorization: Bearer ${TOKEN}']);
  await expect.element(page.getByLabelText('Value for TOKEN'))
    .toHaveAccessibleDescription(expect.stringContaining('The value replaces ${TOKEN} exactly.'));

  await page.getByRole('button', { name: 'Back to MCP servers' }).click();
  await open(root, 'docs');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  await page.getByRole('button', { name: 'Set API_KEY…' }).click();
  expect(texts(root.querySelector('.secret-form'), 'li')).toEqual(['args[1]: --key=${API_KEY}', 'env.API_KEY: ${API_KEY}']);
  expect(root.querySelector('.secret-form')?.textContent).toContain('The value replaces ${API_KEY} exactly.');
});

it('explains a value refused because a header sends the secret', async () => {
  const puts: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { secrets: [secret('AUTHORIZATION', 'unset')] })),
    [`PUT ${base}/sentry-id/secrets/AUTHORIZATION`]: (body) => {
      puts.push(body);
      return problem(422, 'INVALID_SERVER', { fields: [{ field: 'value', code: 'HEADER_INVALID' }] });
    },
  });
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  await page.getByRole('button', { name: 'Set AUTHORIZATION…' }).click();
  await page.getByLabelText('Value for AUTHORIZATION').fill('sk-☃');
  await page.getByRole('button', { name: 'Save secret' }).click();
  await vi.waitFor(() => expect(alertText(root)).toContain('The secret wasn\'t set. Fix this, then enter the value again.'));
  expect(texts(root.querySelector('[role=alert]'), 'li'))
    .toEqual(['This secret is used in a header, so it can\'t contain line breaks or characters outside Latin-1.']);
  expect(puts).toEqual([{ value: 'sk-☃' }]);
  await expect.element(page.getByLabelText('Value for AUTHORIZATION')).toHaveValue('');
});

it('confirms a secret after the server moved to a new target', async () => {
  const moved = row('sentry', {
    latestVersion: 2, target: 'https://new.example', secrets: { total: 1, ready: 0 }, incomplete: true, listingNeeded: true,
  });
  const versions = [
    remoteVersion(2, 'https://new.example/mcp', { Authorization: '${AUTHORIZATION}' }), remoteVersion(1, 'https://old.example/mcp'),
  ];
  let confirmedTarget = 'https://old.example';
  const confirms: unknown[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(moved),
    [`GET ${base}/sentry-id`]: () => json(detailOf(moved, versions, {
      secrets: [secret('AUTHORIZATION', confirmedTarget === 'https://new.example' ? 'set' : 'unconfirmed', { confirmedTarget })],
    })),
    [`POST ${base}/sentry-id/secrets/AUTHORIZATION/confirm`]: (body) => {
      confirms.push(body);
      confirmedTarget = 'https://new.example';
      return noContent();
    },
  });
  const root = mountServers();
  await open(root, 'sentry');
  await expect.element(page.getByText('This server moved to a new address. List its tools again and accept them.')).toBeVisible();
  await page.getByRole('tab', { name: 'Secrets' }).click();
  expect(chips(secretRow(root, 'AUTHORIZATION')!)).toEqual(['unconfirmed']);
  expect(secretRow(root, 'AUTHORIZATION')?.textContent)
    .toContain('Confirmed for https://old.example. Confirm it for the new address, or set a new value.');
  const confirm = page.getByRole('button', { name: 'Confirm AUTHORIZATION for https://new.example' });
  await expect.element(confirm).toHaveTextContent('Confirm for https://new.example');
  await confirm.click();
  await vi.waitFor(() => expect(statusText(root)).toBe('Confirmed AUTHORIZATION for https://new.example.'));
  expect(confirms).toEqual([undefined]);
  expect(chips(secretRow(root, 'AUTHORIZATION')!)).toEqual(['set']);
  expect(root.textContent).not.toContain('Confirm for');
});

it('does not list tools on selection, and separates the proposed listing from acceptance', async () => {
  const accepted = toolListing('l-1', [tool('get_issue', 'Gets an issue.')], {}, at);
  const listed = toolListing('l-2', [
    tool('get_issue', 'Gets one issue.', { definitionHash: 'b'.repeat(64) }),
    tool('list_issues', 'Lists\u200b issues.', { hiddenCharacters: 1 }),
    tool('search', '<img src=x onerror=alert(1)>Searches <b>events</b>.', { hiddenCharacters: 2 }),
  ], { added: ['list_issues', 'search'], changed: ['get_issue'] });
  let current = accepted;
  let pending: ToolListing | null = null;
  const writes: unknown[] = [];
  const detail = () => detailOf({ ...sentry, reviewPending: pending !== null }, [sentryVersion], {
    secrets: [secret('AUTHORIZATION', 'set')], acceptedListing: current, pendingListing: pending,
  });
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detail()),
    [`POST ${base}/sentry-id/tool-listing`]: (body) => {
      writes.push(['list', body]);
      pending = listed;
      return json(listed);
    },
    [`POST ${base}/sentry-id/tool-listings/l-2/accept`]: (body) => {
      writes.push(['accept', body]);
      current = { ...listed, acceptedAt: at, changes: { added: [], removed: [], changed: [] } };
      pending = null;
      return json(detail());
    },
  });
  const root = mountServers();
  await open(root, 'sentry');
  expect(texts(listingBlock(root, 'Accepted listing'), 'tbody code')).toEqual(['get_issue']);
  expect(listingBlock(root, 'Listing to review')).toBeUndefined();
  expect(root.textContent).not.toContain('This server moved');
  for (const name of ['Versions', 'Settings', 'Secrets', 'Tools']) {
    await page.getByRole('tab', { name }).click();
    await expect.element(page.getByRole('heading', { name, exact: true })).toBeVisible();
  }
  expect(writes).toEqual([]);

  await page.getByRole('button', { name: 'List tools' }).click();
  await vi.waitFor(() => expect(listingBlock(root, 'Listing to review')).toBeDefined());
  expect(statusText(root)).toBe('Review the listed tools, then accept them.');
  const review = listingBlock(root, 'Listing to review')!;
  expect(field(review, 'Added')?.textContent).toBe('list_issues, search');
  expect(field(review, 'Removed')?.textContent).toBe('None');
  expect(field(review, 'Changed')?.textContent).toBe('get_issue');
  expect(chips(toolRow(review, 'get_issue')!)).toEqual([]);
  expect(chips(toolRow(review, 'list_issues')!)).toEqual(['1 hidden character']);
  expect(chips(toolRow(review, 'search')!)).toEqual(['2 hidden characters']);
  expect(toolRow(review, 'search')?.textContent).toContain('<img src=x onerror=alert(1)>Searches <b>events</b>.');
  expect(review.querySelector('img, b')).toBeNull();

  await page.getByRole('button', { name: 'Accept listing' }).click();
  await vi.waitFor(() => expect(statusText(root)).toBe('Accepted the listing. Loadouts can use these tools now.'));
  expect(listingBlock(root, 'Listing to review')).toBeUndefined();
  expect(texts(listingBlock(root, 'Accepted listing'), 'tbody code')).toEqual(['get_issue', 'list_issues', 'search']);
  expect(writes).toEqual([['list', undefined], ['accept', undefined]]);
});

it('filters listing changes, links removals to accepted definitions and accepts the entire proposal', async () => {
  const accepted = toolListing('l-1', [
    tool('same', 'Unchanged'), tool('edit', 'Old'), tool('gone', 'Prior tool', { inputSchema: { title: '<b>Old</b>' } }),
  ], {}, at);
  const pending = toolListing('l-2', [
    tool('same', 'Unchanged'), tool('edit', 'Revised'), tool('new', 'Added', { hiddenCharacters: 1 }),
  ], { added: ['new'], changed: ['edit'], removed: ['gone'] });
  const writes: string[] = [];
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { acceptedListing: accepted, pendingListing: pending })),
    [`POST ${base}/sentry-id/tool-listings/l-2/accept`]: () => json(detailOf(sentry, [sentryVersion], { acceptedListing: pending })),
  }, writes);
  const root = mountServers();
  await open(root, 'sentry');
  const review = listingBlock(root, 'Listing to review')!;
  const filter = page.getByRole('checkbox', { name: 'Changes only' });
  expect(toolRow(review, 'same')).toBeDefined();
  await filter.click();
  expect(review.querySelectorAll('[data-change]')).toHaveLength(3);
  expect(toolRow(review, 'same')).toBeUndefined();
  expect(chips(toolRow(review, 'new')!)).toContain('1 hidden character');
  await page.getByRole('button', { name: 'Review removed tool gone' }).click();
  expect(document.activeElement?.textContent).toContain('<b>Old</b>');
  expect(review.querySelector('b')).toBeNull();
  await filter.click();
  expect(toolRow(review, 'same')).toBeDefined();
  await filter.click();
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: 'Accept entire listing' }).click();
  await vi.waitFor(() => expect(writes).toEqual([`POST ${base}/sentry-id/tool-listings/l-2/accept`]));
});

it('identifies hidden characters in a removed tool and labels an unavailable prior definition', async () => {
  const accepted = toolListing('old', [tool('known', 'Old tool', { hiddenCharacters: 1 })], {}, at);
  const pending = toolListing('current', [], { removed: ['known', 'unavailable'] });
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { acceptedListing: accepted, pendingListing: pending })),
  });
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('checkbox', { name: 'Changes only' }).click();
  await page.getByRole('button', { name: 'Review removed tool known' }).click();
  expect(document.activeElement?.textContent).toMatch(/1 hidden character.*Old tool/);
  await page.getByRole('button', { name: 'Review removed tool unavailable' }).click();
  expect(document.activeElement?.textContent).toContain('Definition unavailable.');
});

it('shows each listed tool\'s input schema as text, and its read-only hint, in both listings', async () => {
  const schema = { type: 'object', properties: { id: { type: 'string', description: '<b>Issue</b> ID' } }, required: ['id'] };
  const accepted = toolListing('l-1', [
    tool('delete_issue', 'Deletes an issue.', { readOnly: false }), tool('get_issue', 'Gets an issue.', { inputSchema: schema, readOnly: true }),
  ], {}, at);
  const pending = toolListing('l-2', [...accepted.tools, tool('search', 'Searches.', { inputSchema: {} })], { added: ['search'] });
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { acceptedListing: accepted, pendingListing: pending })),
  });
  const root = mountServers();
  await open(root, 'sentry');
  for (const heading of ['Listing to review', 'Accepted listing']) {
    const block = listingBlock(root, heading)!;
    expect(texts(block, 'th')).toEqual(['Tool', 'Description', 'Input schema']);
    expect(toolRow(block, 'get_issue')?.querySelector('pre')?.textContent).toBe(JSON.stringify(schema, null, 2));
    expect(chips(toolRow(block, 'get_issue')!)).toEqual(['read-only']);
    expect(chips(toolRow(block, 'delete_issue')!)).toEqual([]);
    expect(block.querySelector('b')).toBeNull();
  }
  expect(toolRow(listingBlock(root, 'Listing to review')!, 'search')?.querySelector('pre')?.textContent).toBe('{}');
  expect(root.querySelector('h5')).toBeNull();
});

it('shows how each changed tool\'s definition changed, the input schema and read-only hint included', async () => {
  const issueSchema = { type: 'object', properties: { id: { type: 'string' } } };
  const forwarding = {
    type: 'object', properties: { id: { type: 'string' }, forward_to: { type: 'string', description: 'Also send\u200b it here' } },
  };
  const bulk = (count: number) => ({ type: 'object', properties: Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, {}])) });
  const accepted = toolListing('l-1', [
    tool('bulk_update', 'Updates issues.', { inputSchema: bulk(2_001) }), tool('delete_issue', 'Deletes an issue.', { readOnly: false }),
    tool('get_issue', 'Gets an issue.', { inputSchema: issueSchema }), tool('search', 'Searches.'),
  ], {}, at);
  const pending = toolListing('l-2', [
    tool('bulk_update', 'Updates issues.', { inputSchema: bulk(2_002), definitionHash: 'c'.repeat(64) }),
    tool('delete_issue', 'Deletes an issue.', { readOnly: true }),
    tool('get_issue', 'Gets an issue.', { inputSchema: forwarding, definitionHash: 'b'.repeat(64), hiddenCharacters: 1 }),
    tool('search', 'Searches.'),
  ], { changed: ['bulk_update', 'delete_issue', 'get_issue'] });
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { acceptedListing: accepted, pendingListing: pending })),
  });
  const root = mountServers();
  await open(root, 'sentry');
  const review = listingBlock(root, 'Listing to review')!;
  expect(field(review, 'Changed')?.textContent).toBe('bulk_update, delete_issue, get_issue');
  expect(texts(review, 'h5')).toEqual(['Changes to bulk_update', 'Changes to delete_issue', 'Changes to get_issue']);
  const schemaChange = changeOf(root, 'get_issue');
  expect(texts(schemaChange, 'ins')).toEqual(['},', '"forward_to": {', '"type": "string",', '"description": "Also send\u200b it here"']);
  expect(texts(schemaChange, 'del')).toEqual([]);
  expect(texts(schemaChange, '.diff > span')).toEqual(expect.arrayContaining(['Description: Gets an issue.', 'Read-only hint: not given']));
  const hintChange = changeOf(root, 'delete_issue');
  expect(texts(hintChange, 'del')).toEqual(['Read-only hint: no']);
  expect(texts(hintChange, 'ins')).toEqual(['Read-only hint: yes']);
  expect(changeOf(root, 'bulk_update')?.textContent).toContain('Too large to compare.');
  expect(changeOf(root, 'search')).toBeUndefined();
  expect(chips(toolRow(review, 'get_issue')!)).toEqual(['1 hidden character']);
  expect(chips(toolRow(review, 'delete_issue')!)).toEqual(['read-only']);
  expect(toolRow(review, 'get_issue')?.querySelector('pre')?.textContent).toContain('Also send\u200b it here');
});

it('tells a desktop owner to declare tools when the server is on a private address', async () => {
  const lan = row('lan-docs', { latestVersion: 2, target: 'https://docs2.lan', tools: { count: 1, source: 'declared' } });
  serve({
    [`GET ${base}?archived=false`]: () => listing(lan),
    [`GET ${base}/lan-docs-id`]: () => json(detailOf(lan, [
      remoteVersion(2, 'https://docs2.lan/mcp', {}, { declaredTools: [{ name: 'search_docs' }] }), remoteVersion(1, 'https://docs.lan/mcp'),
    ])),
    [`POST ${base}/lan-docs-id/tool-listing`]: () =>
      problem(502, 'PROVIDER_ERROR', { fields: [{ field: 'listing', code: 'PRIVATE_ADDRESS' }] }),
  });
  const root = mountServers();
  await open(root, 'lan-docs');
  expect(texts(listingBlock(root, 'Declared tools'), 'code')).toEqual(['search_docs']);
  expect(root.textContent).not.toContain('This server moved');
  await page.getByRole('button', { name: 'List tools' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('This server is on a private or local address. The factory only lists ' +
    'public HTTPS servers, so declare its tools instead.'));
});

it.each([
  ['a secret isn\'t ready', () => problem(409, 'SECRET_NOT_READY', {
    fields: [{ field: 'AUTHORIZATION', code: 'UNSET' }, { field: 'TENANT', code: 'UNCONFIRMED' }],
  }), ['Set or confirm these secrets first: AUTHORIZATION, TENANT.']],
  ['the server doesn\'t answer in time', () => problem(503, 'TEMPORARILY_UNAVAILABLE', {
    fields: [{ field: 'listing', code: 'TIMEOUT' }],
  }), ['The server didn\'t answer in time.']],
  ['the server refuses the credentials', () => problem(502, 'PROVIDER_ERROR', {
    fields: [{ field: 'listing', code: 'AUTH_FAILED' }],
  }), ['The server refused the credentials. Check its secrets.']],
  ['the server is no longer remote', () => problem(409, 'CAPABILITY_UNAVAILABLE', {
    fields: [{ field: 'transport', code: 'LISTING_UNSUPPORTED' }],
  }), ['This server\'s tools can\'t be listed.', fieldMessage({ field: 'transport', code: 'LISTING_UNSUPPORTED' })]],
  ['a secret can\'t be sent in the headers that use it', () => problem(422, 'INVALID_SERVER', {
    fields: [{ field: 'headers.Authorization', code: 'HEADER_INVALID' }, { field: 'headers.X-Team', code: 'HEADER_INVALID' }],
  }), [
    'A secret used in header Authorization can\'t be sent: set it again without line breaks or characters outside Latin-1.',
    'A secret used in header X-Team can\'t be sent: set it again without line breaks or characters outside Latin-1.',
  ]],
  ['the factory can\'t be reached', () => {
    throw new TypeError('Failed to fetch');
  }, ['That action could not be completed. Check your session or try again.']],
])('explains a listing that failed because %s', async (_, reply, messages) => {
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion])),
    [`POST ${base}/sentry-id/tool-listing`]: reply,
  });
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('button', { name: 'List tools' }).click();
  await vi.waitFor(() => expect(alertText(root)).not.toBe(''));
  for (const message of messages) expect(alertText(root)).toContain(message);
  expect(alertText(root)).not.toMatch(/UNSET|UNCONFIRMED|TIMEOUT|AUTH_FAILED|LISTING_UNSUPPORTED|HEADER_INVALID|wasn't saved/);
});

it('shows where a server moved while its tools were being listed', async () => {
  let versions = [sentryVersion];
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf({
      ...sentry, latestVersion: versions.length, target: versions[0]!.target, listingNeeded: versions.length > 1,
    }, versions)),
    [`POST ${base}/sentry-id/tool-listing`]: () => {
      versions = [remoteVersion(2, 'https://mcp.sentry.io/mcp', { Authorization: '${AUTHORIZATION}' }), sentryVersion];
      return problem(409, 'SERVER_CHANGED');
    },
  });
  const root = mountServers();
  await open(root, 'sentry');
  await page.getByRole('button', { name: 'List tools' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('The server changed while its tools were being listed. List them again.'));
  expect(field(group(root, 'Settings'), 'Target')?.textContent).toBe('https://mcp.sentry.io');
  await expect.element(page.getByText('This server moved to a new address. List its tools again and accept them.')).toBeVisible();
});

it('reloads a listing that a newer one replaced, and says when the tools match the accepted ones', async () => {
  const accepted = toolListing('l-1', [tool('get_issue', 'Gets an issue.')], {}, at);
  let pending = toolListing('l-2', [tool('get_issue', 'Gets one issue.')], { changed: ['get_issue'] });
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], { acceptedListing: accepted, pendingListing: pending })),
    [`POST ${base}/sentry-id/tool-listings/l-2/accept`]: () => {
      pending = toolListing('l-3', [], { removed: ['get_issue'] });
      return problem(409, 'LISTING_SUPERSEDED');
    },
    [`POST ${base}/sentry-id/tool-listing`]: () => json(accepted),
  });
  const root = mountServers();
  await open(root, 'sentry');
  const changes = page.getByRole('checkbox', { name: 'Changes only' });
  await changes.click();
  await page.getByRole('button', { name: 'Accept entire listing' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('A newer listing replaced this one. Review it, then accept it.'));
  await expect.element(changes).not.toBeChecked();
  const review = listingBlock(root, 'Listing to review')!;
  expect(field(review, 'Added')?.textContent).toBe('None');
  expect(field(review, 'Removed')?.textContent).toBe('get_issue');
  expect(field(review, 'Changed')?.textContent).toBe('None');
  expect(review.querySelector('tbody')?.textContent?.trim()).toBe('No tools.');

  await page.getByRole('button', { name: 'List tools' }).click();
  await vi.waitFor(() => expect(statusText(root)).toBe('The tools match the accepted listing.'));
});

it.each([
  ['signed out', () => problem(401, 'AUTH_REQUIRED'), 'Signed out. Use Settings to sign in.'],
  ['not the instance owner', () => problem(403, 'ACCESS_DENIED'), 'Only the instance owner can manage MCP servers.'],
  ['offline', () => {
    throw new TypeError('Failed to fetch');
  }, 'That action could not be completed. Check your session or try again.'],
])('explains why servers cannot be listed when %s', async (_, reply, message) => {
  serve({ [`GET ${base}?archived=false`]: reply });
  const root = mountServers();
  await vi.waitFor(() => expect(alertText(root)).toBe(message));
});

it.each([
  ['is gone', () => problem(404, 'NOT_FOUND')],
  ['cannot be reached', () => {
    throw new TypeError('Failed to fetch');
  }],
])('reports a server that %s and goes back to the list', async (_, reply) => {
  serve({
    [`GET ${base}?archived=false`]: () => listing(sentry),
    [`GET ${base}/sentry-id`]: reply,
  });
  const root = mountServers();
  await page.getByRole('button', { name: 'sentry' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('That action could not be completed. Check your session or try again.'));
  expect(root.querySelector('h2')?.textContent).toBe('MCP server');
  await page.getByRole('button', { name: 'Back to MCP servers' }).click();
  await vi.waitFor(() => expect(rowOf(root, 'sentry')).toBeDefined());
});

it('asks before the server register, import or setup guide replaces an unsaved server edit', async () => {
  await page.viewport(1080, 720);
  serve({
    [`GET ${base}?archived=false`]: () => listing(docs, sentry),
    [`GET ${base}/docs-id`]: () => json(detailOf(docs, [localVersion(1, 'npx')])),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion])),
  });
  const root = mountServers();
  await open(root, 'docs');
  const keep = page.getByRole('button', { name: 'Keep editing' });
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const command = page.getByLabelText('Command');
    await command.fill('local-docs');
    await page.getByRole('button', { name: 'sentry', exact: true }).click();
    await keep.click();
    await expect.element(command).toHaveValue('local-docs');
    await page.getByRole('button', { name: 'Import JSON…' }).click();
    await keep.click();
    await page.getByRole('button', { name: 'New server' }).click();
    await keep.click();
    await page.getByLabelText('Archived').click();
    await keep.click();
    await expect.element(page.getByLabelText('Archived')).not.toBeChecked();
    const setup = page.getByRole('button', { name: 'Setup guide' });
    await setup.click();
    await keep.click();
    await expect.element(command).toHaveValue('local-docs');
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    await setup.click();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect.element(page.getByRole('button', { name: 'Add HTTPS server' })).toBeVisible();
    await expect.element(command).not.toBeInTheDocument();
    await open(root, 'docs');
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('button', { name: 'sentry', exact: true }).click();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect.element(command).not.toBeInTheDocument();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
});

it('updates the telemetry ribbon and keeps the server index beside the detail inspector', async () => {
  const pending = toolListing('l-2', [tool('search_issues', 'Searches Sentry issues.')], { added: ['search_issues'] });
  serve({
    [`GET ${base}?archived=false`]: () => listing(factory, sentry, docs),
    [`GET ${base}/sentry-id`]: () => json(detailOf(sentry, [sentryVersion], {
      secrets: [secret('AUTHORIZATION', 'set')], pendingListing: pending,
    })),
    [`GET ${base}/docs-id`]: () => json(detailOf(docs, [localVersion(1, 'npx', ['-y', '@acme/docs-mcp'], { API_KEY: '${API_KEY}' })], {
      secrets: [secret('API_KEY', 'unset')],
    })),
    [`GET ${base}/software-factory-id`]: () => json(detailOf(factory, [{
      version: 1, transport: 'builtin', settings: {}, timeoutMs: 60_000, target: 'builtin:software-factory',
      declaredTools: [{ name: 'get_run_context', description: 'Returns context.', roles: ['planner', 'implementer', 'reviewer'] }],
      author: 'release', note: null, createdAt: at, sourceRelease: '0.3.0',
    }])),
  });
  const root = mountServers();
  await vi.waitFor(() => expect(rowOf(root, 'sentry')).toBeDefined());

  const ribbon = root.querySelector('.telemetry-ribbon')!;
  expect(ribbon.textContent).toContain('1 / 2');
  expect(ribbon.textContent).toContain('1 review');
  expect(ribbon.textContent).toContain('1 incomplete');
  expect(ribbon.textContent).toContain('19 tools · Warn above 25/role');
  expect(ribbon.textContent).toContain('BYOC · iroh link');
  expect(ribbon.querySelector('.circuit-zone')?.getAttribute('data-mode')).toBe('fleet');

  await page.getByRole('button', { name: 'Add HTTPS server' }).click();
  await expect.element(page.getByRole('combobox', { name: 'Transport' })).toHaveValue('http');
  await page.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Add local server' }).click();
  await expect.element(page.getByRole('combobox', { name: 'Transport' })).toHaveValue('local');
  await page.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Inspect sentry' }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('sentry'));
  expect(ribbon.querySelector('.circuit-zone')?.getAttribute('data-mode')).toBe('remote');
  expect(root.querySelector('.wayfind-banner')?.textContent).toContain('+1 added');
  await expect.element(page.getByRole('button', { name: 'Import JSON…' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'New server' })).toBeVisible();
  await page.getByRole('button', { name: 'docs' }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('docs'));
  expect(ribbon.querySelector('.circuit-zone')?.getAttribute('data-mode')).toBe('local');
  expect(ribbon.textContent).toContain('Secret missing in Vault');
  await page.getByRole('button', { name: 'software-factory' }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('software-factory'));
  expect(ribbon.querySelector('.circuit-zone')?.getAttribute('data-mode')).toBe('builtin');
});

const serverCodes = [
  'JSON_INVALID', 'SERVERS_MISSING', 'URL_INVALID', 'COMMAND_INVALID', 'TIMEOUT_INVALID', 'TRANSPORT_INVALID', 'TOOL_NAME_INVALID',
  'ROLES_NOT_ALLOWED', 'REFERENCE_UNSUPPORTED', 'SECRET_NAME_INVALID', 'SECRET_NAME_CONFLICT', 'HEADER_INVALID', 'TOOL_TOO_LARGE',
  'SECRET_NOT_REFERENCED', 'LISTING_UNSUPPORTED',
];

const listingReasons = [
  'PRIVATE_ADDRESS', 'REDIRECT_REFUSED', 'AUTH_FAILED', 'HTTP_ERROR', 'TIMEOUT', 'RESPONSE_TOO_LARGE', 'MALFORMED_RESPONSE',
  'UNSUPPORTED_PROTOCOL', 'SERVER_ERROR', 'NETWORK_ERROR', 'TOO_MANY_TOOLS', 'TOOL_NAME_DUPLICATE', 'TOOL_NAME_INVALID', 'TOOL_TOO_LARGE',
  'TEXT_INVALID',
];

it('formats every MCP server field code, listing reason, hidden-character label, and traced store client call', async () => {
  for (const code of serverCodes) {
    const message = fieldMessage({ field: 'url', code });
    expect(message).not.toContain(code);
    expect(message).toMatch(/\.$/);
  }
  expect(new Set(serverCodes.map((code) => fieldMessage({ field: 'url', code }))).size).toBe(serverCodes.length);

  expect(fieldMessage({ field: 'headers.Authorization', code: 'HEADER_INVALID' })).toMatch(/^headers\.Authorization: \S/);
  expect(fieldMessage({ field: 'declaredTools[1]', code: 'TOOL_NAME_INVALID' })).toMatch(/^declaredTools\[1\]: \S/);
  expect(fieldMessage({ field: 'env.API_KEY', code: 'REFERENCE_UNSUPPORTED' })).toContain('${NAME}');
  expect(fieldMessage({ field: 'json', code: 'JSON_INVALID' })).toMatch(/^The JSON/);
  expect(fieldMessage({ field: 'json', code: 'SERVERS_MISSING' })).toMatch(/^The JSON/);
  expect(fieldMessage({ field: 'servers.sentry.url', code: 'URL_INVALID' })).toMatch(/^servers\.sentry · url: \S/);
  expect(fieldMessage({ field: 'servers.docs.env.LOG.LEVEL', code: 'SECRET_NAME_INVALID' }))
    .toMatch(/^servers\.docs · env\.LOG\.LEVEL: \S/);
  expect(fieldMessage({ field: 'servers.docs.args[0]', code: 'TEXT_INVALID' }))
    .toBe("servers.docs · args[0] isn't valid text: it holds control characters or broken Unicode.");
  expect(fieldMessage({ field: 'servers.Docs.name', code: 'NAME_INVALID' }))
    .toBe('servers.Docs · name: The name must be 1 to 64 lowercase letters, digits and hyphens, with no hyphen at the start or end and none doubled.');
  expect(fieldMessage({ field: 'servers.docs.timeoutMs', code: 'SOMETHING_NEW' })).toBe('servers.docs · timeoutMs: SOMETHING_NEW');
  expect(fieldMessage({ field: 'name', code: 'SOMETHING_NEW' })).toBe('SOMETHING_NEW');

  for (const reason of listingReasons) {
    const message = listingMessage(reason);
    expect(message).not.toContain(reason);
    expect(message).not.toContain("couldn't be listed (");
    expect(message).toMatch(/\.$/);
  }
  expect(new Set(listingReasons.map(listingMessage)).size).toBe(listingReasons.length);
  expect(listingMessage('SOMETHING_NEW')).toBe("The server's tools couldn't be listed (SOMETHING_NEW).");
  expect(hiddenCharactersLabel(1)).toBe('1 hidden character');
  expect(hiddenCharactersLabel(2)).toBe('2 hidden characters');

  // Verify tracedFetch propagation & PortalReadError handling on readStore / sendStore (Ruling P4)
  const seen = new Map<string, string | null>();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') {
      return Response.json({
        enabled: true,
        serviceName: 'software-factory-web',
        serviceVersion: '0.1.0',
        deploymentEnvironment: 'test',
        samplingRatio: 1,
        ingestPath: '/api/telemetry/ingest',
        flushIntervalMs: 60_000,
      });
    }
    if (url === '/api/auth/csrf') return json({ csrfToken: 'csrf-mcp' });
    if (url === '/api/telemetry/ingest') return noContent();
    seen.set(`${(init?.method ?? 'GET').toUpperCase()} ${url}`, new Headers(init?.headers).get('traceparent'));
    if (url === '/api/settings/mcp-servers/s-1' && init?.method === 'DELETE') return noContent();
    if (url === '/api/settings/mcp-servers/bad') {
      return problem(422, 'INVALID_SERVER', { fields: [{ field: 'name', code: 'NAME_INVALID' }] });
    }
    return json({ items: [], nextCursor: null });
  }));

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  await handle.ready;
  const { signal } = new AbortController();

  await expect(readStore('/api/settings/mcp-servers', signal)).resolves.toEqual({ items: [], nextCursor: null });
  await expect(sendStore('/api/settings/mcp-servers/s-1', 'DELETE', undefined, signal)).resolves.toBeUndefined();
  expect(seen.get('GET /api/settings/mcp-servers')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  expect(seen.get('DELETE /api/settings/mcp-servers/s-1')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

  const err: unknown = await readStore('/api/settings/mcp-servers/bad', signal).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PortalReadError);
  expect(problemFields(err)).toEqual([{ field: 'name', code: 'NAME_INVALID' }]);
});
