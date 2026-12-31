import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { summarize } from '../scorers/ranking.js';
import { fingerprint, recipeFor } from './embedding.js';
import { rankingDataset, revisions } from './ranking.js';

const pins = {
  212: { results: '9267303975a3801fb13c4df7665aaca9f3ed7c19ed226221777edc9337897d57',
    costs: '20fc05963bb6fd96461bfef1f5c9e6a0c9b0b0584e40d8aab278a65a92e5b13e' },
  213: { results: '44d2e5a993c688cd1e35d893bf9684f4220773155ada336bc85314103cda75ad',
    costs: '1f03cd7bfbcc4e77ef1d3b1b9d2d529504c801b89b1d790926822ae2584f959b' },
};

export function verifyOriginal(id: keyof typeof pins, bytes: Buffer) {
  if (hash('sha256', bytes) !== pins[id].results) throw new Error('Original result fingerprint mismatch');
  const result = JSON.parse(bytes.toString());
  const recipe = recipeFor('bge');
  const model = fingerprint({ version: '4.3.2', files: recipe.files, revision: recipe.revision });
  if (result.revision !== revisions[id] || result.dataset !== rankingDataset || result.model !== model) {
    throw new Error('Unmatched original reader');
  }
  const costs = readFileSync(new URL(`../results/ranking-v1/costs-${id}.json`, import.meta.url));
  if (hash('sha256', costs) !== pins[id].costs || JSON.parse(costs.toString()).fingerprint !== fingerprint(result)) {
    throw new Error('Original cost fingerprint mismatch');
  }
  return summarize(result.rows);
}

export function originals() {
  const load = (id: keyof typeof pins) => verifyOriginal(id,
    readFileSync(new URL(`../results/ranking-v1/original-${id}.json`, import.meta.url)));
  return { original: load(212), ranked: load(213) };
}
