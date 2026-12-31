import { readFileSync } from 'node:fs';
import { dataset, fingerprint, recipeFor, recipes, runtime, type Recipe } from './embedding.js';

const reports: Record<string, string> = {
  bge: 'a753fcff86cc8b2e77b212525f9fa0f88f4f519b1be2bce935fe667538bae895',
  granite: 'e09a36cfd9ab7a526cefbcff45e362641d07fa3285473ff20fd340eefe04992f',
  granite311: '332bf3d37ef03adc3e3cdd6dd2924adb2d0f0e7dd68b8df8fe6692049d4b289c',
  arctic: '59f16f610920eaad0e938848381eaa5a56e61ecebcb0835eb726aa612ae079f9',
  bekko8: 'aed587e4908864d31e9a80fd4d910b3f72942e82f5eb76cc35c1e14316d2db2f',
  bekko25: '1d913dd26ec94db89a9ce835f131b9ebf5c5535d2200fc80525c41e48ca700f4',
};

export function checkedHistory(id: string, recipe: Recipe) {
  if (!Object.hasOwn(reports, id)) throw new Error('Missing historical report');
  const report = JSON.parse(readFileSync(new URL(`../results/${id}.json`, import.meta.url), 'utf8'));
  if (fingerprint(report) !== reports[id] || report.dataset !== dataset ||
      report.recipe !== fingerprint({ runtime, recipe })) throw new Error('Historical recipe mismatch');
  return report.failures.length === 0;
}

export function selected() {
  const ids = Object.keys(recipes).filter(id => checkedHistory(id, recipeFor(id)));
  if (!ids.includes('bge') || !ids.includes('granite') || new Set(ids.map(id => recipeFor(id).model)).size < 5) {
    throw new Error('Incomplete qualification pool');
  }
  return ids;
}
