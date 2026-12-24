import { describe, expect, it } from 'vitest';
import { readImports, readStrings } from './architecture-parser.js';

const value = { specifier: './a.js', typeOnly: false };
const type = { specifier: './a.js', typeOnly: true };

describe('readImports', () => {
  it.each([
    ["import a from './a.js';", value],
    ["import * as a from './a.js';", value],
    ["import './a.js';", value],
    ["import a, { type B } from './a.js';", value],
    ["import { a, type B } from './a.js';", value],
    ["export * from './a.js';", value],
    ["export { a } from './a.js';", value],
    ["const load = () => import('./a.js');", value],
    ['const load = () => import(`./a.js`);', value],
    ["import { type A, type B } from './a.js';", value],
    ["export { type A } from './a.js';", value],
    ["import type { A } from './a.js';", type],
    ["export type { A } from './a.js';", type],
    ["let a: import('./a.js').A;", type],
  ])('reads %s in TypeScript and in a Svelte script', (source, expected) => {
    expect(readImports('a.ts', source)).toEqual([expected]);
    expect(readImports('A.svelte', `<script lang="ts">\n${source}\n</script>`)).toEqual([expected]);
  });

  it('ignores the same text in comments, strings, templates and plain markup', () => {
    const source = [
      "// import a from './a.js';",
      "/* export * from './a.js'; */",
      'const text = "import(\'./a.js\')";',
      "const template = `import a from './a.js' ${text}`;",
    ].join('\n');
    expect(readImports('a.ts', source)).toEqual([]);
    expect(readImports('A.svelte', [
      "<!-- <script>import './a.js';</script> -->",
      `<script lang="ts">\n${source}\n</script>`,
      "<p>import('./a.js')</p>",
    ].join('\n'))).toEqual([]);
  });

  it('reads both scripts and the markup of a Svelte file', () => {
    expect(readImports('A.svelte', `<script module lang="ts">
  import { a } from './module.js';
</script>
<script lang="ts">
  import { b } from './instance.js';
</script>
{#await import('./Later.svelte') then { default: Later }}<Later />{/await}
{#snippet row(item: import('./row.js').Row)}{item.name}{/snippet}`)).toEqual([
      { specifier: './module.js', typeOnly: false },
      { specifier: './instance.js', typeOnly: false },
      { specifier: './Later.svelte', typeOnly: false },
      { specifier: './row.js', typeOnly: true },
    ]);
  });
});

it('names the Svelte file that it can\'t parse', () => {
  expect(() => readImports('src/web/A.svelte', '<p>')).toThrow("src/web/A.svelte can't be parsed: `<p>` was left open");
});

describe('readStrings', () => {
  it('reads strings and templates without what they fill in, and no comments', () => {
    expect(readStrings("// 'no'\nconst a = 'one', b = \"two\", c = `three ${`four ${a}`} five`;")).toEqual(['one', 'two', 'three ? five', 'four ?']);
  });
});
