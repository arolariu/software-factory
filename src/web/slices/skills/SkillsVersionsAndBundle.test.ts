import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { SkillFile } from '../../../shared/slices/skills/schemas.js';
import { fieldMessage } from './api.js';
import {
  alertText, change, chips, conventions, conventionsMd, detailOf, json, listing,
  mountSkills, open, planner, problem, resetSkillsTestHarness, rowOf, saved, serve, skill,
  spaces, summary, tabs, texts, versionOf,
} from './skills-page.test-helper.js';

vi.mock('./inspection.js', { spy: true });

afterEach(resetSkillsTestHarness);

const crlf = (text: string) => text.replaceAll('\n', '\r\n');

it('keeps a repair-only built-in inspectable without offering an owner edit or invalid duplication', async () => {
  serve({
    'GET /api/settings/skills?archived=false': () => listing(planner),
    'GET /api/settings/skills/factory-planner-id': () => json(detailOf(planner, [summary(2), summary(1)])),
    'GET /api/settings/skills/factory-planner-id/versions/1': () => json(versionOf(1, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.')),
    'GET /api/settings/skills/factory-planner-id/versions/2': () => json({
      version: 2, body: 'Plan.', frontmatter: null, frontmatterProblem: 'SKILL_NEEDS_REPAIR',
      files: [{ path: 'SKILL.md', text: '---\nname: factory-planner\ndescription: Plan\nextra: &old text\n---\nPlan.' }],
    }),
  });
  await open(mountSkills(), planner.name);
  await expect.element(page.getByText(/v2 needs repair.*Update the factory/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Duplicate' })).toBeDisabled();
  await page.getByRole('tab', { name: /Raw SKILL\.md/ }).click();
  await expect.element(page.getByText(/extra: &old/)).toBeVisible();
  await page.getByRole('combobox', { name: 'Version' }).selectOptions('v1');
  await expect.element(page.getByText(/latest version v2 needs repair.*Update the factory/i)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Duplicate' })).toBeDisabled();
});

it('refreshes repair status without leaving history when archive discovers a corrected version', async () => {
  const valid = (version: number) => json(versionOf(version, [{ path: 'SKILL.md', text: tabs }], 'Use tabs.\n'));
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => valid(1),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json({
      version: 2, files: [{ path: 'SKILL.md', text: tabs.replace('description:', 'extra: &old text\ndescription:') }],
      body: 'Use tabs.\n', frontmatter: null, frontmatterProblem: 'SKILL_NEEDS_REPAIR',
    }),
    'GET /api/settings/skills/repo-conventions-id/versions/3': () => valid(3),
    'POST /api/settings/skills/repo-conventions-id/archive': () =>
      json(detailOf({ ...conventions, latestVersion: 3, archived: true }, [summary(3), summary(2), summary(1)])),
  });
  await open(mountSkills(), conventions.name);
  const version = page.getByRole('combobox', { name: 'Version' });
  await version.selectOptions('v1');
  await expect.element(page.getByText(/latest version v2 needs repair/i)).toBeVisible();
  await page.getByRole('button', { name: 'Archive' }).click();
  await expect.element(page.getByRole('button', { name: 'Duplicate' })).toBeEnabled();
  await expect.element(page.getByText(/needs repair/)).not.toBeInTheDocument();
  await expect.element(version).toHaveValue('v1');
});

it('shows repair-only YAML, keeps companions through a conflict and can revisit the original', async () => {
  const legacy = tabs.replace('description:', 'extra: &ignored text\ndescription:');
  const companion = { path: 'notes.md', text: 'Keep this.\r\n' };
  const files = (text: string) => [{ path: 'SKILL.md', text }, companion];
  const posts: unknown[] = [];
  const detail = (latestVersion: number) => detailOf({ ...conventions, latestVersion },
    Array.from({ length: latestVersion - 1 }, (_, i) => summary(latestVersion - i)));
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detail(posts.length ? 3 : 2)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json({
      version: 2, files: files(legacy), body: 'Use tabs.\n', frontmatter: null, frontmatterProblem: 'SKILL_NEEDS_REPAIR',
    }),
    'GET /api/settings/skills/repo-conventions-id/versions/3': () => json(versionOf(3, files(spaces), 'Use spaces.\n')),
    'GET /api/settings/skills/repo-conventions-id/versions/4': () => json(versionOf(4, files(tabs), 'Use tabs.\n')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => {
      posts.push(body);
      return posts.length === 1 ? problem(409, 'SKILL_CHANGED') : json({ detail: detail(4), version: 4, created: true }, 201);
    },
  });
  await open(mountSkills(), conventions.name);
  const warning = page.getByText(/v2 needs repair/);
  await expect.element(warning).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Duplicate' })).toBeDisabled();
  await page.getByRole('tab', { name: /Raw SKILL\.md/ }).click();
  await expect.element(page.getByText(/extra: &ignored text/)).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByLabelText('SKILL.md', { exact: true });
  await expect.element(editor).toHaveValue(legacy);
  await editor.fill(tabs);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Save on top of v3' }).click();
  await expect.element(page.getByText('Saved repo-conventions v4.')).toBeVisible();
  expect(posts).toEqual([{ baseVersion: 2, files: files(tabs) }, { baseVersion: 3, files: files(tabs) }]);
  await expect.element(warning).not.toBeInTheDocument();
  await page.getByRole('combobox', { name: 'Version' }).selectOptions('v2');
  await expect.element(warning).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Duplicate' })).toBeEnabled();
});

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

it('restores the original CRLF source on hidden-character Undo while protecting a replaced binary companion', async () => {
  const text = crlf(conventionsMd('Use\u200B spaces.\n'));
  const files = [{ path: 'SKILL.md', text }, { path: 'example.bin', base64: 'AAE=' }];
  const posts: unknown[] = [];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, files, 'Use\u200B spaces.\n')),
    'POST /api/settings/skills/repo-conventions-id/versions': (body) => { posts.push(body); return problem(422, 'INVALID_SKILL'); },
  });
  const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  await open(mountSkills(), conventions.name);
  await page.getByRole('tab', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: /Go to U\+200B/ }).click();
  const editor = page.getByLabelText('SKILL.md', { exact: true }).element() as HTMLTextAreaElement;
  expect(editor.selectionStart).toBe(editor.value.indexOf('\u200B'));
  await page.getByRole('button', { name: 'Preview removal' }).click();
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await page.getByRole('button', { name: 'Undo removal' }).click();
  expect(mayUnload()).toBe(true);
  await page.getByLabelText('Add files…').upload(new File([new Uint8Array([0, 2])], 'example.bin'));
  await expect.poll(mayUnload).toBe(false);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ baseVersion: 2, files: [files[0], { path: 'example.bin', base64: 'AAI=' }] }]));
});

it('guards a replaced binary companion while inspecting history and after parking the skill', async () => {
  const original = [{ path: 'SKILL.md', text: tabs }, { path: 'example.bin', base64: 'AAE=' }];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/1': () => json(versionOf(1, [{ path: 'SKILL.md', text: spaces }], 'Use spaces.')),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, original, 'Use tabs.')),
  });
  const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const root = mountSkills();
  await open(root, conventions.name);
  const edit = page.getByRole('tab', { name: 'Edit', exact: true });
  await edit.click();
  await page.getByLabelText('Add files…').upload(new File([new Uint8Array([0, 2])], 'example.bin'));
  await expect.poll(mayUnload).toBe(false);
  await page.getByRole('tab', { name: /History & Diffs/ }).click();
  await page.getByRole('button', { name: 'Open v1' }).click();
  await expect.element(page.getByRole('button', { name: 'Return to draft' })).toBeVisible();
  expect(mayUnload()).toBe(false);
  await page.getByRole('button', { name: 'Back to skills' }).click();
  await expect.element(edit).not.toBeInTheDocument();
  expect(mayUnload()).toBe(false);
  await open(root, conventions.name);
  await edit.click();
  await expect.element(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.poll(mayUnload).toBe(true);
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

it('keeps built-ins read-only and lets the owner duplicate one', async () => {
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
  await expect.element(page.getByText('Built-in skills are read-only. Duplicate one to change it.')).not.toBeInTheDocument();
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

it('deletes an owner skill only after confirmation', async () => {
  const notes = skill('team-notes');
  const notesMd = '---\nname: team-notes\ndescription: About team-notes\n---\nNotes.\n';
  const deletes: string[] = [];
  let listed = [conventions, notes];
  serve({
    'GET /api/settings/skills?archived=false': () => listing(...listed),
    'GET /api/settings/skills/team-notes-id': () => json(detailOf(notes, [summary(1)])),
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
  await page.getByRole('tab', { name: /History & Diffs/ }).click();
  await expect.element(page.getByText(/Only v1 exists/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Diff v/ })).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'Back to skills' }).click();
  await open(root, 'repo-conventions');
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
  const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(mayUnload()).toBe(true);
  await field.fill('Draft for conventions');
  expect(mayUnload()).toBe(false);
  await page.getByRole('tab', { name: 'Edit', exact: true }).click();
  await page.getByLabelText('Note').fill('Clarify examples');
  await page.getByRole('tab', { name: 'Bundle files' }).click();
  await open(root, planner.name);
  expect(mayUnload()).toBe(false);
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
  expect(mayUnload()).toBe(true);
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

it('opens only stored companions from an owner skill with unresolved local references', async () => {
  const body = '[Icon](assets/icon.bin) [Old](../old.md) [Draft](draft%2.md) [Index](docs%3Aindex.md)';
  const files = [
    { path: 'SKILL.md', text: conventionsMd(body) },
    { path: 'assets/icon.bin', base64: 'AAAB' },
  ];
  const wire = serve({
    'GET /api/settings/skills?archived=false': () => listing(conventions),
    'GET /api/settings/skills/repo-conventions-id': () => json(detailOf(conventions)),
    'GET /api/settings/skills/repo-conventions-id/versions/2': () => json(versionOf(2, files, body)),
  });
  const root = mountSkills();
  await open(root, 'repo-conventions');
  await page.getByRole('tab', { name: 'References' }).click();
  const panel = page.getByRole('tabpanel', { name: 'References' });
  await expect.element(panel).toMatchTextContent(/Not found: \.\.\/old\.md.*Not found: draft%2\.md.*Not found: docs%3Aindex\.md/);
  const reads = wire.mock.calls.length;
  await panel.getByRole('button', { name: 'assets/icon.bin' }).click();
  await expect.element(page.getByRole('tab', { name: /Bundle files/ })).toHaveAttribute('aria-selected', 'true');
  expect(root.querySelector('.file-preview')?.textContent).toContain('This binary file is saved with the skill.');
  expect(wire).toHaveBeenCalledTimes(reads);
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
  expect(root.querySelector('.callouts')?.textContent).toContain('2 companion files');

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
  expect(root.querySelector('.file-preview')?.textContent).toContain('This binary file is saved with the skill.');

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
