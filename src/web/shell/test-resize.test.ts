import { expect, it } from 'vitest';
import { page } from 'vitest/browser';

it('finishes a resize only once layouts that measure themselves have caught up', async ({ onTestFinished }) => {
  const box = document.createElement('div');
  document.body.append(box);
  let measured = 0;
  const observer = new ResizeObserver(([entry]) => { measured = entry!.contentRect.width; });
  observer.observe(box);
  onTestFinished(() => { observer.disconnect(); box.remove(); });
  // Without the wait, about half of these are still out of date.
  for (let i = 0; i < 20; i++) {
    await page.viewport(i % 2 ? 360 : 700, 720);
    expect(measured).toBe(box.clientWidth);
  }
});
