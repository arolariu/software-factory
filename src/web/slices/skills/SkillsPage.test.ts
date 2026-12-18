import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  SkillDetail, SkillFile, SkillFrontmatter, SkillRow, SkillVersionFiles, SkillVersionSummary,
} from '../../../shared/slices/skills/schemas.js';
import AppShell from '../../shell/AppShell.svelte';
import { fieldMessage } from './api.js';

vi.mock('./inspection.js', { spy: true });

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

function mountSkills() {
  const root = document.createElement('div');
  document.body.append(root);
  const previous = location.href;
  history.replaceState(null, '', '/settings/skills');
  try {
    const app = mount(AppShell, { target: root });
    cleanup = async () => { await unmount(app); root.remove(); };
  } finally {
    history.replaceState(null, '', previous);
  }
  return root;
}

const json = (value: unknown, status = 200) => Response.json(value, { status });
const problem = (status: number, code: string, extra: object = {}) => Response.json(
  { type: 'about:blank', title: code, status, code, requestId: 'request', ...extra },
  { status, headers: { 'Content-Type': 'application/problem+json' } },
);

// Answers `METHOD path` routes, with the shell and CSRF reads every page makes. A write without the CSRF token, or a request no
// route expects, is recorded and fails the test.
function serve(routes: Record<string, (body: unknown, init?: RequestInit) => Response | Promise<Response>>) {
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    if (method === 'GET' && path === '/api/me') return json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (method === 'GET' && ['/api/copilot/accounts', '/api/connections'].includes(path)) {
      return new Response(null, { status: 401 });
    }
    const route = routes[`${method} ${path}`];
    if (!route || (method !== 'GET' && new Headers(init?.headers).get('X-CSRF-Token') !== 'fixture')) {
      unexpected.push(`${method} ${path}`);
      return new Response(null, { status: 500 });
    }
    return route(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, init);
  });
  vi.stubGlobal('fetch', wire);
  return wire;
}

const at = '2026-11-28T09:30:00.000Z';
const skill = (name: string, extra: Partial<SkillRow> = {}): SkillRow => ({
  id: `${name}-id`, name, origin: 'owner', archived: false, latestVersion: 1, description: `About ${name}`, sourceRelease: null,
  hiddenCharacters: 0, updatedAt: at, ...extra,
});
const planner = skill('factory-planner', {
  origin: 'builtin', latestVersion: 2, sourceRelease: '0.3.0', description: 'Plans one piece of work',
});
const otherBuiltIns = ['factory-implementer', 'factory-visual-evidence', 'factory-reviewer', 'factory-merger'].map((name) =>
  skill(name, { origin: 'builtin', latestVersion: 2, sourceRelease: '0.3.0' }));
const conventions = skill('repo-conventions', {
  latestVersion: 2, hiddenCharacters: 1, description: 'Coding conventions for acme services',
});
const listing = (...items: SkillRow[]) => json({ items, nextCursor: null });
const summary = (version: number, extra: Partial<SkillVersionSummary> = {}): SkillVersionSummary => ({
  version, contentHash: String(version).repeat(64), author: 'owner', note: null, createdAt: at, sourceRelease: null,
  hiddenCharacters: 0, files: [{ path: 'SKILL.md', encoding: 'text', bytes: 64 }], ...extra,
});
const detailOf = (row: SkillRow, versions = [summary(2), summary(1)]): SkillDetail =>
  ({ skill: row, versions, references: { defaultLoadouts: 0 } });
const saved = (row: SkillRow, version: number, created = true) =>
  json({ detail: detailOf({ ...row, latestVersion: version }, [summary(version)]), version, created }, created ? 201 : 200);
const conventionsMd = (body: string) => `---\nname: repo-conventions\ndescription: Coding conventions for acme services\n---\n${body}`;
const versionOf = (version: number, files: SkillFile[], body: string, frontmatter: Partial<SkillFrontmatter> = {}): SkillVersionFiles =>
  ({ version, files, body, frontmatter: { name: 'repo-conventions', description: 'Coding conventions for acme services', ...frontmatter } });
const spaces = conventionsMd('Use spaces.\n');
const tabs = conventionsMd('Use tabs.\n');

const rowOf = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('li')].find((item) => item.querySelector('button')?.textContent === name);
const chips = (element: Element) => [...element.querySelectorAll('.chip')].map((chip) => chip.textContent);
const field = (root: HTMLElement, term: string) =>
  [...root.querySelectorAll('dt')].find((entry) => entry.textContent === term)?.nextElementSibling?.textContent;
const alertText = (root: HTMLElement) => root.querySelector('[role=alert]')?.textContent?.trim() ?? '';
const change = (root: HTMLElement, path: string) =>
  [...root.querySelectorAll('h4')].find((heading) => heading.textContent === path)?.parentElement;
const texts = (element: Element | null | undefined, selector: string) =>
  [...element?.querySelectorAll(selector) ?? []].map((entry) => entry.textContent);

async function open(root: HTMLElement, name: string) {
  await page.getByRole('button', { name, exact: true }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe(name));
}

// A folder picker gives each file its path below the picked folder's parent. Test files can't get one from the browser's picker,
// so they carry it themselves and arrive through the input's change event.
function chooseFolder(entries: Record<string, BlobPart>) {
  const input = page.getByLabelText('Upload folder…').element() as HTMLInputElement;
  const transfer = new DataTransfer();
  for (const [path, content] of Object.entries(entries)) {
    const file = new File([content], path.slice(path.lastIndexOf('/') + 1));
    Object.defineProperty(file, 'webkitRelativePath', { value: path });
    transfer.items.add(file);
  }
  input.files = transfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

it('lists skills with built-in and hidden-character badges', async () => {
  serve({ 'GET /api/settings/skills?archived=false': () => listing(planner, ...otherBuiltIns, conventions) });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined(), { timeout: 5_000 });
  const plannerRow = rowOf(root, 'factory-planner')!;
  const conventionsRow = rowOf(root, 'repo-conventions')!;
  expect(chips(plannerRow)).toEqual(['built-in', 'v2']);
  for (const entry of otherBuiltIns) expect(chips(rowOf(root, entry.name)!)).toEqual(['built-in', 'v2']);
  expect(chips(conventionsRow)).toEqual(['v2', '1 hidden character']);
  expect(plannerRow.textContent).toContain('Plans one piece of work');
  expect(conventionsRow.textContent).toContain('Coding conventions for acme services');
  expect(conventionsRow.querySelector('time')?.dateTime).toBe(at);
  expect(root.querySelector('#rail a[aria-current="page"]')?.textContent?.trim()).toBe('Skills');
});

it('pages through skills and lists only archived ones when asked', async () => {
  const notes = skill('release-notes', { archived: true });
  serve({
    'GET /api/settings/skills?archived=false': () => json({ items: [planner], nextCursor: 'page-2' }),
    'GET /api/settings/skills?archived=false&cursor=page-2': () => listing({ ...conventions, hiddenCharacters: 2 }),
    'GET /api/settings/skills?archived=true': () => listing(notes),
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'Show more skills' }).click();
  await vi.waitFor(() => expect(chips(rowOf(root, 'repo-conventions')!)).toEqual(['v2', '2 hidden characters']));
  expect(rowOf(root, 'factory-planner')).toBeDefined();
  expect(root.textContent).not.toContain('Show more skills');
  await page.getByLabelText('Archived').click();
  await vi.waitFor(() => expect(rowOf(root, 'release-notes')).toBeDefined());
  expect(rowOf(root, 'factory-planner')).toBeUndefined();
  expect(rowOf(root, 'repo-conventions')).toBeUndefined();
});

it('says when there are no skills to show', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(),
    'GET /api/settings/skills?archived=true': () => listing(),
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(root.textContent).toContain('No skills yet.'));
  await page.getByLabelText('Archived').click();
  await vi.waitFor(() => expect(root.textContent).toContain('No archived skills.'));
});

it('uploads a SKILL.md, then adds it as a new version when the name is taken', async () => {
  const text = conventionsMd('Prefer early returns.\n');
  // The skill holding the name is archived, so it isn't in the list: only the problem's existingId finds it.
  const holder = { ...conventions, archived: true };
  const creates: unknown[] = [];
  const versions: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => {
      creates.push(body);
      return problem(409, 'SKILL_NAME_TAKEN', { existingId: 'repo-conventions-id' });
    },
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(holder)),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      versions.push(body);
      return saved(holder, 3);
    },
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'factory-planner')).toBeDefined());
  const choose = () => page.getByLabelText('Upload SKILL.md').upload(new File([text], 'SKILL.md', { type: 'text/markdown' }));
  await choose();
  await expect.element(page.getByText('A skill named repo-conventions already exists.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByRole('button', { name: 'Add as version 3' })).not.toBeInTheDocument();
  await choose();
  await page.getByRole('button', { name: 'Add as version 3' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v3.'));
  expect(creates).toEqual([{ files: [{ path: 'SKILL.md', text }] }, { files: [{ path: 'SKILL.md', text }] }]);
  expect(versions).toEqual([{ baseVersion: 2, files: [{ path: 'SKILL.md', text }] }]);
  expect(root.textContent).not.toContain('Add as version');
});

it('says when an uploaded skill matches its latest version', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'POST /api/settings/skills': () => problem(409, 'SKILL_NAME_TAKEN', { existingId: 'repo-conventions-id' }),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'POST /api/settings/skills/repo-conventions-id/versions': () => saved(conventions, 2, false),
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined());
  await page.getByLabelText('Upload SKILL.md').upload(new File([tabs], 'SKILL.md'));
  await page.getByRole('button', { name: 'Add as version 3' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Nothing changed: repo-conventions v2 already has these files.'));
});

it('asks for a new upload when the skill changed before the version was added', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'POST /api/settings/skills': () => problem(409, 'SKILL_NAME_TAKEN', { existingId: 'repo-conventions-id' }),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'POST /api/settings/skills/repo-conventions-id/versions': () => problem(409, 'SKILL_CHANGED'),
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined());
  await page.getByLabelText('Upload SKILL.md').upload(new File([tabs], 'SKILL.md'));
  await page.getByRole('button', { name: 'Add as version 3' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('That skill changed while you were uploading. Upload again to add your version.'));
  expect(root.textContent).not.toContain('Add as version');
});

it('explains that a built-in skill holds the name of an upload', async () => {
  let existingId: string | undefined = 'factory-planner-id';
  const wire = serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'POST /api/settings/skills': () => problem(409, 'SKILL_NAME_TAKEN', existingId === undefined ? {} : { existingId }),
    'GET /api/settings/skills/factory-planner-id': () => json(detailOf(planner)),
  });
  const builtIn = 'A built-in skill has this name. Change the name in SKILL.md, then upload it again.';
  const posts = () => wire.mock.calls.filter(([url, init]) => url === '/api/settings/skills' && init?.method === 'POST');
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined());
  const choose = () => page.getByLabelText('Upload SKILL.md').upload(new File(['---\nname: factory-planner\n---\n'], 'SKILL.md'));
  await choose();
  await vi.waitFor(() => expect(alertText(root)).toBe(builtIn));
  expect(root.textContent).not.toContain('Add as version');
  // A reserved built-in name that isn't seeded yet comes without existingId.
  existingId = undefined;
  await choose();
  await vi.waitFor(() => expect(posts()).toHaveLength(2));
  await vi.waitFor(() => expect(alertText(root)).toBe(builtIn));
  expect(wire.mock.calls.filter(([url]) => url === '/api/settings/skills/factory-planner-id')).toHaveLength(1);
});

it('shows field messages for an invalid skill', async () => {
  const text = '---\nname: Bad Skill\ndescription: Shouting\n---\nBody.\n';
  const bodies: unknown[] = [];
  const fields = [{ field: 'name', code: 'NAME_INVALID' }, { field: 'files[1]', code: 'PATH_INVALID' }];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => {
      bodies.push(body);
      return problem(422, 'INVALID_SKILL', { fields });
    },
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'factory-planner')).toBeDefined());
  chooseFolder({
    'bad-skill/SKILL.md': text,
    'bad-skill/.DS_Store': new Uint8Array([0, 0, 0, 1]),
    'bad-skill/Thumbs.db': 'thumbnails',
    'bad-skill/.git/HEAD': 'ref: refs/heads/main',
    'bad-skill/notes:draft.txt': 'bell \u0007',
  });
  await vi.waitFor(() => expect(alertText(root)).toContain(fieldMessage({ field: 'name', code: 'NAME_INVALID' })));
  // Text the server would refuse for its control character goes as base64.
  const sent = [{ path: 'SKILL.md', text }, { path: 'notes:draft.txt', base64: btoa('bell \u0007') }];
  expect(bodies).toEqual([{ files: sent }]);
  expect(alertText(root)).toContain(fieldMessage({ field: 'files[1]', code: 'PATH_INVALID' }, sent));
  expect(alertText(root)).toContain("notes:draft.txt has a path the factory can't store");
});

it('searches the skill index by description and name without clearing the origin filter', async () => {
  serve({ 'GET /api/settings/skills?archived=false': () => listing(planner, conventions) });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, planner.name)).toBeDefined());
  const query = page.getByRole('searchbox', { name: 'Search skills' });
  await query.fill('ACME');
  expect(rowOf(root, planner.name)).toBeUndefined();
  expect(rowOf(root, conventions.name)?.querySelector('mark')?.textContent).toBe('acme');
  await query.fill('factory-');
  expect(rowOf(root, planner.name)?.querySelector('mark')?.textContent).toBe('factory-');
  await page.getByRole('button', { name: 'Custom (1)' }).click();
  await expect.element(page.getByText(/No skills match/)).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  expect(rowOf(root, planner.name)).toBeUndefined();
  expect(rowOf(root, conventions.name)).toBeDefined();
});

it('only accepts a Markdown file or skill folder on the upload target', async () => {
  const bodies: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => { bodies.push(body); return saved(conventions, 1); },
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, planner.name)).toBeDefined());
  const target = page.getByLabelText('Upload SKILL.md').element();
  function drop(name: string) {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([tabs], name));
    for (const type of ['dragover', 'drop']) {
      const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  }
  drop('notes.txt');
  await vi.waitFor(() => expect(alertText(root)).toMatch(/\.md/));
  drop('playbook.md');
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v1.'));
  expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text: tabs }] }]);
});

it('reads every page of a dropped skill folder with relative paths and without VCS files', async () => {
  const bodies: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => { bodies.push(body); return saved(conventions, 1); },
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, planner.name)).toBeDefined());
  const file = (name: string, text: string) => ({
    isFile: true, name, file: (resolve: FileCallback) => resolve(new File([text], name)),
  });
  const directory = (name: string, ...pages: object[][]) => ({
    isDirectory: true, name,
    createReader: () => ({ readEntries: (resolve: (page: object[]) => void) => resolve(pages.shift() ?? []) }),
  });
  const folder = directory('tools', [file('SKILL.md', tabs), directory('.git', [file('HEAD', 'ignore')])],
    [directory('docs', [file('guide.md', 'Help')])]);
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File([], 'tools'));
  Object.defineProperty(dataTransfer, 'items', { value: [{ kind: 'file', webkitGetAsEntry: () => folder }] });
  page.getByLabelText('Upload folder…').element().dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v1.'));
  expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text: tabs }, { path: 'docs/guide.md', text: 'Help' }] }]);
});

it('diagnoses skill frontmatter before shortcut save and removes only hidden characters', async () => {
  const bodies: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => { bodies.push(body); return saved(conventions, 1); },
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  const field = page.getByLabelText('SKILL.md');
  const save = () => field.element().dispatchEvent(new KeyboardEvent('keydown', {
    key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true,
  }));
  await field.fill('---\nname: Not valid\ndescription: \n---\n');
  await expect.element(page.getByText(/line 2.*name/i)).toBeVisible();
  await expect.element(page.getByText(/line 3.*description/i)).toBeVisible();
  expect(save()).toBe(false);
  expect(bodies).toHaveLength(0);
  await field.fill(conventionsMd('Use\u200B tabs.\u202E\n'));
  await expect.element(page.getByText(/2 hidden characters.*line 5/i)).toBeVisible();
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await expect.element(field).toHaveValue(tabs);
  expect(save()).toBe(false);
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v1.'));
  expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text: tabs }] }]);
});

it('uploads a single file as SKILL.md, whatever its name', async () => {
  const bodies: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => {
      bodies.push(body);
      return saved(conventions, 1);
    },
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'factory-planner')).toBeDefined());
  await page.getByLabelText('Upload SKILL.md').upload(new File([tabs], 'my-skill.md', { type: 'text/markdown' }));
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v1.'));
  expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text: tabs }] }]);
});

it('drops clutter from an uploaded folder without reading it', async () => {
  const bodies: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => {
      bodies.push(body);
      return saved(conventions, 1);
    },
  });
  const read = vi.spyOn(Blob.prototype, 'arrayBuffer');
  try {
    const root = mountSkills();
    await vi.waitFor(() => expect(rowOf(root, 'factory-planner')).toBeDefined());
    chooseFolder({
      'repo-conventions/SKILL.md': tabs,
      'repo-conventions/.git/HEAD': 'ref: refs/heads/main',
      'repo-conventions/.git/objects/pack/pack-1.pack': new Uint8Array(1_024),
      'repo-conventions/.DS_Store': new Uint8Array([0, 0, 0, 1]),
      'repo-conventions/scripts/check.sh': 'exit 0',
    });
    await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v1.'));
    expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text: tabs }, { path: 'scripts/check.sh', text: 'exit 0' }] }]);
    expect(read.mock.contexts.filter((blob) => blob instanceof File).map((file) => (file as File).webkitRelativePath))
      .toEqual(['repo-conventions/SKILL.md', 'repo-conventions/scripts/check.sh']);
  } finally {
    read.mockRestore();
  }
});

it.each([
  ['more than 100 files', () => Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`many/notes-${index}.md`, 'Notes.'])),
    'TOO_MANY_FILES'],
  ['more than 5 MiB', () => ({ 'big/SKILL.md': tabs, 'big/data.bin': new Uint8Array(6 * 1_048_576) }), 'TOTAL_TOO_LARGE'],
])('refuses a folder of %s before reading or sending it', async (_, entries, code) => {
  const wire = serve({ 'GET /api/settings/skills?archived=false': () => listing(planner) });
  const read = vi.spyOn(Blob.prototype, 'arrayBuffer');
  try {
    const root = mountSkills();
    await vi.waitFor(() => expect(rowOf(root, 'factory-planner')).toBeDefined());
    chooseFolder(entries());
    await vi.waitFor(() => expect(alertText(root)).toContain('The skill wasn\'t saved. Fix these problems, then try again.'));
    expect(texts(root.querySelector('[role=alert]'), 'li')).toEqual([fieldMessage({ field: 'files', code })]);
    expect(wire.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
    expect(read.mock.contexts.filter((blob) => blob instanceof File)).toEqual([]);
  } finally {
    read.mockRestore();
  }
});

it('creates a skill from the template and previews its body without running it', async () => {
  const notes = skill('team-notes');
  const bodies: unknown[] = [];
  let listed = [planner];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(...listed),
    'POST /api/settings/skills': (body) => {
      bodies.push(body);
      listed = [planner, notes];
      return saved(notes, 1);
    },
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue('---\nname: \ndescription: \n---\n\n');
  expect(root.textContent).toContain('No other files.');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByLabelText('SKILL.md')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabelText('SKILL.md').fill('Plain **text**');
  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(root.querySelector('.preview strong')?.textContent).toBe('text'));
  const text = '---\nname: team-notes\ndescription: Notes\n---\n# Notes\n<img src=x onerror=alert(1)>**Keep** it short.';
  await page.getByLabelText('SKILL.md').fill(text);
  await vi.waitFor(() => expect(root.querySelector('.preview strong')?.textContent).toBe('Keep'));
  expect(root.querySelector('.preview')?.textContent).not.toContain('team-notes');
  expect(root.querySelector('.preview img')).toBeNull();
  await page.getByRole('button', { name: 'Preview' }).click();
  await vi.waitFor(() => expect(root.querySelector('.preview')).toBeNull());
  await page.getByLabelText('Add files…').upload([new File(['echo hi'], 'run.sh'), new File([new Uint8Array([0xff])], 'logo.png')]);
  await page.getByRole('button', { name: 'Remove logo.png' }).click();
  await expect.element(page.getByRole('button', { name: 'Remove logo.png' })).not.toBeInTheDocument();
  // A file added again under the same path replaces the one the skill has.
  await page.getByLabelText('Add files…').upload(new File(['echo bye'], 'run.sh'));
  await page.getByLabelText('Note').fill('First draft');
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved team-notes v1.'));
  expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text }, { path: 'run.sh', text: 'echo bye' }], note: 'First draft' }]);
  await vi.waitFor(() => expect(rowOf(root, 'team-notes')).toBeDefined());
  expect(root.querySelector('textarea')).toBeNull();
});

it('generates, edits, regenerates, undoes the exact latest draft, and only saves on explicit Save', async () => {
  const original = '---\nname: \ndescription: \n---\n\nMy starting draft.';
  const first = '---\nname: first-skill\ndescription: First proposal\n---\nFirst instructions.';
  const second = '---\nname: second-skill\ndescription: Second proposal\n---\nSecond instructions.';
  const beforeSecond = '---\nname: edited-skill\ndescription: Edited proposal\n---\nMy edits before regeneration.';
  const creates: unknown[] = [];
  const generations: unknown[] = [];
  let generation = 0;
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills/generate': (body) => {
      generations.push(body);
      return json({ skillMd: ++generation === 1 ? first : second });
    },
    'POST /api/settings/skills': (body) => {
      creates.push(body);
      return saved(skill('edited-skill'), 1);
    },
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabelText('SKILL.md').fill(original);
  await page.getByLabelText('Note').fill('Before AI');
  await page.getByLabelText('Add files…').upload(new File(['initial file'], 'initial.txt'));
  await expect.element(page.getByRole('button', { name: 'Generate with AI' })).toBeDisabled();
  await expect.element(page.getByLabelText('Describe the skill you want Copilot to create')).toHaveAttribute('maxlength', '8000');
  await page.getByLabelText('Describe the skill you want Copilot to create').fill('Create a skill for careful code review.');
  await expect.element(page.getByRole('button', { name: 'Generate with AI' })).toBeEnabled();
  expect(root.textContent).toContain('Nothing is saved until you choose Save.');

  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue(first);
  expect(root.querySelector('[role=status]')?.textContent).toContain('choose Save to keep it');
  expect(root.querySelector('[role=alert]')).toBeNull();
  expect(generations).toEqual([{ description: 'Create a skill for careful code review.' }]);
  expect(root.textContent).toContain('initial.txt');
  expect(creates).toEqual([]);

  await page.getByLabelText('SKILL.md').fill(beforeSecond);
  await page.getByLabelText('Note').fill('Before second generation');
  await page.getByRole('button', { name: 'Remove initial.txt' }).click();
  await page.getByLabelText('Add files…').upload(new File(['current file'], 'current.txt'));
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue(second);
  await page.getByLabelText('SKILL.md').fill('Temporary edits after generation');
  await page.getByLabelText('Note').fill('After second generation');
  await page.getByRole('button', { name: 'Undo AI replacement' }).click();
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue(beforeSecond);
  await expect.element(page.getByLabelText('Note')).toHaveValue('Before second generation');
  expect(root.textContent).toContain('current.txt');
  expect(root.textContent).not.toContain('initial.txt');

  expect(creates).toEqual([]);
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(creates).toEqual([{
    files: [{ path: 'SKILL.md', text: beforeSecond }, { path: 'current.txt', text: 'current file' }],
    note: 'Before second generation',
  }]));
  expect(generations).toHaveLength(2);
});

it('cancels the request, announces the result, and retains the description and current draft', async () => {
  let requestSignal: AbortSignal | undefined;
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills/generate': (_body, init) => new Promise<Response>((_resolve, reject) => {
      requestSignal = init?.signal ?? undefined;
      requestSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }),
  });
  mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabelText('SKILL.md').fill('My exact draft');
  await page.getByLabelText('Note').fill('Keep this note');
  await page.getByLabelText('Describe the skill you want Copilot to create').fill('A request that will be cancelled.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  const progress = page.getByRole('region', { name: 'Generate a skill with AI' }).getByRole('status');
  await expect.element(progress).toBeVisible();
  await expect.element(progress).toMatchTextContent('Generating a validated proposal');
  await expect.element(page.getByRole('button', { name: 'Generate with AI' })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel generation' }).click();
  await expect.element(progress).toBeVisible();
  await expect.element(progress).toMatchTextContent('Generation cancelled');
  expect(requestSignal?.aborted).toBe(true);
  await expect.element(page.getByLabelText('Describe the skill you want Copilot to create')).toHaveValue('A request that will be cancelled.');
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue('My exact draft');
  await expect.element(page.getByLabelText('Note')).toHaveValue('Keep this note');
});

it('does not apply a late response after cancellation', async () => {
  let resolveResponse: ((response: Response) => void) | undefined;
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills/generate': () => new Promise<Response>((resolve) => { resolveResponse = resolve; }),
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabelText('SKILL.md').fill('Keep this exact draft.');
  await page.getByLabelText('Describe the skill you want Copilot to create').fill('Cancel before this response arrives.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await page.getByRole('button', { name: 'Cancel generation' }).click();
  expect(root.querySelector('[role=status]')?.textContent).toContain('Generation cancelled');
  resolveResponse?.(json({ skillMd: '---\nname: late-proposal\ndescription: Late\n---\nIgnored.' }));
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue('Keep this exact draft.');
  expect(root.querySelector('[role=status]')?.textContent).toContain('Generation cancelled');
});

it.each([
  ['validation', () => problem(422, 'INVALID_SKILL', { fields: [{ field: 'SKILL.md', code: 'NAME_INVALID' }] }),
    'Copilot returned a proposal that needs changes', 'The name must be 1 to 64 lowercase letters'],
  ['provider', () => problem(502, 'PROVIDER_ERROR'), 'Copilot couldn’t generate a skill just now', undefined],
  ['authentication', () => problem(409, 'COPILOT_REAUTH_REQUIRED'), 'Reconnect Copilot in Settings', undefined],
  ['quota', () => problem(429, 'RATE_LIMITED'), 'rate-limited right now', undefined],
  ['timeout', () => problem(503, 'TEMPORARILY_UNAVAILABLE'), 'timed out or is temporarily unavailable', undefined],
  ['empty response', () => json({ skillMd: '' }), 'generation response could not be read', undefined],
  ['malformed response', () => json({ unexpected: 'raw provider detail' }), 'generation response could not be read', undefined],
])('shows an accessible actionable %s error without changing the draft', async (_label, reply, message, field) => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills/generate': () => reply(),
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabelText('SKILL.md').fill('Keep this exact draft.');
  await page.getByLabelText('Note').fill('Keep this note.');
  await page.getByLabelText('Describe the skill you want Copilot to create').fill('Generate something useful.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(root.querySelector('[role=alert]')?.textContent).not.toContain('raw provider detail');
  expect(root.querySelector('[role=alert]')?.textContent).toContain(message);
  if (field) expect(root.querySelector('[role=alert]')?.textContent).toContain(field);
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue('Keep this exact draft.');
  await expect.element(page.getByLabelText('Note')).toHaveValue('Keep this note.');
  await expect.element(page.getByLabelText('Describe the skill you want Copilot to create')).toHaveValue('Generate something useful.');
});

it('shows a friendly message when the generation request fails without a problem response', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills/generate': () => Promise.reject(new Error('sensitive provider response')),
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabelText('SKILL.md').fill('Keep this exact draft.');
  await page.getByLabelText('Describe the skill you want Copilot to create').fill('Try again if the provider fails.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(root.querySelector('[role=alert]')?.textContent).toContain('Generation could not be completed');
  expect(root.querySelector('[role=alert]')?.textContent).not.toContain('sensitive provider response');
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue('Keep this exact draft.');
});

it('aborts generation when the create editor is closed', async () => {
  let requestSignal: AbortSignal | undefined;
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills/generate': (_body, init) => new Promise<Response>((_resolve, reject) => {
      requestSignal = init?.signal ?? undefined;
      requestSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }),
  });
  mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabelText('Describe the skill you want Copilot to create').fill('Close this editor while generating.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(requestSignal?.aborted).toBe(true);
});

it('compares two versions and saves an edit against the latest version', async () => {
  const edited = conventionsMd('Use tabs and early returns.\n');
  const posts: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner, conventions),
    'GET /api/settings/skills/repo-conventions-id': () =>
      json(detailOf(conventions, [summary(2, { note: 'tighten error rules', hiddenCharacters: 1 }), summary(1)])),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use **tabs**.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => json(versionOf(1, [{ path: 'SKILL.md', text: spaces }], 'Use spaces.\n', {
      license: 'MIT', compatibility: 'Node 24', metadata: { team: 'platform' }, allowedTools: 'Bash Read',
    })),
    'GET /api/settings/skills/repo-conventions-id/versions/3': () =>
      json(versionOf(3, [{ path: 'SKILL.md', text: edited }], 'Use tabs and early returns.\n')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      posts.push(body);
      return saved(conventions, 3);
    },
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await vi.waitFor(() => expect(root.querySelector('.skill-body strong')?.textContent).toBe('tabs'));
  expect(field(root, 'Name')).toBe('repo-conventions');
  expect(field(root, 'Description')).toBe('Coding conventions for acme services');
  expect(field(root, 'License')).toBeUndefined();
  expect(root.textContent).not.toContain('Advisory');
  expect(texts(root, '.files li')).toEqual(['SKILL.md']);
  const history = texts(root, '.history li');
  expect(history).toHaveLength(2);
  expect(history[0]).toContain('v2');
  expect(history[0]).toContain('tighten error rules');
  expect(history[0]).toContain('1 hidden character');
  expect(root.querySelector('.history time')?.getAttribute('datetime')).toBe(at);

  await page.getByRole('button', { name: 'Compare v1 → v2' }).click();
  await vi.waitFor(() => expect(texts(change(root, 'SKILL.md'), 'del')).toEqual(['Use spaces.']));
  expect(texts(change(root, 'SKILL.md'), 'ins')).toEqual(['Use tabs.']);

  await page.getByRole('combobox', { name: 'Version' }).selectOptions('v1');
  await vi.waitFor(() => expect(field(root, 'License')).toBe('MIT'));
  expect(field(root, 'Compatibility')).toBe('Node 24');
  expect(field(root, 'Metadata: team')).toBe('platform');
  expect(field(root, 'Allowed tools')).toContain('Bash Read');
  expect(field(root, 'Allowed tools')).toContain("Advisory: only a role's BYOC loadout grants tools.");
  expect(root.textContent).not.toContain('Compare v');
  expect(root.querySelector('del')).toBeNull();

  await page.getByRole('button', { name: 'Edit' }).click();
  await expect.element(page.getByLabelText('SKILL.md')).toHaveValue(tabs);
  await page.getByLabelText('SKILL.md').fill(edited);
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v3.'));
  expect(posts).toEqual([{ baseVersion: 2, files: [{ path: 'SKILL.md', text: edited }] }]);
});

// repo-conventions as the editor opens it, at v2. Each `saveElsewhere` adds the next version, with another SKILL.md and a notes file,
// as another save would while the draft is open.
function serveConflict(posts: unknown[]) {
  let latest = 2;
  const elsewhere = (line: string): SkillFile[] =>
    [{ path: 'SKILL.md', text: conventionsMd(`${line}\n`) }, { path: 'notes.md', text: 'Keep it short.\n' }];
  const stored = new Map<number, SkillFile[]>([
    [2, [{ path: 'SKILL.md', text: tabs }]],
    [3, elsewhere('Use tabs and short functions.')],
    [4, elsewhere('Use tabs and short functions everywhere.')],
  ]);
  const current = () =>
    detailOf({ ...conventions, latestVersion: latest }, Array.from({ length: latest }, (_, index) => summary(latest - index)));
  const version = (number: number) => () => json(versionOf(number, stored.get(number)!, 'Use tabs.\n'));
  const wire = serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(current()),
    'GET /api/settings/skills/repo-conventions-id/versions/2': version(2),
    'GET /api/settings/skills/repo-conventions-id/versions/3': version(3),
    'GET /api/settings/skills/repo-conventions-id/versions/4': version(4),
    'GET /api/settings/skills/repo-conventions-id/versions/5': version(5),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      posts.push(body);
      const { baseVersion, files } = body as { baseVersion: number; files: SkillFile[] };
      if (baseVersion !== latest) return problem(409, 'SKILL_CHANGED');
      if (!JSON.stringify(files).includes('name: repo-conventions')) {
        return problem(422, 'INVALID_SKILL', { fields: [{ field: 'name', code: 'NAME_MISMATCH' }] });
      }
      latest += 1;
      stored.set(latest, files);
      return json({ detail: current(), version: latest, created: true }, 201);
    },
  });
  return { wire, saveElsewhere: () => { latest += 1; } };
}
const baseVersions = (posts: unknown[]) => posts.map((post) => (post as { baseVersion: number }).baseVersion);

it('compares a parked skill with a newer bundle without losing its base, files, selection or note', async () => {
  const posts: unknown[] = [];
  const { saveElsewhere } = serveConflict(posts);
  const root = mountSkills();
  const main = conventionsMd('Use early returns.\n');
  await open(root, conventions.name);
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(main);
  await page.getByLabelText('Add files…').upload([new File(['Original'], 'example.md'), new File([new Uint8Array([0])], 'data.bin')]);
  await page.getByLabelText('Note').fill('Add an example');
  await page.getByRole('tab', { name: 'Bundle files' }).click();
  await page.getByRole('button', { name: 'example.md' }).click();
  const selected = page.getByLabelText('Edit example.md');
  await selected.fill('Updated example');
  await page.getByRole('button', { name: 'Back to skills' }).click();
  saveElsewhere();
  await open(root, conventions.name);
  const overwrite = page.getByRole('button', { name: 'Save on top of v3' });
  await expect.element(overwrite).toBeVisible();
  expect(texts(change(root, 'SKILL.md'), 'del')).toEqual(['Use tabs and short functions.']);
  expect(texts(change(root, 'SKILL.md'), 'ins')).toEqual(['Use early returns.']);
  expect(texts(change(root, 'example.md'), 'ins')).toEqual(['Updated example']);
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(page.getByLabelText('Note')).toHaveValue('Add an example');
  await page.getByRole('tab', { name: 'Bundle files' }).click();
  await expect.element(selected).toHaveValue('Updated example');
  await page.getByRole('button', { name: 'Review against v3' }).click();
  await expect.element(overwrite).toBeVisible();
  await page.getByRole('button', { name: 'Back to skills' }).click();
  await open(root, conventions.name);
  await expect.element(page.getByText('Draft · base v2')).toBeVisible();
  expect(posts).toEqual([]);
  await overwrite.click();
  await expect.element(page.getByText('Saved repo-conventions v4.')).toBeVisible();
  expect(posts).toEqual([{ baseVersion: 3, note: 'Add an example', files: [
    { path: 'SKILL.md', text: main }, { path: 'example.md', text: 'Updated example' }, { path: 'data.bin', base64: 'AA==' },
  ] }]);
});

it('compares a draft with the version saved meanwhile, and saves the draft on top of it', async () => {
  const posts: unknown[] = [];
  const { saveElsewhere } = serveConflict(posts);
  const draft = conventionsMd('Use tabs and early returns.\n');
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(draft);
  await page.getByLabelText('Note').fill('Early returns');
  saveElsewhere();
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('A newer version (v3) was saved.'));
  // The comparison runs from v3 to the draft: saving it would replace v3's line, and drop the file v3 added.
  expect(texts(change(root, 'SKILL.md'), 'del')).toEqual(['Use tabs and short functions.']);
  expect(texts(change(root, 'SKILL.md'), 'ins')).toEqual(['Use tabs and early returns.']);
  expect(texts(change(root, 'notes.md'), 'del')).toEqual(['Keep it short.']);
  // Only the comparison shows, so it describes exactly what saving on top sends.
  expect(root.querySelector('textarea')).toBeNull();
  expect(texts(root.querySelector('.conflict'), 'button')).toEqual(['Save on top of v3', 'Keep editing', 'Discard draft']);
  await page.getByRole('button', { name: 'Save on top of v3' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v4.'));
  const sent = { files: [{ path: 'SKILL.md', text: draft }], note: 'Early returns' };
  expect(posts).toEqual([{ baseVersion: 2, ...sent }, { baseVersion: 3, ...sent }]);
  await expect.element(page.getByRole('combobox', { name: 'Version' })).toHaveValue('v4');
  expect(root.querySelector('textarea')).toBeNull();
  expect(root.textContent).not.toContain('Save on top of');
});

it('keeps editing a draft after a newer version was saved, and saves the edits on top of it', async () => {
  const posts: unknown[] = [];
  const { saveElsewhere } = serveConflict(posts);
  const draft = conventionsMd('Use tabs and early returns.\n');
  const merged = conventionsMd('Use tabs, short functions and early returns.\n');
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(draft);
  await page.getByLabelText('Add files…').upload(new File(['exit 0'], 'check.sh'));
  await expect.element(page.getByRole('button', { name: 'Remove check.sh' })).toBeVisible();
  await page.getByLabelText('Note').fill('Early returns');
  saveElsewhere();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  // The editor opens on the draft: its SKILL.md, its other files and its note.
  await expect.element(page.getByLabelText('SKILL.md', { exact: true })).toHaveValue(draft);
  await expect.element(page.getByRole('button', { name: 'Remove check.sh' })).toBeVisible();
  await expect.element(page.getByLabelText('Note')).toHaveValue('Early returns');
  expect(root.querySelector('.conflict')).toBeNull();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(merged);
  await page.getByRole('button', { name: 'Review against v3' }).click();
  expect(texts(change(root, 'SKILL.md'), 'ins')).toEqual(['Use tabs, short functions and early returns.']);
  expect(posts).toHaveLength(1);
  await page.getByRole('button', { name: 'Save on top of v3' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v4.'));
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual({
    baseVersion: 3, files: [{ path: 'SKILL.md', text: merged }, { path: 'check.sh', text: 'exit 0' }], note: 'Early returns',
  });
  await expect.element(page.getByRole('combobox', { name: 'Version' })).toHaveValue('v4');
  expect(root.querySelector('textarea')).toBeNull();
});

it('compares the draft again when another version was saved before it landed on top', async () => {
  const posts: unknown[] = [];
  const { saveElsewhere } = serveConflict(posts);
  const draft = conventionsMd('Use tabs and early returns.\n');
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(draft);
  saveElsewhere();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.element(page.getByRole('button', { name: 'Save on top of v3' })).toBeVisible();
  saveElsewhere();
  await page.getByRole('button', { name: 'Save on top of v3' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('A newer version (v4) was saved.'));
  expect(texts(change(root, 'SKILL.md'), 'del')).toEqual(['Use tabs and short functions everywhere.']);
  expect(root.querySelector('textarea')).toBeNull();
  expect(texts(root.querySelector('.conflict'), 'button')).toEqual(['Save on top of v4', 'Keep editing', 'Discard draft']);
  // The save target is now v4, but the original draft is still based on v2.
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(page.getByLabelText('SKILL.md', { exact: true })).toHaveValue(draft);
  await expect.element(page.getByText('Draft · base v2')).toBeVisible();
  await page.getByRole('button', { name: 'Review against v4' }).click();
  await page.getByRole('button', { name: 'Save on top of v4' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v5.'));
  expect(baseVersions(posts)).toEqual([2, 3, 4]);
  expect(posts.at(-1)).toEqual({ baseVersion: 4, files: [{ path: 'SKILL.md', text: draft }] });
});

it('discards a draft after a newer version was saved, and sends nothing more', async () => {
  const posts: unknown[] = [];
  const { wire, saveElsewhere } = serveConflict(posts);
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(conventionsMd('Use tabs and early returns.\n'));
  saveElsewhere();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.element(page.getByRole('button', { name: 'Save on top of v3' })).toBeVisible();
  await page.getByRole('button', { name: 'Discard draft' }).click();
  await expect.element(page.getByRole('combobox', { name: 'Version' })).toHaveValue('v3');
  expect(root.querySelector('textarea')).toBeNull();
  expect(root.textContent).not.toContain('A newer version');
  expect(posts).toHaveLength(1);
  expect(wire.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('keeps a draft in the editor when saving it on top of the newer version is refused', async () => {
  const posts: unknown[] = [];
  const { saveElsewhere } = serveConflict(posts);
  const renamed = tabs.replace('name: repo-conventions', 'name: conventions');
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(renamed);
  await page.getByLabelText('Note').fill('Rename');
  saveElsewhere();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Save on top of v3' }).click();
  await vi.waitFor(() => expect(alertText(root)).toContain('The skill wasn\'t saved. Fix these problems, then try again.'));
  expect(texts(root.querySelector('[role=alert]'), 'li')).toEqual([fieldMessage({ field: 'name', code: 'NAME_MISMATCH' })]);
  expect(baseVersions(posts)).toEqual([2, 3]);
  expect(root.textContent).not.toContain('Save on top of');
  // The editor holds the draft, not the version it opened, and saves on top of v3.
  await expect.element(page.getByLabelText('SKILL.md', { exact: true })).toHaveValue(renamed);
  await expect.element(page.getByLabelText('Note')).toHaveValue('Rename');
  await page.getByLabelText('SKILL.md', { exact: true }).fill(tabs);
  await page.getByRole('button', { name: 'Review against v3' }).click();
  await page.getByRole('button', { name: 'Save on top of v3' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v4.'));
  expect(posts.at(-1)).toEqual({ baseVersion: 3, files: [{ path: 'SKILL.md', text: tabs }], note: 'Rename' });
});

it('saves an edit as a new version, says when nothing changed and reloads after cancelling', async () => {
  let latest = 2;
  const posts: unknown[] = [];
  const files = [{ path: 'SKILL.md', text: tabs }, { path: 'scripts/check.sh', text: 'exit 0' }];
  const wire = serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf({ ...conventions, latestVersion: latest },
      Array.from({ length: latest }, (_, index) => summary(latest - index)))),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, files, 'Use tabs.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/3': () => json(versionOf(3, files, 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      posts.push(body);
      const created = latest === 2;
      latest = 3;
      return json({ detail: detailOf({ ...conventions, latestVersion: 3 }, [summary(3), summary(2), summary(1)]), version: 3, created },
        created ? 201 : 200);
    },
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect.element(page.getByRole('button', { name: 'Generate with AI' })).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('Describe the skill you want Copilot to create')).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Remove scripts/check.sh' })).toBeVisible();
  await page.getByLabelText('Note').fill('Add a check');
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v3.'));
  await expect.element(page.getByRole('combobox', { name: 'Version' })).toHaveValue('v3');
  expect(posts).toEqual([{ baseVersion: 2, files, note: 'Add a check' }]);

  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Nothing changed: repo-conventions v3 already has these files.'));
  expect(posts[1]).toEqual({ baseVersion: 3, files });

  const reads = () => wire.mock.calls.filter(([url]) => url === '/api/settings/skills/repo-conventions-id').length;
  const before = reads();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByLabelText('SKILL.md')).not.toBeInTheDocument();
  await vi.waitFor(() => expect(reads()).toBe(before + 1));
});

it('compares added, removed, binary and oversized files', async () => {
  const lines = (line: string) => `${line}\n`.repeat(2001);
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [
      { path: 'SKILL.md', text: tabs }, { path: 'big.txt', text: lines('y') }, { path: 'empty.txt', text: '' },
      { path: 'logo.png', base64: 'AAAB' }, { path: 'same.txt', text: 'same' }, { path: 'scripts/new.sh', text: 'echo new' },
    ], 'Use tabs.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => json(versionOf(1, [
      { path: 'SKILL.md', text: spaces }, { path: 'big.txt', text: lines('x') }, { path: 'logo.png', base64: 'AAAA' },
      { path: 'same.txt', text: 'same' }, { path: 'scripts/old.sh', text: 'echo old' },
    ], 'Use spaces.\n')),
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Compare v1 → v2' }).click();
  await vi.waitFor(() => expect(change(root, 'scripts/old.sh')).toBeDefined());
  expect(texts(root.querySelector('.comparison'), 'h4'))
    .toEqual(['SKILL.md', 'big.txt', 'empty.txt', 'logo.png', 'scripts/new.sh', 'scripts/old.sh']);
  expect(change(root, 'big.txt')?.textContent).toContain('Too large to compare');
  expect(change(root, 'logo.png')?.textContent).toContain('Binary file changed.');
  expect(texts(change(root, 'scripts/new.sh'), 'ins')).toEqual(['echo new']);
  expect(texts(change(root, 'scripts/new.sh'), 'del')).toEqual([]);
  expect(texts(change(root, 'scripts/old.sh'), 'del')).toEqual(['echo old']);
  expect(texts(change(root, 'scripts/old.sh'), 'ins')).toEqual([]);
  // An added empty file has no lines, but its line endings didn't change either.
  expect(change(root, 'empty.txt')?.textContent).not.toContain('Line endings changed.');
});

const crlf = (text: string) => text.replaceAll('\n', '\r\n');

it.each(['Bundle files', 'Edit'])('keeps each file’s original line endings through edits and undo in %s', async (layer) => {
  const original = [
    { path: 'SKILL.md', text: crlf(spaces) },
    { path: 'rules.md', text: 'One\r\nTwo\nThree\r\n' },
    { path: 'undo.txt', text: 'First\nSecond\r\nLast\n' },
    { path: 'lf.txt', text: 'Start\n' },
  ];
  const posts: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, original, 'Use spaces.')),
    'GET /api/settings/skills/repo-conventions-id/versions/3': () => json(versionOf(3, original, 'Use tabs.')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => { posts.push(body); return saved(conventions, 3); },
  });
  await open(mountSkills(), conventions.name);
  await page.getByRole('tab', { name: layer, exact: true }).click();
  const bundle = layer === 'Bundle files';
  await page.getByLabelText(bundle ? 'Edit SKILL.md' : 'SKILL.md', { exact: true }).fill(tabs);
  const companion = async (path: string) => {
    if (bundle) await page.getByRole('button', { name: path, exact: true }).click();
    return page.getByLabelText(`Edit ${path}`);
  };
  await (await companion('rules.md')).fill('One\nTwo changed\nThree\n');
  await (await companion('lf.txt')).fill('End\n');
  const undo = await companion('undo.txt');
  await undo.click();
  await userEvent.keyboard('Z{Backspace}');
  await expect.element(undo).toHaveValue('First\nSecond\nLast\n');
  await page.getByRole('button', { name: bundle ? 'Save bundle' : 'Save', exact: true }).click();
  await expect.element(page.getByText('Saved repo-conventions v3.')).toBeVisible();
  expect(posts).toEqual([{ baseVersion: 2, files: [
    { path: 'SKILL.md', text: crlf(tabs) },
    { path: 'rules.md', text: 'One\r\nTwo changed\r\nThree\r\n' },
    original[2], { path: 'lf.txt', text: 'End\n' },
  ] }]);
});

it('keeps CRLF line endings through an edit and compares only the changed line', async () => {
  const stored = new Map([[1, crlf(spaces)]]);
  const posts: unknown[] = [];
  const latest = () => ({ ...conventions, latestVersion: stored.size });
  serve({
    'GET /api/settings/skills?archived=false': () => listing(latest()),
    'GET /api/settings/skills/repo-conventions-id': () =>
      json(detailOf(latest(), [...stored.keys()].reverse().map((version) => summary(version)))),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => json(versionOf(1, [{ path: 'SKILL.md', text: stored.get(1)! }], 'Use spaces.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: stored.get(2)! }], 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      posts.push(body);
      stored.set(2, (body as { files: { text: string }[] }).files[0]!.text);
      return json({ detail: detailOf(latest(), [summary(2), summary(1)]), version: 2, created: true }, 201);
    },
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  // The text area gives its text back with LF line breaks, whatever the file had.
  await page.getByLabelText('SKILL.md', { exact: true }).fill(tabs);
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v2.'));
  expect(posts).toEqual([{ baseVersion: 1, files: [{ path: 'SKILL.md', text: crlf(tabs) }] }]);
  await page.getByRole('button', { name: 'Compare v1 → v2' }).click();
  await vi.waitFor(() => expect(texts(change(root, 'SKILL.md'), 'del')).toEqual(['Use spaces.']));
  expect(texts(change(root, 'SKILL.md'), 'ins')).toEqual(['Use tabs.']);
  expect(root.textContent).not.toContain('Line endings changed.');
});

it('posts a CRLF SKILL.md unchanged after a character is typed and deleted', async () => {
  const opened = crlf(tabs);
  const posts: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: opened }], 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      posts.push(body);
      return saved(conventions, 2, false);
    },
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByLabelText('SKILL.md', { exact: true });
  const value = () => (editor.element() as HTMLTextAreaElement).value;
  await editor.click();
  await userEvent.keyboard('Z');
  await vi.waitFor(() => expect(value()).toContain('Z'));
  await userEvent.keyboard('{Backspace}');
  await vi.waitFor(() => expect(value()).not.toContain('Z'));
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Nothing changed: repo-conventions v2 already has these files.'));
  expect(posts).toEqual([{ baseVersion: 2, files: [{ path: 'SKILL.md', text: opened }] }]);
});

// Serves one version of repo-conventions with the given SKILL.md, and saves a post as a new version only when its text differs.
function serveEditable(stored: string, posts: unknown[]) {
  const textOf = (body: unknown) => (body as { files: { text: string }[] }).files[0]!.text;
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: stored }], 'Use tabs.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/3': () =>
      json(versionOf(3, [{ path: 'SKILL.md', text: textOf(posts.at(-1)) }], 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      posts.push(body);
      const changed = textOf(body) !== stored;
      return saved(conventions, changed ? 3 : 2, changed);
    },
  });
}

it('posts an untouched SKILL.md with mixed line endings exactly as it came', async () => {
  const opened = '---\r\nname: repo-conventions\r\ndescription: Coding conventions for acme services\n---\nUse tabs.\n';
  const posts: unknown[] = [];
  serveEditable(opened, posts);
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Nothing changed: repo-conventions v2 already has these files.'));
  expect(posts).toEqual([{ baseVersion: 2, files: [{ path: 'SKILL.md', text: opened }] }]);
});

it('gives an edited SKILL.md the line ending most of its line breaks had', async () => {
  // Every line break but one is LF.
  const mostlyLf = '---\nname: repo-conventions\ndescription: Coding conventions for acme services\n---\r\nUse tabs.\n';
  const edited = conventionsMd('Use tabs and early returns.\n');
  const posts: unknown[] = [];
  serveEditable(mostlyLf, posts);
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabelText('SKILL.md', { exact: true }).fill(edited);
  await page.getByRole('button', { name: 'Save' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v3.'));
  expect(posts).toEqual([{ baseVersion: 2, files: [{ path: 'SKILL.md', text: edited }] }]);
});

it('says when two versions differ only in line endings', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [
      { path: 'SKILL.md', text: tabs }, { path: 'notes.md', text: 'Keep it short.\n' },
    ], 'Use tabs.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => json(versionOf(1, [
      { path: 'SKILL.md', text: crlf(tabs) }, { path: 'notes.md', text: 'Keep it short.' },
    ], 'Use tabs.\n')),
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Compare v1 → v2' }).click();
  await vi.waitFor(() => expect(change(root, 'SKILL.md')?.textContent).toContain('Line endings changed.'));
  expect(change(root, 'notes.md')?.textContent).toContain('Line endings changed.');
  expect(root.querySelector('.comparison .diff')).toBeNull();
});

it('keeps built-ins read-only and explains why a skill in use cannot be deleted', async () => {
  const copy = skill('my-planner');
  const plannerMd = '---\nname: factory-planner\ndescription: Plans one piece of work\n---\nPlan.\n';
  const plannerScript = '#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: true }));\n';
  const duplicates: unknown[] = [];
  const plannerVersion = versionOf(2, [
    { path: 'SKILL.md', text: plannerMd },
    { path: 'scripts/validate-plan.mjs', text: plannerScript },
  ], 'Plan.\n',
    { name: 'factory-planner', description: 'Plans one piece of work' });
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner, conventions),
    'GET /api/settings/skills/factory-planner-id': () => json(detailOf(planner, [
      summary(2, {
        author: 'release', sourceRelease: '0.3.0',
        files: [
          { path: 'SKILL.md', encoding: 'text', bytes: plannerMd.length },
          { path: 'scripts/validate-plan.mjs', encoding: 'text', bytes: plannerScript.length },
        ],
      }),
      summary(1, { author: 'release', sourceRelease: '0.2.0' }),
    ])),
    'GET /api/settings/skills/factory-planner-id/versions/2': () => json(plannerVersion),
    'POST /api/settings/skills/factory-planner-id/duplicate': (body) => {
      duplicates.push(body);
      return saved(copy, 1);
    },
    'GET /api/settings/skills/my-planner-id': () => json(detailOf(copy, [summary(1, { note: 'Duplicated from factory-planner v2' })])),
    'GET /api/settings/skills/my-planner-id/versions/1': () => json({ ...plannerVersion, version: 1 }),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n')),
    'DELETE /api/settings/skills/repo-conventions-id': () => problem(409, 'SKILL_IN_USE'),
  });
  const root = mountSkills();
  await open(root, 'factory-planner');
  await expect.element(page.getByText('Built-in skills are read-only. Duplicate one to change it.')).toBeVisible();
  expect(texts(root, '.files li')).toEqual(['SKILL.md', 'scripts/validate-plan.mjs']);
  expect(chips(root.querySelector('.skill-head')!)).toContain('built-in');
  const buttons = () => [...root.querySelectorAll('main button')].map((button) => button.textContent);
  for (const action of ['Edit', 'Archive', 'Restore', 'Delete']) expect(buttons()).not.toContain(action);
  await page.getByLabelText('Name for the copy').fill('my-planner');
  await page.getByRole('button', { name: 'Duplicate' }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('my-planner'));
  expect(duplicates).toEqual([{ name: 'my-planner' }]);
  await expect.element(page.getByRole('button', { name: 'Edit' })).toBeVisible();
  expect(root.textContent).not.toContain('Built-in skills are read-only.');

  await page.getByRole('button', { name: 'Back to skills' }).click();
  await open(root, 'repo-conventions');
  // A default loadout can pick the skill up after the page read it, so the server can still refuse the delete.
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('Remove it from your default loadouts first.'));
  expect(root.querySelector('h2')?.textContent).toBe('repo-conventions');
});

it('archives, restores and deletes an owner skill', async () => {
  let listed = [planner, conventions];
  const writes: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(...listed),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/archive': (body) => {
      writes.push(['archive', body]);
      return json(detailOf({ ...conventions, archived: true }));
    },
    'POST /api/settings/skills/repo-conventions-id/restore': (body) => {
      writes.push(['restore', body]);
      return json(detailOf(conventions));
    },
    'DELETE /api/settings/skills/repo-conventions-id': (body) => {
      writes.push(['delete', body]);
      listed = [planner];
      return new Response(null, { status: 204 });
    },
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('button', { name: 'Archive' }).click();
  await vi.waitFor(() => expect(chips(root.querySelector('.skill-head')!)).toContain('archived'));
  await page.getByRole('button', { name: 'Restore' }).click();
  await vi.waitFor(() => expect(chips(root.querySelector('.skill-head')!)).not.toContain('archived'));
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await vi.waitFor(() => {
    expect(rowOf(root, 'factory-planner')).toBeDefined();
    expect(rowOf(root, 'repo-conventions')).toBeUndefined();
  });
  expect(writes).toEqual([['archive', undefined], ['restore', undefined], ['delete', undefined]]);
});

it('offers delete only for a skill no default loadout uses, and only after a confirmation', async () => {
  const notes = skill('team-notes');
  const notesMd = '---\nname: team-notes\ndescription: About team-notes\n---\nNotes.\n';
  const deletes: string[] = [];
  let listed = [conventions, notes];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(...listed),
    'GET /api/settings/skills/team-notes-id': () => json({ ...detailOf(notes, [summary(1)]), references: { defaultLoadouts: 2 } }),
    'GET /api/settings/skills/team-notes-id/versions/1': () => json(versionOf(1, [{ path: 'SKILL.md', text: notesMd }], 'Notes.\n',
      { name: 'team-notes', description: 'About team-notes' })),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n')),
    'DELETE /api/settings/skills/repo-conventions-id': () => {
      deletes.push('repo-conventions');
      listed = [notes];
      return new Response(null, { status: 204 });
    },
  });
  const root = mountSkills();
  await open(root, 'team-notes');
  await expect.element(page.getByText('It\'s in a default loadout. Remove it there before deleting.')).toBeVisible();
  expect([...root.querySelectorAll('main button')].map((button) => button.textContent)).not.toContain('Delete');
  await page.getByRole('tab', { name: /History & Diffs/ }).click();
  await expect.element(page.getByText(/Only v1 exists/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Diff v/ })).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'Back to skills' }).click();
  await open(root, 'repo-conventions');
  expect(root.textContent).not.toContain('It\'s in a default loadout.');
  const prompt = 'Delete repo-conventions and all its versions? This can\'t be undone.';
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.element(page.getByText(prompt)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByText(prompt)).not.toBeInTheDocument();
  expect(document.activeElement?.textContent).toBe('Delete');
  expect(deletes).toEqual([]);
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await vi.waitFor(() => {
    expect(rowOf(root, 'team-notes')).toBeDefined();
    expect(rowOf(root, 'repo-conventions')).toBeUndefined();
  });
  expect(deletes).toEqual(['repo-conventions']);
});

it('explains why a copy could not be made', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/duplicate': (body) => (body as { name: string }).name === 'factory-planner'
      ? problem(409, 'SKILL_NAME_TAKEN', { existingId: 'factory-planner-id' })
      : problem(422, 'INVALID_SKILL', { fields: [{ field: 'name', code: 'NAME_INVALID' }] }),
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByLabelText('Name for the copy').fill('factory-planner');
  await page.getByRole('button', { name: 'Duplicate' }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('A skill with this name already exists. Choose another name.'));
  await page.getByLabelText('Name for the copy').fill('Repo Conventions');
  await page.getByRole('button', { name: 'Duplicate' }).click();
  await vi.waitFor(() => expect(alertText(root)).toContain(fieldMessage({ field: 'name', code: 'NAME_INVALID' })));
});

it('checks a copy\'s name before asking for the copy, and explains a name the server refuses', async () => {
  const duplicates: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/duplicate': (body) => {
      duplicates.push(body);
      return problem(400, 'INVALID_REQUEST');
    },
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  const nameInvalid = fieldMessage({ field: 'name', code: 'NAME_INVALID' });
  for (const name of ['My Copy', 'copy-', 'my--copy', '-copy']) {
    await page.getByLabelText('Name for the copy').fill(name);
    await page.getByRole('button', { name: 'Duplicate' }).click();
    await vi.waitFor(() => expect(alertText(root)).toBe(nameInvalid));
  }
  // The server's own check of the name gives the same sentence, not a session problem. Only this name was ever sent.
  await page.getByLabelText('Name for the copy').fill('my-copy');
  await page.getByRole('button', { name: 'Duplicate' }).click();
  await vi.waitFor(() => expect(duplicates).toEqual([{ name: 'my-copy' }]));
  await vi.waitFor(() => expect(alertText(root)).toBe(nameInvalid));
});

it('closes a delete confirmation when editing starts', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n')),
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  const prompt = 'Delete repo-conventions and all its versions? This can\'t be undone.';
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.element(page.getByText(prompt)).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect.element(page.getByLabelText('SKILL.md', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByRole('button', { name: 'Edit' })).toBeEnabled();
  expect(root.textContent).not.toContain(prompt);
  await expect.element(page.getByRole('button', { name: 'Delete', exact: true })).toHaveAttribute('aria-expanded', 'false');
});

it.each([
  ['signed out', () => problem(401, 'AUTH_REQUIRED'), 'Signed out. Use Settings to sign in.'],
  ['not the instance owner', () => problem(403, 'ACCESS_DENIED'), 'Only the instance owner can manage skills.'],
  ['offline', () => { throw new TypeError('Failed to fetch'); }, 'That action could not be completed. Check your session or try again.'],
])('explains why skills cannot be listed when %s', async (_, reply, message) => {
  serve({ 'GET /api/settings/skills?archived=false': reply });
  const root = mountSkills();
  await vi.waitFor(() => expect(alertText(root)).toBe(message));
});

it.each([
  ['is gone', () => problem(404, 'NOT_FOUND')],
  ['cannot be reached', () => { throw new TypeError('Failed to fetch'); }],
])('reports a skill that %s and goes back to the list', async (_, reply) => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': reply,
  });
  const root = mountSkills();
  await page.getByRole('button', { name: 'repo-conventions', exact: true }).click();
  await vi.waitFor(() => expect(alertText(root)).toBe('That action could not be completed. Check your session or try again.'));
  expect(root.querySelector('h2')?.textContent).toBe('Skill');
  await page.getByRole('button', { name: 'Back to skills' }).click();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined());
});

it('filters the binder by origin and inspects a built-in from the field guide', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner, conventions),
    'GET /api/settings/skills/factory-planner-id': () => json(detailOf(planner, [summary(2, { author: 'release', sourceRelease: '0.3.0' })])),
    'GET /api/settings/skills/factory-planner-id/versions/2': () => json(versionOf(
      2,
      [{ path: 'SKILL.md', text: '---\nname: factory-planner\ndescription: Plans one piece of work\n---\n1. Call `get_run_context`.\n' }],
      '1. Call `get_run_context`.\n',
      { name: 'factory-planner', description: 'Plans one piece of work' },
    )),
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined());
  expect(root.querySelector('.guide-plate .qc-stamp')?.textContent).toBe('INSPECT');
  await page.getByRole('button', { name: 'Built-in (1)' }).click();
  expect(rowOf(root, 'factory-planner')).toBeDefined();
  expect(rowOf(root, 'repo-conventions')).toBeUndefined();
  await page.getByRole('button', { name: 'Custom (1)' }).click();
  expect(rowOf(root, 'repo-conventions')).toBeDefined();
  expect(rowOf(root, 'factory-planner')).toBeUndefined();
  await page.getByRole('button', { name: 'All (2)' }).click();
  expect(rowOf(root, 'factory-planner')).toBeDefined();

  await page.getByRole('button', { name: 'Inspect plate' }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('factory-planner'));
  await vi.waitFor(() => expect(root.querySelector('.skill .qc-stamp')?.textContent).toBe('PASSED'));
  expect(root.querySelector('.callouts')?.textContent).toContain('1 ordered step');
});

it('keeps a new skill open if the owner declines to discard it from the index', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.')),
  });
  mountSkills();
  const keep = page.getByRole('button', { name: 'Keep editing' });
    await page.getByRole('button', { name: 'New skill' }).click();
    await page.getByLabelText('SKILL.md', { exact: true }).fill('New draft');
    await page.getByRole('button', { name: conventions.name, exact: true }).click();
    await keep.click();
    await expect.element(page.getByLabelText('SKILL.md', { exact: true })).toHaveValue('New draft');
    await page.getByLabelText('Archived').click();
    await keep.click();
    await expect.element(page.getByLabelText('Archived')).not.toBeChecked();
    await expect.element(page.getByLabelText('SKILL.md', { exact: true })).toHaveValue('New draft');
    await page.getByRole('button', { name: conventions.name, exact: true }).click();
    await page.getByRole('button', { name: 'Discard skill' }).click();
    await expect.element(page.getByRole('tab', { name: 'Playbook' })).toBeVisible();
});

it('restores a companion and version note when reopening the same bundle, but not after discard', async () => {
  await page.viewport(1440, 900);
  const body = '[Notes](notes.md) [More](missing.md)';
  const files = [{ path: 'SKILL.md', text: conventionsMd(body) }, { path: 'notes.md', text: 'Original' }];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions, planner),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, files, body)),
    'GET /api/settings/skills/factory-planner-id': () => json(detailOf(planner)),
    'GET /api/settings/skills/factory-planner-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: 'Planner' }], 'Planner')),
  });
  const root = mountSkills();
  await open(root, conventions.name);
  await page.getByRole('tab', { name: 'References' }).click();
  await expect.element(page.getByText('Not found: missing.md')).toBeVisible();
  await page.getByRole('button', { name: 'notes.md' }).click();
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await page.getByRole('button', { name: 'Tree', exact: true }).click();
  const field = page.getByLabelText('Edit notes.md');
  await field.fill('Draft for conventions');
  await page.getByRole('tab', { name: 'Edit', exact: true }).click();
  await page.getByLabelText('Note').fill('Clarify examples');
  await page.getByRole('tab', { name: 'Bundle files' }).click();
  await open(root, planner.name);
  await page.getByRole('tab', { name: 'Bundle files' }).click();
  await expect.element(page.getByRole('button', { name: 'List', exact: true })).not.toBeInTheDocument();
  await expect.element(field).not.toBeInTheDocument();
  await open(root, conventions.name);
  await expect.element(field).toHaveValue('Draft for conventions');
  await page.getByRole('tab', { name: 'Edit', exact: true }).click();
  await expect.element(page.getByLabelText('Note')).toHaveValue('Clarify examples');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await expect.element(field).toHaveValue('Original');
});

it('switches full paths in the focused bundle editor without losing the text or its display settings', async () => {
  await page.viewport(1440, 900);
  const files = [
    { path: 'SKILL.md', text: tabs },
    { path: 'docs/example.md', text: 'Documentation' },
    { path: 'references/example.md', text: 'Reference' },
  ];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, files, 'Use tabs.')),
  });
  await open(mountSkills(), conventions.name);
  await page.getByRole('tab', { name: 'Bundle files' }).click();
  const nav = page.getByRole('navigation', { name: 'File paths' });
  await nav.getByRole('button', { name: 'docs/example.md' }).click();
  const docs = page.getByLabelText('Edit docs/example.md');
  await docs.fill('Unsaved example');
  const size = getComputedStyle(docs.element()).fontSize;
  await nav.getByRole('button', { name: 'references/example.md' }).click();
  await page.getByRole('button', { name: 'Wrap lines' }).click();
  await page.getByRole('button', { name: 'Larger text' }).click();
  await page.getByRole('button', { name: 'Focus file' }).click();
  await expect.element(nav).not.toBeInTheDocument();
  const tabsList = page.getByRole('tablist', { name: 'Open bundle files' });
  await tabsList.getByRole('tab', { name: 'references/example.md' }).click();
  await userEvent.keyboard('{ArrowLeft}');
  await expect.element(docs).toHaveValue('Unsaved example');
  expect(getComputedStyle(docs.element()).whiteSpace).toBe('pre');
  expect(parseFloat(getComputedStyle(docs.element()).fontSize)).toBeGreaterThan(parseFloat(size));
  await userEvent.keyboard('{Escape}');
  await expect.element(nav).toBeVisible();
  await expect.element(page.getByRole('separator', { name: 'Bundle tree width' })).toBeVisible();
  await tabsList.getByRole('tab', { name: 'references/example.md' }).click();
  await expect.element(page.getByLabelText('Edit references/example.md')).toHaveValue('Reference');
});

it('recovers from an unavailable inspection and labels the version actually checked', async () => {
  const { inspectBundle } = await import('./inspection.js');
  vi.mocked(inspectBundle).mockRejectedValueOnce(new Error('Inspection unavailable'));
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.')),
  });
  await open(mountSkills(), conventions.name);
  await page.getByRole('tab', { name: 'Inspection' }).click();
  await expect.element(page.getByRole('heading', { name: 'Version 2 inspection' })).toBeVisible();
  await expect.element(page.getByRole('alert')).toMatchTextContent('Inspection unavailable');
  await page.getByRole('button', { name: 'Inspect again' }).click();
  await expect.element(page.getByText('Inspection complete')).toBeVisible();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('inspects a historical version without labeling or saving it as the open draft', async () => {
  const historical = [{ path: 'SKILL.md', text: spaces }];
  const original = [{ path: 'SKILL.md', text: tabs }, { path: 'note.md', text: 'Original' }];
  const saves: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => json(versionOf(1, historical, 'Use spaces.')),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, original, 'Use tabs.')),
    'POST /api/settings/skills/repo-conventions-id/versions': (payload) => { saves.push(payload); return saved(conventions, 3); },
    'GET /api/settings/skills/repo-conventions-id/versions/3': () => json(versionOf(3, original, 'Use tabs.')),
  });
  await open(mountSkills(), conventions.name);
  const files = page.getByRole('tab', { name: 'Bundle files' });
  await files.click();
  await page.getByRole('button', { name: 'note.md' }).click();
  const note = page.getByLabelText('Edit note.md');
  const draft = '[Draft reference](missing.md)';
  await note.fill(draft);
  await page.getByRole('tab', { name: /History & Diffs/ }).click();
  await page.getByRole('button', { name: 'Open v1' }).click();
  await page.getByRole('button', { name: 'Diff v1 → v2' }).click();
  await expect.element(page.getByRole('heading', { name: 'Changes from v1 to v2' })).toBeVisible();
  const history = page.getByRole('tabpanel', { name: /History & Diffs/ });
  await expect.element(history.getByText('Original', { exact: true })).toBeVisible();
  expect(history.element().textContent).not.toContain('Draft reference');
  await page.getByRole('tab', { name: 'Inspection' }).click();
  await expect.element(page.getByRole('heading', { name: 'Version 1 inspection' })).toBeVisible();
  await expect.element(page.getByText(/0 unresolved local links/)).toBeVisible();
  const save = page.getByRole('button', { name: 'Save bundle' });
  await expect.element(save).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Return to draft' }).click();
  await expect.element(page.getByRole('heading', { name: 'Draft inspection' })).toBeVisible();
  await expect.element(page.getByText(/1 unresolved local links.*missing\.md/)).toBeVisible();
  await files.click();
  await expect.element(note).toHaveValue(draft);
  await save.click();
  await expect.element(page.getByText('Saved repo-conventions v3.')).toBeVisible();
  expect(saves).toEqual([{ baseVersion: 2, files: [original[0], { path: 'note.md', text: draft }] }]);
});

it('keeps one draft per path and publishes the whole inspected bundle once', async () => {
  const { inspectBundle } = await import('./inspection.js');
  const inspect = vi.mocked(inspectBundle);
  inspect.mockClear();
  const body = '[Read notes](references/lib/notes.md)\n';
  const original = [
    { path: 'SKILL.md', text: conventionsMd(body) },
    { path: 'references/lib/notes.md', text: 'First note' },
    { path: 'scripts/check.sh', text: 'sample' },
    { path: 'assets/icon.png', base64: 'AAAB' },
  ];
  const saves: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, original, body)),
    'GET /api/settings/skills/repo-conventions-id/versions/3': () => json(versionOf(3, original, body)),
    'POST /api/settings/skills/repo-conventions-id/versions': (payload) => { saves.push(payload); return saved(conventions, 3); },
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  expect(root.querySelector('.blueprint')).toBeNull();
  await page.getByRole('button', { name: 'Read notes', exact: true }).click();
  const reference = page.getByLabelText('Edit references/lib/notes.md');
  await reference.fill('Changed note');
  await page.getByRole('button', { name: 'scripts/check.sh', exact: true }).click();
  await page.getByLabelText('Edit scripts/check.sh').fill('Proposed change');
  await page.getByRole('button', { name: 'Revert file' }).click();
  await expect.element(page.getByLabelText('Edit scripts/check.sh')).toHaveValue('sample');
  await page.getByRole('button', { name: 'SKILL.md', exact: true }).click();
  const main = conventionsMd(body + 'More detail.');
  await page.getByLabelText('Edit SKILL.md').fill(main);
  expect(inspect).not.toHaveBeenCalled();
  const old = Promise.withResolvers<void>();
  inspect.mockImplementationOnce(async (_, _signal, onResult) => {
    await old.promise;
    onResult({ check: 'Size', state: 'clear', paths: [], summary: 'Obsolete result' });
  });
  await page.getByRole('tab', { name: 'Inspection' }).click();
  await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
  await page.getByRole('tab', { name: 'Bundle files' }).click();
  expect(inspect.mock.calls[0]![1].aborted).toBe(true);
  await page.getByLabelText('Edit SKILL.md').fill(main + ' ');
  await page.getByLabelText('Edit SKILL.md').fill(main);
  await page.getByRole('tab', { name: 'Inspection' }).click();
  await expect.element(page.getByText('Inspection complete', { exact: true })).toBeVisible();
  old.resolve();
  await old.promise;
  expect(root.textContent).not.toContain('Obsolete result');
  await page.getByRole('tab', { name: 'References' }).click();
  await page.getByRole('button', { name: 'references/lib/notes.md', exact: true }).click();
  await expect.element(reference).toHaveValue('Changed note');
  await page.getByRole('tab', { name: 'Edit', exact: true }).click();
  await expect.element(page.getByLabelText('SKILL.md', { exact: true })).toHaveValue(main);
  expect(saves).toHaveLength(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await vi.waitFor(() => expect(saves).toEqual([{ baseVersion: 2, files: [
    { path: 'SKILL.md', text: main }, { path: 'references/lib/notes.md', text: 'Changed note' }, original[2], original[3],
  ] }]));
  await expect.element(page.getByText('Saved repo-conventions v3.')).toBeVisible();
});

it('switches playbook layers by keyboard, inspects companion files and diffs history', async () => {
  const v2Files: SkillFile[] = [
    { path: 'SKILL.md', text: tabs },
    { path: 'scripts/check.sh', text: 'echo ok\n' },
    { path: 'assets/logo.png', base64: 'AAAB' },
  ];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions, [
      summary(2, {
        note: 'Add check script',
        hiddenCharacters: 1,
        files: [
          { path: 'SKILL.md', encoding: 'text', bytes: 96 },
          { path: 'scripts/check.sh', encoding: 'text', bytes: 8 },
          { path: 'assets/logo.png', encoding: 'base64', bytes: 3 },
        ],
      }),
      summary(1, { author: 'release' }),
    ])),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, v2Files, '## Steps\n1. Use tabs.\n## Never\n- Never use spaces.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => json(versionOf(1, [{ path: 'SKILL.md', text: spaces }], 'Use spaces.\n')),
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await vi.waitFor(() => expect(root.querySelector('.skill .qc-stamp')?.textContent).toBe('INSPECT'));
  expect(root.querySelector('.callouts')?.textContent).toContain('2 side-files mounted');

  const plateTab = page.getByRole('tab', { name: 'Playbook' });
  await plateTab.click();
  await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}');
  await expect.element(page.getByRole('tab', { name: /History & Diffs/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Diff v1 → v2' }).click();
  await vi.waitFor(() => expect(texts(change(root, 'SKILL.md'), 'ins')).toEqual(['Use tabs.']));
  await page.getByRole('button', { name: 'Open v1' }).click();
  await vi.waitFor(() => expect(page.getByRole('combobox', { name: 'Version' })).toHaveValue('v1'));

  await page.getByRole('tab', { name: /History & Diffs/ }).click();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(page.getByRole('tab', { name: /Raw SKILL\.md/ })).toHaveAttribute('aria-selected', 'true');
  expect(root.querySelector('.code-frame')?.textContent).toContain('Use spaces.');

  await userEvent.keyboard('{Home}{ArrowRight}');
  await expect.element(page.getByRole('tab', { name: /Bundle files/ })).toHaveAttribute('aria-selected', 'true');

  // Switch back to v2 to inspect text and binary companion files
  await page.getByRole('combobox', { name: 'Version' }).selectOptions('v2');
  await page.getByRole('button', { name: /scripts\/check\.sh/ }).click();
  await expect.element(page.getByLabelText('Edit scripts/check.sh')).toHaveValue('echo ok\n');
  await page.getByRole('button', { name: /assets\/logo\.png/ }).click();
  expect(root.querySelector('.file-preview')?.textContent).toContain('Binary companion asset');

  await page.getByRole('tab', { name: /Bundle files/ }).click();
  await userEvent.keyboard('{Home}');
  await expect.element(plateTab).toHaveAttribute('aria-selected', 'true');
});

it('hides an inline diff on the annotated plate and shows empty state when origin filter has no matches', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'GET /api/settings/skills/factory-planner-id': () => json(detailOf(planner, [summary(2), summary(1)])),
    'GET /api/settings/skills/factory-planner-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n')),
    'GET /api/settings/skills/factory-planner-id/versions/1': () => json(versionOf(1, [{ path: 'SKILL.md', text: spaces }], 'Use spaces.\n')),
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'factory-planner')).toBeDefined());
  await page.getByRole('button', { name: 'Custom (0)' }).click();
  expect(root.textContent).toContain('No skills match this filter.');
  await page.getByRole('button', { name: 'All (1)' }).click();
  await open(root, 'factory-planner');
  await page.getByRole('button', { name: 'Compare v1 → v2' }).click();
  await vi.waitFor(() => expect(root.querySelector('.comparison')).not.toBeNull());
  await page.getByRole('button', { name: 'Hide diff' }).click();
  expect(root.querySelector('.comparison')).toBeNull();
  expect(fieldMessage({ field: 'files[2]', code: 'PATH_INVALID' })).toContain('File 3');
  expect(fieldMessage({ field: 'x', code: 'UNKNOWN_SKILL_CODE' })).toBe('UNKNOWN_SKILL_CODE');
});

it('preserves bundle display toggles and tree width when switching away from Bundle files and returning', async () => {
  await page.viewport(1080, 720);
  const files = [
    { path: 'SKILL.md', text: tabs },
    { path: 'scripts/check.sh', text: 'echo ok\n' },
  ];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions, [
      summary(2, {
        files: [
          { path: 'SKILL.md', encoding: 'text', bytes: tabs.length },
          { path: 'scripts/check.sh', encoding: 'text', bytes: 8 },
        ],
      }),
    ])),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, files, 'Use tabs.\n')),
  });

  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('tab', { name: /Bundle files/ }).click();

  const listBtn = page.getByRole('button', { name: 'List', exact: true });
  const wrapBtn = page.getByRole('button', { name: 'Wrap lines', exact: true });
  const largerBtn = page.getByRole('button', { name: 'Larger text', exact: true });
  await expect.element(listBtn).toHaveAttribute('aria-pressed', 'false');
  await expect.element(wrapBtn).toHaveAttribute('aria-pressed', 'true');
  await expect.element(largerBtn).toHaveAttribute('aria-pressed', 'false');

  await listBtn.click();
  await wrapBtn.click();
  await largerBtn.click();

  const divider = page.getByRole('separator', { name: 'Bundle tree width' });
  const initialWidth = Number(divider.element().getAttribute('aria-valuenow'));
  divider.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await vi.waitFor(() => expect(Number(divider.element().getAttribute('aria-valuenow'))).toBeGreaterThan(initialWidth));
  const resizedWidth = divider.element().getAttribute('aria-valuenow')!;

  // Unmount SkillFileBrowser by switching to Playbook and Raw SKILL.md, then return to Bundle files.
  await page.getByRole('tab', { name: 'Playbook' }).click();
  await page.getByRole('tab', { name: /Raw SKILL\.md/ }).click();
  await page.getByRole('tab', { name: /Bundle files/ }).click();

  await expect.element(page.getByRole('button', { name: 'List', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByRole('button', { name: 'Wrap lines', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect.element(page.getByRole('button', { name: 'Larger text', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByRole('separator', { name: 'Bundle tree width' })).toHaveAttribute('aria-valuenow', resizedWidth);
});
