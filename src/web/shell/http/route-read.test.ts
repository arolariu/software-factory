import { expect, it } from 'vitest';
import { createReadController } from './route-read.svelte.js';
import { beginRead } from './pending.js';

it('a manual refresh supersedes a poll without aborting page commands', async () => {
  const applied: string[] = [];
  const old = Promise.withResolvers<string>();
  const applying = Promise.withResolvers<void>();
  const binding = createReadController<string>(async (result) => {
    if (result.ok) {
      await applying.promise;
      applied.push(result.value);
    }
  });

  let previous: AbortSignal | undefined;
  const poll = binding.start((signal) => { previous = signal; return old.promise; });
  const refresh = binding.start(async () => 'new');
  expect(previous?.aborted).toBe(true);
  expect(binding.signal.aborted).toBe(false);
  old.resolve('old');
  await poll;
  expect(binding.pending).toBe(true);
  applying.resolve();
  await refresh;
  expect(applied).toEqual(['new']);
  expect(binding.pending).toBe(false);
  binding.dispose();
  expect(binding.signal.aborted).toBe(true);
});

it('does not replay a retired route ticket when the same page remounts after access loss', async () => {
  let owner = 'first';
  const read = beginRead(async () => owner);
  const applied: string[] = [];
  const mount = () => createReadController<string>((result) => { if (result.ok) applied.push(result.value); });
  const first = mount();
  await first.start(read);
  first.dispose();
  owner = 'second';
  const next = mount();
  await next.start(read);
  next.dispose();
  expect(applied).toEqual(['first', 'second']);
});
