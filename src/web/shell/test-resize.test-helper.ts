import { page } from 'vitest/browser';

const resize = page.viewport.bind(page);
// Kept from before a test can replace the timers.
const nextFrame = requestAnimationFrame.bind(window);

// Some layouts measure their own width, which changes them a frame after the resize. A test could catch the old one.
page.extend({
  async viewport(width: number, height: number) {
    await resize(width, height);
    await new Promise(nextFrame);
    await new Promise(nextFrame);
  },
});
