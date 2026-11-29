import { afterEach, expect, it, vi } from 'vitest';
import { PortalReadError, problemFields } from '../portal-read.js';
import { fieldMessage, readSelection, readStore, sendStore, toSkillFiles } from './capability-client.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const bytes = (text: string) => new TextEncoder().encode(text);
const csrf = () => Response.json({ csrfToken: 'fixture' });
const problem = (status: number, body: object) =>
  Response.json({ type: 'about:blank', title: 'Problem', status, requestId: 'request', ...body },
    { status, headers: { 'Content-Type': 'application/problem+json' } });

it('strips the shared top folder, skips OS clutter and keeps binary files as base64', () => {
  expect(toSkillFiles([
    { relativePath: 'pdf/SKILL.md', bytes: bytes('---\nname: pdf\n---') },
    { relativePath: 'pdf/.DS_Store', bytes: new Uint8Array([0, 1]) },
    { relativePath: 'pdf/.git/HEAD', bytes: bytes('ref') },
    { relativePath: 'pdf/assets/logo.png', bytes: new Uint8Array([0x89, 0x50, 0x00]) },
  ])).toEqual([
    { path: 'SKILL.md', text: '---\nname: pdf\n---' },
    { path: 'assets/logo.png', base64: 'iVAA' },
  ]);
});

it('skips Windows and archive clutter at any depth and sends text holding NUL as base64', () => {
  expect(toSkillFiles([
    { relativePath: 'skill/SKILL.md', bytes: bytes('body') },
    { relativePath: 'skill/Thumbs.db', bytes: bytes('thumbs') },
    { relativePath: 'skill/docs/desktop.ini', bytes: bytes('[.ShellClassInfo]') },
    { relativePath: 'skill/__MACOSX/._SKILL.md', bytes: bytes('fork') },
    { relativePath: 'skill/docs/.git/config', bytes: bytes('[core]') },
    { relativePath: 'skill/.gitignore', bytes: bytes('node_modules') },
    { relativePath: 'skill/data.bin', bytes: bytes('a\u0000b') },
  ])).toEqual([
    { path: 'SKILL.md', text: 'body' },
    { path: '.gitignore', text: 'node_modules' },
    { path: 'data.bin', base64: 'YQBi' },
  ]);
});

it('keeps paths as chosen unless every one sits in the same top folder', () => {
  expect(toSkillFiles([{ relativePath: 'SKILL.md', bytes: bytes('a') }])).toEqual([{ path: 'SKILL.md', text: 'a' }]);
  expect(toSkillFiles([
    { relativePath: 'one/SKILL.md', bytes: bytes('a') },
    { relativePath: 'two/notes.md', bytes: bytes('b') },
  ])).toEqual([{ path: 'one/SKILL.md', text: 'a' }, { path: 'two/notes.md', text: 'b' }]);
  expect(toSkillFiles([
    { relativePath: 'pdf', bytes: bytes('a') },
    { relativePath: 'pdf/SKILL.md', bytes: bytes('b') },
  ])).toEqual([{ path: 'pdf', text: 'a' }, { path: 'pdf/SKILL.md', text: 'b' }]);
});

it('encodes binary files larger than one encoding chunk', () => {
  expect(toSkillFiles([{ relativePath: 'blob.bin', bytes: new Uint8Array(70_000).fill(0xff) }]))
    .toEqual([{ path: 'blob.bin', base64: `${'////'.repeat(23_333)}/w==` }]);
});

it('reads each chosen file with its folder path, or with its name outside a folder', async () => {
  const inFolder = new File(['# Skill'], 'SKILL.md');
  Object.defineProperty(inFolder, 'webkitRelativePath', { value: 'pdf/SKILL.md' });
  const transfer = new DataTransfer();
  transfer.items.add(inFolder);
  transfer.items.add(new File([new Uint8Array([1, 2])], 'logo.png'));
  expect(await readSelection(transfer.files)).toEqual([
    { relativePath: 'pdf/SKILL.md', bytes: bytes('# Skill') },
    { relativePath: 'logo.png', bytes: new Uint8Array([1, 2]) },
  ]);
});

it('sends the CSRF token and returns undefined on 204', async () => {
  const wire = vi.fn(async (url: RequestInfo | URL) => url === '/api/auth/csrf' ? csrf() : new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', wire);
  const { signal } = new AbortController();
  await expect(sendStore('/api/settings/skills/skill-1', 'DELETE', undefined, signal)).resolves.toBeUndefined();
  expect(wire.mock.calls).toEqual([
    ['/api/auth/csrf', { signal }],
    ['/api/settings/skills/skill-1', { method: 'DELETE', signal, headers: { 'X-CSRF-Token': 'fixture' } }],
  ]);
});

it('posts JSON with the CSRF token and returns the reply', async () => {
  const wire = vi.fn(async (url: RequestInfo | URL) => url === '/api/auth/csrf' ? csrf() : Response.json({ version: 3 }, { status: 201 }));
  vi.stubGlobal('fetch', wire);
  const { signal } = new AbortController();
  await expect(sendStore('/api/settings/skills', 'POST', { files: [] }, signal)).resolves.toEqual({ version: 3 });
  expect(wire.mock.calls[1]).toEqual(['/api/settings/skills', {
    method: 'POST', signal, headers: { 'X-CSRF-Token': 'fixture', 'Content-Type': 'application/json' }, body: '{"files":[]}',
  }]);
});

it('throws the problem of a failed write with the existing skill it names', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => url === '/api/auth/csrf'
    ? csrf() : problem(409, { code: 'SKILL_NAME_TAKEN', existingId: 'skill-1' })));
  const error: unknown = await sendStore('/api/settings/skills', 'POST', { files: [] }, new AbortController().signal)
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PortalReadError);
  expect(error).toMatchObject({ code: 'SKILL_NAME_TAKEN', status: 409, existingId: 'skill-1' });
  expect(problemFields(error)).toEqual([]);
});

it('reads a store and carries the field problems of a failed read', async () => {
  const wire = vi.fn(async () => Response.json({ items: [], nextCursor: null }));
  vi.stubGlobal('fetch', wire);
  const { signal } = new AbortController();
  await expect(readStore('/api/settings/skills', signal)).resolves.toEqual({ items: [], nextCursor: null });
  expect(wire).toHaveBeenCalledWith('/api/settings/skills', { signal });
  wire.mockResolvedValueOnce(problem(422, { code: 'INVALID_SKILL', fields: [{ field: 'name', code: 'NAME_INVALID' }] }));
  const error: unknown = await readStore('/api/settings/skills', signal).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ code: 'INVALID_SKILL', status: 422, existingId: undefined });
  expect(problemFields(error)).toEqual([{ field: 'name', code: 'NAME_INVALID' }]);
});

it('reports a failure without a problem body, and no fields for other errors', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('private detail', { status: 500 })));
  const error: unknown = await readStore('/api/settings/skills', new AbortController().signal).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ code: '', status: 500 });
  expect(problemFields(error)).toEqual([]);
  expect(problemFields(new Error('offline'))).toEqual([]);
});

const skillCodes = [
  'MISSING_SKILL_MD', 'FRONTMATTER_MISSING', 'FRONTMATTER_UNSUPPORTED', 'NAME_INVALID', 'NAME_MISMATCH', 'DESCRIPTION_INVALID',
  'COMPATIBILITY_TOO_LONG', 'METADATA_INVALID', 'ALLOWED_TOOLS_INVALID', 'PATH_INVALID', 'PATH_DUPLICATE', 'ENCODING_INVALID',
  'TEXT_INVALID', 'BASE64_INVALID', 'FILE_TOO_LARGE', 'TOO_MANY_FILES', 'TOTAL_TOO_LARGE',
];

it.each(skillCodes)('explains %s in a sentence instead of its code', (code) => {
  const message = fieldMessage({ field: 'files[0]', code }, [{ path: 'SKILL.md' }]);
  expect(message).not.toContain(code);
  expect(message).toMatch(/\.$/);
});

it('names the file a file problem is about', () => {
  const files = [{ path: 'SKILL.md', text: '' }, { path: 'scripts/run.sh', text: '' }];
  for (const code of ['PATH_INVALID', 'PATH_DUPLICATE', 'ENCODING_INVALID', 'TEXT_INVALID', 'BASE64_INVALID', 'FILE_TOO_LARGE']) {
    expect(fieldMessage({ field: 'files[1]', code }, files)).toContain('scripts/run.sh');
  }
  expect(fieldMessage({ field: 'files[1]', code: 'TEXT_INVALID' }, files)).toContain("scripts/run.sh isn't valid text");
  expect(fieldMessage({ field: 'files[3]', code: 'TEXT_INVALID' })).toContain("File 4 isn't valid text");
});

it('tells the owner how to write frontmatter the factory can read', () => {
  const message = fieldMessage({ field: 'SKILL.md', code: 'FRONTMATTER_UNSUPPORTED' });
  expect(message).toContain('Quote values that contain ": " or start with a special character');
  expect(message).toContain('Lists, anchors and tags');
});

it('returns an unknown code as it is', () => {
  expect(fieldMessage({ field: 'name', code: 'SOMETHING_NEW' })).toBe('SOMETHING_NEW');
});
