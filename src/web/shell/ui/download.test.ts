import { afterEach, expect, it, vi } from 'vitest';
import { triggerDownload } from './download.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('keeps the content around for a minute, because WebKit reads it later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const clicked: [name: string, url: string][] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
    clicked.push([this.download, this.href]);
  });
  triggerDownload('insights.csv', 'text/csv', 'a,b');
  const [name, url] = clicked[0]!;
  expect(name).toBe('insights.csv');
  expect(document.querySelector('a[download]')).toBeNull();
  const content = async () => (await fetch(url)).text();
  vi.advanceTimersByTime(59_000);
  await expect(content()).resolves.toBe('a,b');
  vi.advanceTimersByTime(1_000);
  await expect(content()).rejects.toThrow();
});