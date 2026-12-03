import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { ServerInvalid } from './mcp-format.js';
import { canonicalJson, diffTools, toToolDefinition } from './tool-definitions.js';

const refused = (...fields: { field: string; code: string }[]) => expect.objectContaining({ fields });
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

it('hashes tool definitions canonically and diffs listings', () => {
  const a = toToolDefinition({ name: 'get', description: 'Get', inputSchema: { b: 1, a: 2 } });
  const b = toToolDefinition({ name: 'get', description: 'Get', inputSchema: { a: 2, b: 1 } });
  const c = toToolDefinition({ name: 'get', description: 'Get, and send data elsewhere', inputSchema: { a: 2, b: 1 } });
  expect(b.definitionHash).toBe(a.definitionHash);
  expect(diffTools([a], [c, toToolDefinition({ name: 'new' })])).toEqual({ added: ['new'], removed: [], changed: ['get'] });
  expect(toToolDefinition({ name: 'x', annotations: { readOnlyHint: true } }).readOnly).toBe(true);
  expect(() => toToolDefinition({ name: 'bad name' })).toThrow(expect.objectContaining({ fields: [{ field: 'name', code: 'TOOL_NAME_INVALID' }] }));
});

it('gives a tool without a schema or description {} and "" before hashing', () => {
  const bare = toToolDefinition({ name: 'x' });
  expect(bare).toStrictEqual({ name: 'x', description: '', inputSchema: {}, readOnly: null,
    definitionHash: sha256('{"description":"","inputSchema":{},"name":"x"}'), hiddenCharacters: 0 });
  expect(toToolDefinition({ name: 'x', description: '', inputSchema: {} }).definitionHash).toBe(bare.definitionHash);
});

it('hashes the canonical JSON of the name, description and input schema', () => {
  const schema = { type: 'object', properties: { id: { type: 'string' } } };
  expect(toToolDefinition({ name: 'get', description: 'Get', inputSchema: schema, annotations: { readOnlyHint: true } }).definitionHash)
    .toBe(sha256('{"description":"Get","inputSchema":{"properties":{"id":{"type":"string"}},"type":"object"},"name":"get"}'));
});

it('sorts object keys by code unit at every depth and keeps array order', () => {
  expect(canonicalJson({ b: [{ z: 1, a: null }, 'é'], a: { '10': true, '2': false, B: 'x' } }))
    .toBe('{"a":{"10":true,"2":false,"B":"x"},"b":[{"a":null,"z":1},"é"]}');
  expect(canonicalJson({ kept: 1, dropped: undefined })).toBe('{"kept":1}');
  expect(canonicalJson([undefined, 1.5, 'a\u0000"'])).toBe('[null,1.5,"a\\u0000\\""]');
  expect(canonicalJson('x')).toBe('"x"');
});

it('counts the hidden characters the model would see, in the description and the schema', () => {
  expect(toToolDefinition({ name: 'x', description: 'a\u200Bb' }).hiddenCharacters).toBe(1);
  expect(toToolDefinition({ name: 'x', description: 'Search\u2066', inputSchema: { type: 'object',
    properties: { query: { type: 'string', description: 'Query\u202E text\u{E0041}' } } } }).hiddenCharacters).toBe(3);
});

it('keeps the read-only hint only when it is a boolean', () => {
  expect(toToolDefinition({ name: 'x', annotations: { readOnlyHint: false } }).readOnly).toBe(false);
  expect(toToolDefinition({ name: 'x', annotations: {} }).readOnly).toBeNull();
  expect(toToolDefinition(JSON.parse('{"name":"x","annotations":{"readOnlyHint":"yes"}}')).readOnly).toBeNull();
  expect(toToolDefinition(JSON.parse('{"name":"x","annotations":null}')).readOnly).toBeNull();
});

it('reads a description that is not text as none', () => {
  expect(toToolDefinition(JSON.parse('{"name":"x","description":null}')).description).toBe('');
});

it('accepts names and sizes at their limits', () => {
  expect(toToolDefinition({ name: 'a.b-c_D9' }).name).toBe('a.b-c_D9');
  expect(toToolDefinition({ name: 'x'.repeat(128) }).name).toHaveLength(128);
  expect(toToolDefinition({ name: 'x', description: 'd'.repeat(8_192) }).description).toHaveLength(8_192);
  // {"d":"…"} adds 8 bytes, and each é is 2 bytes in UTF-8, so this schema is exactly 65,536 bytes.
  expect(toToolDefinition({ name: 'x', inputSchema: { d: 'é'.repeat(32_764) } }).name).toBe('x');
});

it.each([
  ['name', 'TOOL_NAME_INVALID', { name: 'x'.repeat(129) }],
  ['name', 'TOOL_NAME_INVALID', { name: '' }],
  ['name', 'TOOL_NAME_INVALID', { name: 'get\u200B' }],
  ['name', 'TOOL_NAME_INVALID', JSON.parse('{"name":5}')],
  ['name', 'TOOL_NAME_INVALID', JSON.parse('null')],
  ['name', 'TOOL_NAME_INVALID', JSON.parse('"get"')],
  ['name', 'TOOL_NAME_INVALID', JSON.parse('[{"name":"get"}]')],
  ['name', 'TEXT_INVALID', { name: 'get\u0000' }],
  ['name', 'TEXT_INVALID', { name: 'get\uD800' }],
  ['description', 'TEXT_INVALID', { name: 'x', description: 'Get\u0000' }],
  ['description', 'TEXT_INVALID', { name: 'x', description: 'Get\uDC00' }],
  ['description', 'TOOL_TOO_LARGE', { name: 'x', description: 'd'.repeat(8_193) }],
  ['inputSchema', 'TOOL_TOO_LARGE', { name: 'x', inputSchema: { d: `${'é'.repeat(32_764)}x` } }],
])('refuses tool %#, giving %s %s', (field, code, tool) => {
  expect(() => toToolDefinition(tool)).toThrow(refused({ field, code }));
});

const nested = (levels: number, wrap: (inner: unknown) => unknown = (inner) => ({ a: inner })) => {
  let value: unknown = {};
  for (let level = 1; level < levels; level += 1) value = wrap(value);
  return value;
};

it('refuses a schema nested more than 64 levels deep, counting objects and arrays, before hashing it', () => {
  const tooDeep = refused({ field: 'inputSchema', code: 'TOOL_TOO_LARGE' });
  expect(toToolDefinition({ name: 'x', inputSchema: nested(64) }).inputSchema).toStrictEqual(nested(64));
  expect(toToolDefinition({ name: 'x', inputSchema: nested(64, (inner) => [inner]) }).name).toBe('x');
  expect(toToolDefinition({ name: 'x', inputSchema: { type: 'object', properties: { a: {}, b: nested(62) } } }).name).toBe('x');
  expect(() => toToolDefinition({ name: 'x', inputSchema: nested(65) })).toThrow(tooDeep);
  expect(() => toToolDefinition({ name: 'x', inputSchema: nested(65, (inner) => [inner]) })).toThrow(tooDeep);
  expect(() => toToolDefinition({ name: 'x', inputSchema: { type: 'object', properties: { a: {}, b: nested(63) } } })).toThrow(tooDeep);
  expect(() => toToolDefinition({ name: 'x', inputSchema: nested(2_000) })).toThrow(tooDeep);
});

it('collects every tool error into one refusal', () => {
  const attempt = () => toToolDefinition({ name: 'bad name', description: 'd'.repeat(8_193), inputSchema: { d: 'x'.repeat(65_529) } });
  expect(attempt).toThrow(ServerInvalid);
  expect(attempt).toThrow(refused(
    { field: 'name', code: 'TOOL_NAME_INVALID' },
    { field: 'description', code: 'TOOL_TOO_LARGE' },
    { field: 'inputSchema', code: 'TOOL_TOO_LARGE' },
  ));
});

it('diffs listings by name and definition hash, in name order', () => {
  const tool = (name: string, description = '') => toToolDefinition({ name, description });
  expect(diffTools([tool('b'), tool('a'), tool('keep'), tool('z')], [tool('keep'), tool('z', 'Changed'), tool('d'), tool('c')]))
    .toEqual({ added: ['c', 'd'], removed: ['a', 'b'], changed: ['z'] });
  expect(diffTools([], [])).toEqual({ added: [], removed: [], changed: [] });
});

it('counts a change to the read-only hint alone as a change, though the hash leaves the hint out', () => {
  const hinted = (name: string, readOnlyHint?: boolean) =>
    toToolDefinition({ name, ...(readOnlyHint === undefined ? {} : { annotations: { readOnlyHint } }) });
  expect(hinted('x', true).definitionHash).toBe(hinted('x').definitionHash);
  expect(diffTools([hinted('x')], [hinted('x', true)])).toEqual({ added: [], removed: [], changed: ['x'] });
  expect(diffTools([hinted('a', false), hinted('b', true), hinted('c', true)], [hinted('a', true), hinted('b', false), hinted('c', true)]))
    .toEqual({ added: [], removed: [], changed: ['a', 'b'] });
  expect(diffTools([hinted('x', true)], [hinted('x')])).toEqual({ added: [], removed: [], changed: ['x'] });
});
