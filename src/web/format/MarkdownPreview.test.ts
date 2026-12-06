import { mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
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
  const fallback = target.querySelector('.fallback-note');
  expect(fallback?.textContent).not.toContain('Diagram could not be rendered — showing source.');
  expect(fallback?.textContent).toContain('Showing source.');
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

it('serializes Mermaid renders and continues the queue after rejection', async () => {
  const mermaid = (await import('mermaid')).default;
  const deferred = [
    Promise.withResolvers<{ svg: string }>(),
    Promise.withResolvers<{ svg: string }>(),
    Promise.withResolvers<{ svg: string }>(),
  ];
  let active = 0;
  let maximumActive = 0;
  const renderSpy = vi.spyOn(mermaid, 'render').mockImplementation((() => {
    const current = deferred[renderSpy.mock.calls.length - 1]!;
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    return current.promise.finally(() => { active -= 1; }) as never;
  }) as typeof mermaid.render);
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const components: ReturnType<typeof mount>[] = [];

  try {
    components.push(mount(MermaidDiagram, { target, props: { source: 'flowchart LR\n A --> B' } }));
    await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1));
    components.push(mount(MermaidDiagram, { target, props: { source: 'flowchart LR\n C --> D' } }));
    components.push(mount(MermaidDiagram, { target, props: { source: 'flowchart LR\n E --> F' } }));
    await Promise.resolve();
    expect(renderSpy).toHaveBeenCalledTimes(1);

    deferred[0]!.resolve({ svg: '<svg><text>first</text></svg>' });
    await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(2));
    deferred[1]!.reject(new Error('broken diagram'));
    await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(3));
    deferred[2]!.resolve({ svg: '<svg><text>third</text></svg>' });
    await vi.waitFor(() => expect(active).toBe(0));

    expect(maximumActive).toBe(1);
    expect(new Set(renderSpy.mock.calls.map(([id]) => id)).size).toBe(3);
    expect(consoleSpy).toHaveBeenCalledWith('Mermaid render failed.', expect.objectContaining({ message: 'broken diagram' }));
  } finally {
    for (const component of components) await unmount(component);
  }
});

it('discards stale results and recovers with an actionable error after a source correction', async () => {
  const mermaid = (await import('mermaid')).default;
  const state = new SvelteMap<string, string>([['source', 'flowchart LR\n A --> B']]);
  const first = Promise.withResolvers<{ svg: string }>();
  const second = Promise.withResolvers<{ svg: string }>();
  const parseError = Object.assign(new Error('Unexpected "<b>token</b>"'), { hash: { line: 4 } });
  const renderSpy = vi.spyOn(mermaid, 'render')
    .mockImplementationOnce(() => first.promise as never)
    .mockImplementationOnce(() => Promise.reject(parseError) as never)
    .mockImplementationOnce(() => second.promise as never);
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  instance = mount(MermaidDiagram, {
    target,
    props: { get source() { return state.get('source') ?? ''; } },
  });

  await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1));
  state.set('source', 'flowchart LR\n A --> --> B');
  first.resolve({ svg: '<svg><text>stale</text></svg>' });
  await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(target.querySelector('.fallback-note')?.textContent).toContain('Line 5: Unexpected "<b>token</b>"'));
  expect(target.querySelector('.fallback-note b')).toBeNull();
  expect(target.textContent).not.toContain('stale');
  expect(consoleSpy).toHaveBeenCalledWith('Mermaid render failed.', parseError);

  state.set('source', 'flowchart LR\n A --> C');
  await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(3));
  second.resolve({ svg: '<svg><text>recovered</text></svg>' });
  await expect.element(page.getByRole('img', { name: 'Rendered Mermaid diagram' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Diagram', exact: true })).toBeVisible();
  expect(target.textContent).toContain('recovered');
  expect(target.querySelector('.fallback-note')).toBeNull();
});

it('normalizes Mermaid diagnostic lines without conflicting with parser locations', async () => {
  const mermaid = (await import('mermaid')).default;
  const state = new SvelteMap<string, string>([['source', 'one']]);
  const errors = [
    Object.assign(new Error('Parser rejected the token'), { hash: { line: 3, loc: { first_line: 8 } } }),
    Object.assign(new Error('Parser rejected the token'), { hash: { line: 3 } }),
    Object.assign(new Error('Parse error on line 2'), { hash: { line: 3 } }),
  ];
  const renderSpy = vi.spyOn(mermaid, 'render').mockImplementation(() => Promise.reject(errors.shift()));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  instance = mount(MermaidDiagram, {
    target,
    props: { get source() { return state.get('source') ?? ''; } },
  });

  await vi.waitFor(() => expect(target.querySelector('.fallback-note')?.textContent).toContain('Line 8: Parser rejected the token'));
  state.set('source', 'two');
  await vi.waitFor(() => expect(target.querySelector('.fallback-note')?.textContent).toContain('Line 4: Parser rejected the token'));
  state.set('source', 'three');
  await vi.waitFor(() => expect(target.querySelector('.fallback-note')?.textContent).toContain('Parse error on line 2'));
  expect(target.querySelector('.fallback-note')?.textContent).not.toContain('Line 4:');
  expect(renderSpy).toHaveBeenCalledTimes(3);
});
