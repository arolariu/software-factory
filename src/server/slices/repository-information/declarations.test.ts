import { expect, it } from 'vitest';
import { extractDeclarations } from './declarations.js';

const extract = (path: string, text: string) =>
  extractDeclarations({ path, size: Buffer.byteLength(text), blob: 'b'.repeat(40) }, text);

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

it('reports malformed files rather than inferring declarations from broken syntax', async () => {
  expect(await extract('x.ts', 'export class Broken {')).toMatchObject({ records: [], parseFailed: true });
});
