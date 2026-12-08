import { mount, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import AiAssistance from './AiAssistance.svelte';

it('cancels a field request on destruction without applying its result', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  let resolve!: (value: string) => void;
  let signal: AbortSignal | undefined;
  const onResult = vi.fn();
  const component = mount(AiAssistance, {
    target,
    props: {
      mode: 'field', field: 'title', onResult,
      onGenerate: (value?: AbortSignal) => {
        signal = value;
        return new Promise<string>((done) => { resolve = done; });
      },
    },
  });

  try {
    await page.getByRole('button', { name: '✨ Generate title with AI' }).click();
    await vi.waitFor(() => expect(signal).toBeDefined());
    await unmount(component);
    expect(signal?.aborted).toBe(true);
    resolve('stale');
    await Promise.resolve();
    expect(onResult).not.toHaveBeenCalled();
  } finally {
    target.remove();
  }
});

it('rejects generated choices not in the supplied options and allows retry', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  const onGenerate = vi.fn().mockResolvedValueOnce(['unknown']).mockResolvedValueOnce(['allowed']);
  const onResult = vi.fn();
  const component = mount(AiAssistance, {
    target, props: { mode: 'field', field: 'labels', options: ['allowed'], onGenerate, onResult },
  });

  try {
    await page.getByRole('button', { name: '✨ Generate labels with AI' }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not generate labels. Try again.');
    expect(onResult).not.toHaveBeenCalled();
    await page.getByRole('button', { name: 'Retry labels' }).click();
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledWith(['allowed']));
  } finally {
    await unmount(component);
    target.remove();
  }
});

it('does not apply a whole-draft result after destruction', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  let resolve!: (value: string) => void;
  let signal: AbortSignal | undefined;
  const onResult = vi.fn();
  const component = mount(AiAssistance, {
    target, props: {
      mode: 'whole', field: 'generate', onResult,
      onGenerate: (value?: AbortSignal) => {
        signal = value;
        return new Promise<string>((done) => { resolve = done; });
      },
    },
  });
  try {
    await page.getByRole('button', { name: '✨ Generate with AI' }).click();
    await unmount(component);
    expect(signal?.aborted).toBe(true);
    resolve('stale');
    await Promise.resolve();
    expect(onResult).not.toHaveBeenCalled();
  } finally {
    target.remove();
  }
});
