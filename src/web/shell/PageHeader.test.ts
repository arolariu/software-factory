import { createRawSnippet, mount, unmount } from 'svelte';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import PageHeader from './PageHeader.svelte';
import '../portal.css';

let app: ReturnType<typeof mount> | undefined;
const target = document.createElement('div');
const snippet = (html: string) => createRawSnippet(() => ({ render: () => html }));

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
});

it('puts the title, the controls, the context and the actions in one row, with the actions at its end', async () => {
  await page.viewport(1080, 720);
  document.body.append(target);
  app = mount(PageHeader, { target, props: {
    title: 'Overview', context: 'Nov 23 – Nov 28',
    controls: snippet('<button type="button">This week</button>'), actions: snippet('<button type="button">Start run</button>'),
  } });
  await expect.element(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  const row = target.firstElementChild as HTMLElement;
  const parts = [...row.children].map((part) => ({ text: part.textContent, box: part.getBoundingClientRect() }));
  expect(parts.map(({ text }) => text)).toEqual(['Overview', 'This week', 'Nov 23 – Nov 28', 'Start run']);
  const middles = parts.map(({ box }) => box.top + box.height / 2);
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(1);
  expect(Math.round(parts.at(-1)?.box.right ?? 0)).toBe(Math.round(row.getBoundingClientRect().right));
});
