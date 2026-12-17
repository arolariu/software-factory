import { createSubscriber } from 'svelte/reactivity';
import { CLOCK_TICK_INTERVAL_MS } from '../constants.js';

// One interval serves every reader: it starts with the first effect that reads the clock and stops when the last one ends.
const subscribe = createSubscriber((update) => {
  const interval = setInterval(update, CLOCK_TICK_INTERVAL_MS);
  return () => clearInterval(interval);
});

/** Shared 1-second reactive wall-clock source (`clock.now`) active only while at least one reader is mounted. */
export const clock = {
  get now() {
    subscribe();
    return Date.now();
  },
};
