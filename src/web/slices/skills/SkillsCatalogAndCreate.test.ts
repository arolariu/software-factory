import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { SkillFile } from '../../../shared/slices/skills/schemas.js';
import { fieldMessage } from './api.js';
import {
  alertText, at, change, chips, chooseFolder, conventions, conventionsMd, detailOf, field, json, listing,
  mountSkills, open, otherBuiltIns, planner, problem, resetSkillsTestHarness, rowOf, saved, serve, skill,
  spaces, summary, tabs, texts, versionOf,
} from './skills-page.test-helper.js';

afterEach(resetSkillsTestHarness);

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
  const query = page.getByLabelText('Search skills');
  await expect.element(page.getByText('1 match in loaded items')).toBeVisible();
  await query.fill('repo-conventions');
  await expect.element(page.getByText(/in loaded items/)).toBeVisible();
  await page.getByRole('button', { name: 'Show more skills' }).click();
  await expect.element(query).toHaveValue('repo-conventions');
  await vi.waitFor(() => expect(chips(rowOf(root, 'repo-conventions')!)).toEqual(['v2', '2 hidden characters']));
  await query.fill('');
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
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [
      { path: 'SKILL.md', text: tabs }, { path: 'old.bin', base64: 'AAE=' },
    ], 'Use tabs.')),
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
  expect(change(root, 'SKILL.md')?.textContent).toContain('Modified');
  expect(texts(change(root, 'SKILL.md'), 'del')).toEqual(['Use tabs.']);
  expect(change(root, 'old.bin')?.textContent).toContain('Removed');
  expect(change(root, 'old.bin')?.textContent).toContain('Binary file changed.');
  await page.getByRole('button', { name: 'Cancel' }).click();
  expect(versions).toEqual([]);
  await expect.element(page.getByRole('button', { name: 'Add as version 3' })).not.toBeInTheDocument();
  await choose();
  await page.getByRole('button', { name: 'Add as version 3' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v3.'));
  expect(creates).toEqual([{ files: [{ path: 'SKILL.md', text }] }, { files: [{ path: 'SKILL.md', text }] }]);
  expect(versions).toEqual([{ baseVersion: 2, files: [{ path: 'SKILL.md', text }] }]);
  expect(root.textContent).not.toContain('Add as version');
});

it('requires a fresh, exact bundle comparison after a failed or mismatched read', async () => {
  let reads = 0;
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'POST /api/settings/skills': () => problem(409, 'SKILL_NAME_TAKEN', { existingId: conventions.id }),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => ++reads === 1 ? problem(503, 'UNAVAILABLE') :
      json(versionOf(reads === 2 ? 1 : 2, [
        { path: 'SKILL.md', text: tabs.replaceAll('\n', '\r\n') },
        { path: 'icon.bin', base64: 'AAE=' }, { path: 'large.txt', text: 'x'.repeat(65_537) },
      ], 'Use tabs.')),
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined());
  const choose = () => chooseFolder({ 'repo/SKILL.md': tabs, 'repo/guide.md': 'Use examples.', 'repo/icon.bin': new Uint8Array([0, 1]) });
  for (const count of [1, 2]) {
    choose();
    await vi.waitFor(() => {
      expect(reads).toBe(count);
      expect(alertText(root)).not.toBe('');
    });
    expect(root.textContent).not.toContain('Add as version');
  }
  choose();
  await vi.waitFor(() => expect(change(root, 'guide.md')?.textContent).toContain('Added'));
  expect(change(root, 'SKILL.md')?.textContent).toContain('Line endings changed.');
  expect(change(root, 'icon.bin')).toBeUndefined();
  expect(change(root, 'large.txt')?.textContent).toContain('Too large to compare');
  await page.getByRole('button', { name: 'Cancel' }).click();
});

it('says when an uploaded skill matches its latest version', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'POST /api/settings/skills': () => problem(409, 'SKILL_NAME_TAKEN', { existingId: 'repo-conventions-id' }),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.')),
    'POST /api/settings/skills/repo-conventions-id/versions': () => saved(conventions, 2, false),
  });
  const root = mountSkills();
  await vi.waitFor(() => expect(rowOf(root, 'repo-conventions')).toBeDefined());
  await page.getByLabelText('Upload SKILL.md').upload(new File([tabs], 'SKILL.md'));
  await expect.element(page.getByText('No file changes.')).toBeVisible();
  await page.getByRole('button', { name: 'Add as version 3' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Nothing changed: repo-conventions v2 already has these files.'));
});

it('asks for a new upload when the skill changed before the version was added', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'POST /api/settings/skills': () => problem(409, 'SKILL_NAME_TAKEN', { existingId: 'repo-conventions-id' }),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, [{ path: 'SKILL.md', text: spaces }], 'Use spaces.')),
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
  await field.fill(tabs.replace('description:', 'metadata: {note: "\\U0000202E"}\ndescription:'));
  await expect.element(page.getByText('1 hidden character in YAML escapes.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Preview removal' })).not.toBeInTheDocument();
  const original = conventionsMd('Use\u200B tabs.\u202E\n');
  await field.fill(original);
  await expect.element(page.getByText(/2 hidden characters.*line 5/i)).toBeVisible();
  await page.getByRole('button', { name: /Go to U\+200B/ }).click();
  await expect.element(field).toHaveFocus();
  expect((field.element() as HTMLTextAreaElement).selectionStart).toBe(original.indexOf('\u200B'));
  const preview = page.getByRole('button', { name: 'Preview removal' });
  await preview.click();
  await expect.element(page.getByText('Use[U+200B] tabs.[U+202E]')).toBeVisible();
  await expect.element(field).toHaveValue(original);
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await expect.element(field).toHaveValue(tabs);
  await page.getByRole('button', { name: 'Undo removal' }).click();
  await expect.element(field).toHaveValue(original);
  await preview.click();
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await expect.element(field).toHaveValue(tabs);
  expect(save()).toBe(false);
  await vi.waitFor(() => expect(root.textContent).toContain('Saved repo-conventions v1.'));
  expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text: tabs }] }]);
});

it('pages through separate flagged locations and cancels a strip without editing', async () => {
  serve({ 'GET /api/settings/skills?archived=false': () => listing(planner) });
  mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  const field = page.getByLabelText('SKILL.md');
  const original = conventionsMd(`${'Y\u200B\n'.repeat(6)}Last\u{E0100}`);
  await field.fill(original);
  await page.getByRole('button', { name: 'More locations' }).click();
  await page.getByRole('button', { name: /Go to U\+E0100/ }).click();
  expect((field.element() as HTMLTextAreaElement).selectionStart).toBe(original.length - 2);
  await page.getByRole('button', { name: 'Previous locations' }).click();
  await page.getByRole('button', { name: 'Preview removal' }).click();
  await page.getByRole('status').getByRole('button', { name: 'Cancel' }).click();
  await expect.element(field).toHaveValue(original);
  await expect.element(page.getByRole('button', { name: 'Strip hidden characters' })).not.toBeInTheDocument();
});

it('saves plain boolean-like and numeric skill fields as written with Ctrl+S', async () => {
  const bodies: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'POST /api/settings/skills': (body) => { bodies.push(body); return saved(skill('true', { description: '123' }), 1); },
  });
  mountSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  const text = '---\nname: true\ndescription: 123\n---\nUse tabs.';
  await page.getByLabelText('SKILL.md').fill(text);
  await userEvent.keyboard('{Control>}s{/Control}');
  await vi.waitFor(() => expect(bodies).toEqual([{ files: [{ path: 'SKILL.md', text }] }]));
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
  expect(field(root, 'Allowed tools')).toContain("Advisory only. Listing a tool here does not grant access.");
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
