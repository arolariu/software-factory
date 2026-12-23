import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import ImageLightbox from './ImageLightbox.svelte';
import { mappedScroll } from './ImageComparison.svelte';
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

it('keeps code copy exact, wraps wide blocks, and jumps to duplicate headings by position', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const markdown = '# Plan\n\n## Checks\n\n```ts\n<literal>\n```\n\n## Checks\n\n|File|\n|---|\n|A|';
  instance = mount(MarkdownPreview, { target, props: { markdown, outline: true } });
  expect(target.querySelector('.md-table-wrap')?.getAttribute('tabindex')).toBe('0');
  await page.getByRole('button', { name: 'Wrap lines' }).click();
  expect(getComputedStyle(target.querySelector('pre')!).whiteSpace).toBe('pre-wrap');
  await page.getByRole('button', { name: 'Copy code' }).click();
  expect(write).toHaveBeenCalledWith('<literal>');
  await page.getByText('Jump to section').click();
  await page.getByRole('button', { name: 'Checks' }).last().click();
  expect(document.activeElement).toBe(target.querySelectorAll('h2')[1]);
});

it('tracks scrolling independently of the original outline entry and returns there by keyboard', async () => {
  const url = location.href;
  target.style.cssText = 'height:230px; overflow:auto';
  const markdown = '# First\n\n## Repeated\n\n```\n# skipped\n```\n\n## Third\n\n## Repeated\n\n' +
    'paragraph\n\n'.repeat(20) + '## Fifth\n\n' + 'more\n\n'.repeat(30);
  instance = mount(MarkdownPreview, { target, props: { markdown, outline: true } });
  await page.getByText('Jump to section').click();
  const fourth = page.getByRole('button', { name: 'Repeated' }).last();
  await fourth.click();
  await expect.element(fourth).toHaveAttribute('aria-current', 'location');
  await userEvent.keyboard('{ArrowDown}');
  expect(document.activeElement).toBe(target.querySelectorAll('h2')[2]);
  target.querySelectorAll('h2')[3]!.scrollIntoView({ block: 'start' });
  await expect.element(page.getByRole('button', { name: 'Fifth' })).toHaveAttribute('aria-current', 'location');
  await userEvent.keyboard('{Escape}');
  await expect.element(fourth).toHaveFocus();
  const fifth = page.getByRole('button', { name: 'Fifth' });
  await fifth.click();
  await page.getByRole('button', { name: /Return to outline/ }).click();
  await expect.element(fifth).toHaveFocus();
  expect(location.href).toBe(url);
});

it('steps between mapped screenshots by keyboard, with an unscaled zoom option', async () => {
  const images = new Map(['a', 'b'].map((key) => [key, `/api/connections/c/attachments/${key}/preview`]));
  instance = mount(MarkdownPreview, { target, props: { markdown: '![Before](a) ![After](b)', images } });
  await page.getByRole('button', { name: 'Enlarge Before' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '100%' }).click();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(dialog.getByRole('img', { name: 'After' })).toHaveAttribute('src', images.get('b')!);
  await userEvent.keyboard('{ArrowLeft}{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
});

it('compares distinct mapped images, keeps both captions and restores focus on exit', async () => {
  const images = new Map(['a', 'b', 'c'].map((key) => [key, `/api/connections/c/attachments/${key}/preview`]));
  const markdown = '![Old](a) ![Duplicate](a) ![New](b) ![Other](c) ![Remote](https://example.com/other.png)';
  instance = mount(MarkdownPreview, { target, props: { markdown, images } });
  const trigger = page.getByRole('button', { name: 'Enlarge Old' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Screenshot' });
  const compare = dialog.getByRole('button', { name: 'Compare' });
  await compare.click();
  const before = dialog.getByRole('combobox', { name: 'Before' });
  const after = dialog.getByRole('combobox', { name: 'After' });
  expect(after.element().textContent).not.toMatch(/Old|Duplicate|Remote/);
  expect((after.element() as HTMLSelectElement).selectedOptions[0]?.text).toBe('New');
  await after.selectOptions('Other');
  await dialog.getByRole('button', { name: 'Swap' }).click();
  expect((before.element() as HTMLSelectElement).selectedOptions[0]?.text).toBe('Other');
  expect((after.element() as HTMLSelectElement).selectedOptions[0]?.text).toBe('Old');
  const comparison = dialog.getByRole('region', { name: 'Screenshot comparison' }).element() as HTMLElement;
  comparison.style.inlineSize = '719px';
  const afterSide = dialog.getByRole('button', { name: 'Show After' });
  await afterSide.click();
  expect(comparison.querySelectorAll('figure:not([hidden])')).toHaveLength(1);
  await expect.element(dialog.getByText(/After image unavailable/)).toBeVisible();
  comparison.style.inlineSize = '720px';
  await vi.waitFor(() => expect(comparison.querySelectorAll('figure:not([hidden])')).toHaveLength(2));
  expect(comparison.textContent).toMatch(/Before · Other.*After · Old/s);
  await dialog.getByRole('button', { name: 'Back to single' }).click();
  await expect.element(compare).toHaveFocus();
  await compare.click();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
});

it('synchronizes actual-size scrolling as a proportion of each image overflow', async ({ onTestFinished }) => {
  const original = [innerWidth, innerHeight] as const;
  onTestFinished(() => page.viewport(...original));
  await page.viewport(1080, 720);
  expect(mappedScroll(50, 100, 400)).toBe(200);
  expect(mappedScroll(50, 0, 400)).toBe(0);
  expect(mappedScroll(105, 100, 400)).toBe(400);
  const images = [1600, 2800].map((width) => ({
    alt: width === 1600 ? '' : `Example ${width}`,
    url: URL.createObjectURL(new Blob([`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="900"/>`], { type: 'image/svg+xml' })),
  }));
  onTestFinished(() => images.forEach(({ url }) => URL.revokeObjectURL(url)));
  instance = mount(ImageLightbox, { target, props: { images, index: 1 } });
  await page.getByRole('button', { name: 'Compare' }).click();
  await expect.element(page.getByText('After · Screenshot 1')).toBeVisible();
  const pane = (side: string) => page.getByRole('region', { name: `${side} preview` }).element() as HTMLElement;
  const left = pane('Before');
  const pointer = (type: string, clientX: number) =>
    left.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, pointerType: 'mouse', bubbles: true }));
  const capture = vi.spyOn(left, 'setPointerCapture').mockImplementation(() => {});
  const captured = vi.spyOn(left, 'hasPointerCapture').mockReturnValue(true);
  pointer('pointerdown', 90);
  expect(capture).not.toHaveBeenCalled();
  await page.getByRole('button', { name: '100%' }).click();
  await expect.element(page.getByRole('region', { name: 'After preview' })).toBeVisible();
  const right = pane('After');
  const ratio = (node: HTMLElement) => node.scrollLeft / (node.scrollWidth - node.clientWidth);
  await vi.waitFor(() => expect(left.scrollWidth).toBeGreaterThan(left.clientWidth));
  left.focus();
  await userEvent.keyboard('{ArrowRight}');
  await vi.waitFor(() => {
    expect(ratio(left)).toBeGreaterThan(0);
    expect(ratio(right)).toBeCloseTo(ratio(left), 2);
  });
  // The arrow key scrolls smoothly. Moving the other image early would add the rest of that scroll.
  for (let still = 0, last = -1; still < 5; last = left.scrollLeft) {
    await new Promise(requestAnimationFrame);
    still = left.scrollLeft === last ? still + 1 : 0;
  }
  right.scrollLeft = (right.scrollWidth - right.clientWidth) / 2;
  await vi.waitFor(() => expect(ratio(left)).toBeCloseTo(0.5, 2));
  const position = left.scrollLeft;
  pointer('pointerdown', 90);
  pointer('pointermove', 10);
  captured.mockReturnValue(false);
  pointer('pointermove', 60);
  await vi.waitFor(() => {
    expect(left.scrollLeft - position).toBeCloseTo(80, 0);
    expect(ratio(right)).toBeCloseTo(ratio(left), 2);
  });
  await page.getByRole('button', { name: 'Fit' }).click();
  await vi.waitFor(() => expect(left.scrollLeft + right.scrollLeft).toBe(0));
});

it('keeps Classic Git screenshot lightboxes scoped to the current repository', async () => {
  const localRepositoryId = '11111111-1111-4111-8111-111111111111';
  const local = `/api/connectors/local/attachments/${localRepositoryId}/${'a'.repeat(40)}/${'b'.repeat(40)}/${'c'.repeat(64)}.png`;
  const foreign = local.replace(localRepositoryId, '22222222-2222-4222-8222-222222222222');
  const hosted = '/api/connections/c/attachments/a/preview';
  const markdown = `![Local evidence](${local}) ![Other repository](${foreign}) ![Hosted receipt](${hosted}) ![Remote](https://example.com/image.png)`;
  instance = mount(MarkdownPreview, { target, props: { markdown, localRepositoryId,
    images: new Map([[foreign, foreign], [hosted, hosted]]) } });
  const enlarge = page.getByRole('button', { name: 'Enlarge Local evidence' });
  await expect.element(enlarge).toBeVisible();
  expect(target.querySelectorAll('img')).toHaveLength(1);
  await enlarge.click();
  const dialog = page.getByRole('dialog', { name: 'Screenshot' });
  await expect.element(dialog.getByRole('img', { name: 'Local evidence' })).toHaveAttribute('src', local);
  await expect.element(dialog.getByRole('button', { name: 'Next image' })).not.toBeInTheDocument();
  await expect.element(dialog.getByRole('button', { name: 'Compare' })).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
});

it('leaves arrows to a dialog above the lightbox and to controls that already handled them', async () => {
  const images = new Map(['a', 'b'].map((key) => [key, `/api/connections/c/attachments/${key}/preview`]));
  instance = mount(MarkdownPreview, { target, props: { markdown: '![Before](a) ![After](b)', images } });
  await page.getByRole('button', { name: 'Enlarge Before' }).click();
  const dialog = page.getByRole('dialog', { name: 'Screenshot' });
  const overlay = document.body.appendChild(document.createElement('dialog'));
  const search = overlay.appendChild(document.createElement('input'));
  try {
    overlay.showModal();
    search.value = 'query';
    search.setSelectionRange(2, 2);
    await userEvent.keyboard('{ArrowLeft}');
    expect(search.selectionStart).toBe(1);
  } finally {
    overlay.close();
    overlay.remove();
  }
  await expect.element(dialog.getByRole('img', { name: 'Before' })).toBeVisible();
  const handled = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
  handled.preventDefault();
  dialog.getByRole('button', { name: 'Fit' }).element().dispatchEvent(handled);
  await tick();
  await expect.element(dialog.getByRole('img', { name: 'Before' })).toBeVisible();
});

it.each([1, 2])('scrolls a focused actual-size preview without stepping through %i screenshots', async (count) => {
  const images = new Map(['a', 'b'].map((key) => [key, `/api/connections/c/attachments/${key}/preview`]));
  const markdown = count === 1 ? '![Before](a)' : '![Before](a) ![After](b)';
  instance = mount(MarkdownPreview, { target, props: { markdown, images } });
  await page.getByRole('button', { name: 'Enlarge Before' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '100%' }).click();
  const region = dialog.getByRole('region', { name: 'Image preview' }).element() as HTMLElement;
  // An unresolved preview has zero height and contributes no scrollable area.
  Object.assign(region.querySelector('img')!.style, { width: '3000px', height: '120px' });
  region.focus();
  expect(region.scrollWidth).toBeGreaterThan(region.clientWidth);
  await userEvent.keyboard('{ArrowRight}');
  await expect.poll(() => region.scrollLeft).toBeGreaterThan(0);
  await expect.element(dialog.getByRole('img', { name: 'Before' })).toBeVisible();
  if (count === 2) {
    await dialog.getByRole('button', { name: 'Next image' }).click();
    await expect.element(dialog.getByRole('img', { name: 'After' })).toBeVisible();
  }
});

it('uses a fallback image name, keeps modified arrows native and wraps image navigation across code blocks', async () => {
  const images = new Map(['a', 'b'].map((key) => [key, `/api/connections/c/attachments/${key}/preview`]));
  const markdown = '![](a)\n\n```\nfirst\nsecond\n```\n\n![Second](b)';
  instance = mount(MarkdownPreview, { target, props: { markdown, images } });
  await expect.element(page.getByText('text · 2 lines')).toBeVisible();
  await page.getByRole('button', { name: 'Enlarge screenshot' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Previous image' }).click();
  await expect.element(dialog.getByRole('status')).toMatchTextContent('2 of 2 · Second');
  await userEvent.keyboard('{Control>}{ArrowRight}{/Control}');
  await expect.element(dialog.getByRole('img', { name: 'Second' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Next image' }).click();
  await dialog.getByRole('button', { name: '100%' }).click();
  await dialog.getByRole('button', { name: 'Fit' }).click();
  await expect.element(dialog.getByRole('button', { name: 'Fit' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(dialog.getByRole('status')).toMatchTextContent('1 of 2');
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
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await page.getByRole('button', { name: 'Download SVG' }).click();
  expect(download.mock.contexts[0]).toMatchObject({ download: 'diagram.svg' });
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect.element(page.getByRole('dialog').getByRole('img')).toBeVisible();
  await userEvent.keyboard('{Escape}');

  // Zoom controls adjust scale and reset
  const stage = page.getByRole('img', { name: 'Rendered Mermaid diagram' }).element();
  const capture = vi.spyOn(stage, 'setPointerCapture').mockImplementation(() => {});
  const hasCapture = vi.spyOn(stage, 'hasPointerCapture').mockReturnValue(true);
  const drag = (type: string, x: number, button = 0) =>
    stage.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: x, button, bubbles: true }));
  drag('pointerdown', 50);
  expect(capture).not.toHaveBeenCalled();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.element(page.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('120%');
  drag('pointerdown', 50, 2);
  expect(capture).not.toHaveBeenCalled();
  drag('pointerdown', 50);
  drag('pointermove', 30);
  expect(stage.scrollLeft).toBe(20);
  hasCapture.mockReturnValue(false);
  drag('pointermove', 10);
  expect(stage.scrollLeft).toBe(20);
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
