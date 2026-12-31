import { expect, it } from 'vitest';
import { extractDeclarations } from './syntax.test-helper.js';

const extract = (path: string, text: string) =>
  extractDeclarations({ path, size: Buffer.byteLength(text), blob: 'b'.repeat(40) }, text);

it.each([
  ['a.js', 'class A { readData(x) { function hiddenCanary() {} } }', ['A', 'A.readData']],
  ['a.py', 'class A:\n  @decorator\n  def read_data(self, x):\n    def hiddenCanary(): pass', ['A', 'A.read_data']],
  ['a.go', 'package lib\ntype A struct {}\nfunc (a *A) Read() { hiddenCanary() }\nfunc Data() {}', ['A', 'A.Read', 'Data']],
  ['a.rs', 'struct A {} impl A { pub fn read(&self) { fn hiddenCanary() {} } }', ['A', 'A.read']],
  ['A.java', 'class A { public void read(int x) { hiddenCanary(); } }', ['A', 'A.read']],
] as const)('uses the real grammar without indexing implementation bodies in %s', async (path, text, names) => {
  const result = await extract(path, text);
  expect(result.records.map(r => r.title)).toEqual(names);
  if (path.endsWith('.js')) expect(result.records[0]).toMatchObject({ language: 'javascript' });
  expect(JSON.stringify(result)).not.toContain('hiddenCanary');
});

it('slices original UTF-8 identifiers after astral characters and CRLF, apart from normalized aliases', async () => {
  const text = '// 🚀\r\nexport function Café測量() {}';
  const [record] = (await extract('api.ts', text)).records;
  expect(Buffer.from(text).subarray(record!.start, record!.end).toString()).toBe('Café測量');
  expect(record?.terms).toEqual(expect.arrayContaining(['Café測量', 'café', '測量']));
});

it('distinguishes overloads in partial classes without comments, bodies or defaults', async () => {
  const result = await extract('Order.cs', `namespace Shop;
    public partial class Order {
      // omittedCanary
      public void Save(string mode = "omittedCanary") { RunOmittedCanary(); }
      public void Save(List<int> ids) => RunOmittedCanary();
    }`);
  const methods = result.records.filter(r => r.title === 'Shop.Order.Save');
  expect(new Set(methods.map(r => r.id)).size).toBe(2);
  expect(methods).toMatchObject([{ signature: 'Shop.Order.Save(mode: string)' }, { signature: 'Shop.Order.Save(ids: List<int>)' }]);
  expect(JSON.stringify(result)).not.toMatch(/omittedCanary/i);
});

it('never falls back to a shorter title for unknown file scopes', async () => {
  const body = 'class Order { public void Save(){} }';
  const scoped = await extract('Order.cs', `namespace Acme . Orders; ${body}`);
  expect(scoped.records.map(r => r.title)).toEqual(['Acme.Orders.Order', 'Acme.Orders.Order.Save']);
  const unknown = await extract('Order.cs', `namespace @Acme . Orders; ${body}`);
  expect(unknown.records).toEqual([]);
});

it('extracts TSX and generic TypeScript signatures but never literal types or implementation text', async () => {
  const ts = await extract('Order.ts', `export class Order {
    save(mode: "hiddenCanary", options: Map<string, Array<number>>) { const hiddenCanary = 1; }
  }`);
  expect(ts.records.map(r => r.title)).toContain('Order.save');
  expect(JSON.stringify(ts)).not.toContain('hiddenCanary');
  const tsx = await extract('View.tsx', 'export function View() { return <div>hiddenCanary</div>; }');
  expect(tsx.records).toMatchObject([{ signature: 'View()' }]);
});

it('omits literal types including nested numbers and booleans while retaining ordinary type names', async () => {
  const result = await extract('Order.ts', 'function save(mode: 123 | 456, flag: Array<true>, id: Id32) {}');
  expect(result.records).toMatchObject([{ signature: 'save(mode, flag, id: Id32)' }]);
  expect(result.records.flatMap(record => record.terms)).not.toContain('123');
});

it('keeps Python type names but drops nested literal values and expressions from signatures and postings', async () => {
  const result = await extract('api.py', `def save(mode: Literal[42], flag: list[Literal[True]],
      choice: Literal["privateValue"], other: computeValue(), id: list[Id32], name: app.Name = 987):
    return hiddenBody`);
  expect(result.records).toMatchObject([{ signature: 'save(mode, flag, choice, other, id: list[Id32], name: app.Name)' }]);
  expect(result.records.flatMap(r => r.terms).join(' ')).not.toMatch(/Literal|42|True|privateValue|computeValue|987|hiddenBody/i);
});

it('drops Go array lengths while retaining ordinary named and slice types', async () => {
  const result = await extract('api.go', 'package api\nfunc Save(mode [42]byte, id Id32, data []byte) {}');
  expect(result.records).toMatchObject([{ signature: 'Save(mode, id: Id32, data: []byte)' }]);
  expect(result.records.flatMap(r => r.terms)).not.toContain('42');
});

it('keeps every name in grouped parameters with the same screened annotation and postings', async () => {
  const { records } = await extract('api.go', 'package api\nfunc Sum(left, right int, first, last [42]byte) int { return 0 }');
  expect(records).toMatchObject([{ signature: 'Sum(left: int, right: int, first, last)' }]);
  expect(records[0]!.terms).toEqual(expect.arrayContaining(['left', 'right', 'first', 'last', 'int']));
  expect(records[0]!.terms).not.toContain('42');
});

it('never treats Rust literal patterns as parameter names or const arguments as types', async () => {
  const result = await extract('api.rs', 'fn check(true: bool, data: List<42>, value: Option<u32>) {}');
  expect(result.records).toMatchObject([{ signature: 'check(?: bool, data, value: Option<u32>)' }]);
  expect(result.records.flatMap(r => r.terms)).not.toContain('true');
});

it('keeps a 256-code-point type name even when the source uses surrogate pairs', async () => {
  const type = '𐐀'.repeat(256);
  const { records } = await extract('api.ts', `function save(value: ${type}) {}`);
  expect(records[0]?.terms).toContain(type);
});

it('reports malformed files rather than inferring declarations from broken syntax', async () => {
  expect(await extract('x.ts', 'export class Broken {')).toMatchObject({ records: [], parseFailed: true });
});
