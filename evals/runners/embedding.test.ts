import { expect, it } from 'vitest';
import { evaluate, launch } from './embedding.js';

it('repeats verified offline inference through both repository connectors', async () => {
  const id = process.env['SF_EVAL_RECIPE']!;
  expect(await evaluate(id, launch(id))).toEqual([]);
});
