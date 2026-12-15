import { expect, it } from 'vitest';
import { fileTree } from './file-tree.js';

it('keeps equal file names separate and merges only full ancestor paths', () => {
  const tree = fileTree(['a/src/a.ts', 'b/src/a.ts', 'a/src/b.ts', 'SKILL.md']);
  expect(tree.map((node) => node.name)).toEqual(['a', 'b', 'SKILL.md']);
  expect(tree[0]?.children[0]?.children.map(({ path }) => path)).toEqual(['a/src/a.ts', 'a/src/b.ts']);
  expect(tree[1]?.children[0]?.children[0]?.path).toBe('b/src/a.ts');
  expect(tree[2]?.children).toEqual([]);
});
