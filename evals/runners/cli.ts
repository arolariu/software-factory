import { spawnSync } from 'node:child_process';
import { dataset, fingerprint, freeze, frozenControl, recipeFor, recipes, runtime } from '../experiments/embedding.js';
import { selected } from '../experiments/history.js';
import { originals } from '../experiments/originals.js';
import { rankingDataset } from '../experiments/ranking.js';
import { candidates } from '../experiments/candidates.js';

function test(filter: string, id = '') {
  return spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'evals/vitest.config.ts', filter], {
    stdio: 'inherit', env: { ...process.env, SF_EVAL_RECIPE: id },
  }).status === 0;
}

const [experiment, ...requested] = process.argv.slice(2);
const defaults = selected();
const ids = requested.length ? requested : defaults;
const data = freeze();
frozenControl();
const inputs = ids.map(id => ({ id, pin: fingerprint({ runtime, recipe: recipeFor(id) }) }));
if (experiment === '--dry' && !requested.length) {
  originals();
  candidates();
  const rejected = Object.keys(recipes).filter(id => !defaults.includes(id));
  console.log(JSON.stringify({ experiment: 'embedding', dataset, cases: data.cases.length, inputs, rejected, rankingDataset }));
} else if (experiment === '--smoke' && !requested.length) {
  if (!test('evals/scorers')) process.exitCode = 1;
} else if (experiment === 'historical' && !requested.length) {
  if (!test('evaluation-v')) process.exitCode = 1;
} else if (experiment === 'originals' && !requested.length) {
  for (const id of ['212', '213']) if (!test('evals/runners/original.test.ts', id)) process.exitCode = 1;
} else if (experiment === 'capture' && !requested.length) {
  if (!test('evals/runners/capture.test.ts')) process.exitCode = 1;
} else if (experiment === 'replay' && !requested.length) {
  if (!test('evals/runners/replay.test.ts')) process.exitCode = 1;
} else if (experiment === 'ranking') {
  originals();
  candidates();
  const { recipes: shipping } = await import('../../src/server/slices/repository-information/model-catalog.js');
  const supported = ['bge', ...shipping.map(pack => pack.id)];
  if (supported.some(id => !defaults.includes(id))) throw new Error('Unqualified shipping recipe');
  if (!test('evals/scorers/evaluation-v4.test.ts')) throw new Error('Changed historical inputs');
  if (!test('evals/runners/replay.test.ts')) process.exitCode = 1;
  for (const id of requested.length ? requested : supported) {
    if (!supported.includes(id) || !test('evals/runners/ranking.test.ts', id)) process.exitCode = 1;
  }
} else if (experiment === 'embedding') {
  for (const { id } of inputs) if (!test('evals/runners/embedding.test.ts', id)) process.exitCode = 1;
} else if (experiment === 'production') {
  for (const id of requested.length ? requested : defaults.filter(id => id !== 'bge')) {
    if (!test('evals/runners/production.test.ts', id)) process.exitCode = 1;
  }
  if (!requested.length && !test('evals/runners/production.test.ts', 'handoff')) process.exitCode = 1;
} else {
  console.error('Usage: npm run eval -- --dry | --smoke | historical | originals | capture | replay | ranking [recipe ...] | embedding [recipe ...] | production [recipe ...]');
  process.exitCode = 2;
}
