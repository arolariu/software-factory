import { afterEach, expect, it, vi } from 'vitest';
import { PortalReadError, problemFields } from '../portal-read.js';
import { fieldMessage, listingMessage, readSelection, readStore, sendStore, toSkillFiles } from './capability-client.js';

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

const serverCodes = [
  'JSON_INVALID', 'SERVERS_MISSING', 'URL_INVALID', 'COMMAND_INVALID', 'TIMEOUT_INVALID', 'TRANSPORT_INVALID', 'TOOL_NAME_INVALID',
  'ROLES_NOT_ALLOWED', 'REFERENCE_UNSUPPORTED', 'SECRET_NAME_INVALID', 'SECRET_NAME_CONFLICT', 'HEADER_INVALID', 'TOOL_TOO_LARGE',
  'SECRET_NOT_REFERENCED', 'LISTING_UNSUPPORTED',
];

it.each(serverCodes)('explains the MCP server code %s in a sentence instead of its code', (code) => {
  const message = fieldMessage({ field: 'url', code });
  expect(message).not.toContain(code);
  expect(message).toMatch(/\.$/);
});

it('gives each MCP server code its own sentence', () => {
  expect(new Set(serverCodes.map((code) => fieldMessage({ field: 'url', code }))).size).toBe(serverCodes.length);
});

it('names the field a server problem is about', () => {
  expect(fieldMessage({ field: 'headers.Authorization', code: 'HEADER_INVALID' })).toMatch(/^headers\.Authorization: \S/);
  expect(fieldMessage({ field: 'declaredTools[1]', code: 'TOOL_NAME_INVALID' })).toMatch(/^declaredTools\[1\]: \S/);
  expect(fieldMessage({ field: 'env.API_KEY', code: 'REFERENCE_UNSUPPORTED' })).toContain('${NAME}');
  // A problem with the whole JSON isn't about a field.
  expect(fieldMessage({ field: 'json', code: 'JSON_INVALID' })).toMatch(/^The JSON/);
  expect(fieldMessage({ field: 'json', code: 'SERVERS_MISSING' })).toMatch(/^The JSON/);
});

it('names the server an import problem is about', () => {
  expect(fieldMessage({ field: 'servers.sentry.url', code: 'URL_INVALID' })).toMatch(/^servers\.sentry · url: \S/);
  expect(fieldMessage({ field: 'servers.docs.env.LOG.LEVEL', code: 'SECRET_NAME_INVALID' }))
    .toMatch(/^servers\.docs · env\.LOG\.LEVEL: \S/);
  expect(fieldMessage({ field: 'servers.docs.args[0]', code: 'TEXT_INVALID' }))
    .toBe('servers.docs · args[0] isn\'t valid text: it holds control characters or broken Unicode.');
  // A sentence that doesn't name its field, and an unknown code, get the server and field in front.
  expect(fieldMessage({ field: 'servers.Docs.name', code: 'NAME_INVALID' })).toBe('servers.Docs · name: The name must be 1 to 64 ' +
    'lowercase letters, digits and hyphens, with no hyphen at the start or end and none doubled.');
  expect(fieldMessage({ field: 'servers.docs.timeoutMs', code: 'SOMETHING_NEW' })).toBe('servers.docs · timeoutMs: SOMETHING_NEW');
});

const loadoutCodes = [
  'SKILL_UNKNOWN', 'SKILL_ARCHIVED', 'SERVER_UNKNOWN', 'SERVER_ARCHIVED', 'TOOL_UNKNOWN', 'TOOL_ROLE_MISMATCH', 'SERVER_INCOMPLETE',
  'TOOL_REVIEW_PENDING', 'LISTING_NEEDED',
];
const sentLoadouts = {
  roles: {
    implementer: {
      skills: ['factory-implementer', 'repo-conventions'], tools: ['software-factory.get_run_context', 'sentry.get_issue'],
    },
  },
};

it.each(loadoutCodes)('explains the loadout code %s in a sentence that names its entry', (code) => {
  const message = fieldMessage({ field: 'roles.implementer.tools[1]', code }, sentLoadouts);
  expect(message).toMatch(/^Implementer · sentry\.get_issue: \S.*\.$/);
  expect(message).not.toContain(code);
});

it('gives each loadout code its own sentence', () => {
  expect(new Set(loadoutCodes.map((code) => fieldMessage({ field: 'roles.planner.skills[0]', code }))).size)
    .toBe(loadoutCodes.length);
});

it('names a loadout entry by the name it was sent with, or by its role and position', () => {
  expect(fieldMessage({ field: 'roles.implementer.skills[1]', code: 'SKILL_ARCHIVED' }, sentLoadouts))
    .toBe('Implementer · repo-conventions: This skill is archived. Restore it in Skills, or untick it.');
  expect(fieldMessage({ field: 'roles.implementer.tools[1]', code: 'TOOL_REVIEW_PENDING' }, sentLoadouts))
    .toBe('Implementer · sentry.get_issue: This tool changed. Accept its server\'s new listing first.');
  // An entry the page couldn't name, a role it sent no names for, and an unknown code still name the role and position.
  expect(fieldMessage({ field: 'roles.implementer.tools[2]', code: 'TOOL_UNKNOWN' }, sentLoadouts))
    .toBe('Implementer · tool 3: Its server no longer lists or declares this tool.');
  expect(fieldMessage({ field: 'roles.reviewer.skills[0]', code: 'SKILL_UNKNOWN' }, sentLoadouts))
    .toBe('Reviewer · skill 1: This skill no longer exists.');
  expect(fieldMessage({ field: 'roles.planner.tools[0]', code: 'SOMETHING_NEW' })).toBe('Planner · tool 1: SOMETHING_NEW');
});

it('says which required tool a role is missing', () => {
  expect(fieldMessage({ field: 'roles.planner.tools', code: 'SUBMIT_PLAN' })).toBe('submit_plan is required for planner.');
  expect(fieldMessage({ field: 'roles.reviewer.tools', code: 'GET_RUN_CONTEXT' }, sentLoadouts))
    .toBe('get_run_context is required for reviewer.');
});

it('says what the owner can do when a server can\'t be listed', () => {
  expect(listingMessage('PRIVATE_ADDRESS')).toBe('This server is on a private or local address. The factory only lists public ' +
    'HTTPS servers, so declare its tools instead.');
  expect(listingMessage('AUTH_FAILED')).toBe('The server refused the credentials. Check its secrets.');
  expect(listingMessage('TIMEOUT')).toBe('The server didn\'t answer in time.');
  expect(listingMessage('UNSUPPORTED_PROTOCOL'))
    .toBe('The server speaks an MCP version the factory doesn\'t support yet. Declare its tools instead.');
  expect(listingMessage('TOO_MANY_TOOLS')).toContain('500');
});

const listingReasons = [
  'PRIVATE_ADDRESS', 'REDIRECT_REFUSED', 'AUTH_FAILED', 'HTTP_ERROR', 'TIMEOUT', 'RESPONSE_TOO_LARGE', 'MALFORMED_RESPONSE',
  'UNSUPPORTED_PROTOCOL', 'SERVER_ERROR', 'NETWORK_ERROR', 'TOO_MANY_TOOLS', 'TOOL_NAME_DUPLICATE', 'TOOL_NAME_INVALID', 'TOOL_TOO_LARGE',
  'TEXT_INVALID',
];

it.each(listingReasons)('explains the listing reason %s in a sentence of its own', (reason) => {
  const message = listingMessage(reason);
  expect(message).not.toContain(reason);
  expect(message).not.toContain('couldn\'t be listed (');
  expect(message).toMatch(/\.$/);
});

it('gives each listing reason its own sentence, and names a reason it doesn\'t know', () => {
  expect(new Set(listingReasons.map(listingMessage)).size).toBe(listingReasons.length);
  expect(listingMessage('SOMETHING_NEW')).toBe('The server\'s tools couldn\'t be listed (SOMETHING_NEW).');
});
