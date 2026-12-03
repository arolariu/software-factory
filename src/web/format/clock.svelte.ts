import { createSubscriber } from 'svelte/reactivity';

// One interval serves every reader: it starts with the first effect that reads the clock and stops when the last one ends.
const subscribe = createSubscriber((update) => {
  const interval = setInterval(update, 1_000);
  return () => clearInterval(interval);
});

export const clock = {
  get now() {
    subscribe();
    return Date.now();
  },
};
