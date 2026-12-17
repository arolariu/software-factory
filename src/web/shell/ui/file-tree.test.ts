import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import FileTree from './FileTree.svelte';
import { fileTree } from './file-tree.js';

let target: HTMLDivElement | undefined;
let app: ReturnType<typeof mount> | undefined;

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target?.remove();
  target = undefined;
});

it('keeps equal file names separate and merges only full ancestor paths', () => {
  const tree = fileTree(['a/src/a.ts', 'b/src/a.ts', 'a/src/b.ts', 'SKILL.md']);
  expect(tree.map((node) => node.name)).toEqual(['a', 'b', 'SKILL.md']);
  expect(tree[0]?.children[0]?.children.map(({ path }) => path)).toEqual(['a/src/a.ts', 'a/src/b.ts']);
  expect(tree[1]?.children[0]?.children[0]?.path).toBe('b/src/a.ts');
  expect(tree[2]?.children).toEqual([]);
});

it('renders hierarchical and flat file trees and invokes onSelect when clicking a file', async () => {
  target = document.createElement('div');
  document.body.append(target);
  const onSelect = vi.fn();

  app = mount(FileTree, {
    target,
    props: { paths: ['src/a.ts', 'README.md'], selected: 'src/a.ts', onSelect },
  });
  const selected = page.getByRole('button', { name: 'src/a.ts' });
  await expect.element(selected).toHaveAttribute('aria-current', 'true');
  await page.getByRole('button', { name: 'README.md' }).click();
  expect(onSelect).toHaveBeenCalledWith('README.md');
  await unmount(app);

  app = mount(FileTree, {
    target,
    props: { paths: ['src/a.ts'], selected: null, onSelect, flat: true },
  });
  await expect.element(page.getByRole('button', { name: 'src/a.ts' })).not.toHaveAttribute('aria-current');
});
