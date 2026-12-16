import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import MarkdownPreview from './MarkdownPreview.svelte';
import MermaidDiagram from './MermaidDiagram.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.useRealTimers();
  target.remove();
  vi.restoreAllMocks();
});

it('renders Mermaid diagrams as SVG with view toggle, zoom controls, copy, and source fallback on syntax error', async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const md = [
    '# System overview',
    '',
    '```mermaid',
    'flowchart LR',
    '  O[Owner] --> W[Portal]',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> --> B',
    '```',
  ].join('\n');

  instance = mount(MarkdownPreview, { target, props: { markdown: md } });
  await expect.element(page.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect.element(page.getByRole('img', { name: 'Rendered Mermaid diagram' })).toBeVisible();
  expect(target.querySelector('.diagram-canvas svg')).not.toBeNull();
  expect(target.querySelector('.diagram-canvas svg')?.textContent).toContain('Owner');
  expect(target.querySelector('.diagram-canvas svg')?.textContent).toContain('Portal');

  // Zoom controls adjust scale and reset
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.element(page.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('120%');
  await page.getByRole('button', { name: 'Zoom out' }).click();
  await expect.element(page.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('100%');
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Reset zoom' }).click();
  await expect.element(page.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('100%');

  // Toggle between Source and Diagram
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await expect.element(page.getByText(/O\[Owner\] --> W\[Portal\]/)).toBeVisible();
  await page.getByRole('button', { name: 'Diagram', exact: true }).click();
  await expect.element(page.getByRole('img', { name: 'Rendered Mermaid diagram' })).toBeVisible();

  // Copy button writes Mermaid source to clipboard and ignores clipboard rejection gracefully
  await page.getByRole('button', { name: 'Copy', exact: true }).first().click();
  await expect.element(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  expect(writeText).toHaveBeenCalledWith('flowchart LR\n  O[Owner] --> W[Portal]');
  writeText.mockRejectedValueOnce(new Error('denied'));
  await page.getByRole('button', { name: 'Copy', exact: true }).last().click();

  // Invalid Mermaid falls back gracefully to source without crashing
  await expect.element(page.getByText('Diagram could not be rendered — showing source.')).toBeVisible();
});

it('resets Copied label after timeout and ignores stale render results after unmount', async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  instance = mount(MermaidDiagram, { target, props: { source: 'flowchart LR\n  A --> B' } });
  await expect.element(page.getByRole('img', { name: 'Rendered Mermaid diagram' })).toBeVisible();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await vi.advanceTimersByTimeAsync(1600);
  await expect.element(page.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
  vi.useRealTimers();
  await unmount(instance);
  instance = undefined;

  // Unmount immediately while valid and invalid renders are still in flight so cancelled guards run.
  const mermaid = (await import('mermaid')).default;
  const deferredOk = Promise.withResolvers<{ svg: string }>();
  const deferredErr = Promise.withResolvers<{ svg: string }>();
  const renderSpy = vi.spyOn(mermaid, 'render')
    .mockImplementationOnce(() => deferredOk.promise as never)
    .mockImplementationOnce(() => deferredErr.promise as never);
  try {
    const valid = mount(MermaidDiagram, { target, props: { source: 'flowchart LR\n  X --> Y' } });
    await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1));
    await unmount(valid);
    deferredOk.resolve({ svg: '<svg><g></g></svg>' });

    const invalid = mount(MermaidDiagram, { target, props: { source: 'flowchart LR\n  X --> --> Y' } });
    await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(2));
    await unmount(invalid);
    deferredErr.reject(new Error('syntax error'));
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    renderSpy.mockRestore();
  }
});
