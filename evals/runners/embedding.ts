import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { serialize } from 'node:v8';
import { pairedRepositories } from '../../src/server/core/composition/repository-parity.test-helper.js';
import { embeddingControls, embeddingInputs, overlap } from '../../src/server/slices/repository-information/evaluation.test-helper.js';
import { dataset, fingerprint, freeze, frozenControl, recipeFor, runtime } from '../experiments/embedding.js';
import { assess, costsExceeded, mean, scores } from '../scorers/embedding.js';
import { encoder } from './encoder.js';

type Inputs = ReturnType<typeof embeddingInputs>;
type Model = Pick<Awaited<ReturnType<typeof encoder>>, 'passage' | 'query'>;
type Adapter = Awaited<ReturnType<typeof pairedRepositories>>['classic'];

const signal = AbortSignal.timeout(600_000);
const permanent = 'd57c9c2891b8a342c58e150257d9b5561336da88636c1205b0aa815399c84f1d';

function corpus() {
  const data = freeze();
  const controls = embeddingControls();
  if (fingerprint([...controls.files, ...controls.queries]) !== permanent) throw new Error('Changed permanent probes');
  const files = new Map([...controls.files, ...Object.entries(data.files).map(([path, text]) => [`cases/${path}`, text] as const)]);
  files.set('limits.md', data.limits);
  return { files, cases: data.cases, probes: [...controls.queries] };
}

function rank(inputs: Inputs, query: Float32Array, path: string) {
  function cosine({ vector }: Inputs[number]) {
    const dot = vector.reduce((sum, value, i) => sum + value * query[i]!, 0);
    return dot / (Math.hypot(...vector) * Math.hypot(...query));
  }
  const sorted = inputs.map(input => ({ ...input, score: cosine(input) }))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const index = sorted.findIndex(input => input.path === path);
  if (index < 0) throw new Error('Missing target');
  return index + 1;
}

async function querySet(data: ReturnType<typeof corpus>, records: Inputs, model: Model) {
  const fresh = records.filter(r => r.path.startsWith('cases/'));
  const controls = records.filter(r => !r.path.startsWith('cases/') && r.path !== 'limits.md');
  if (fresh.length !== 36 || controls.length !== 13) throw new Error('Changed candidate pool');
  const queryMs: number[] = [];
  const repeated: Float32Array[] = [];
  async function query(text: string) {
    const start = performance.now();
    const vector = await model.query(text, signal);
    queryMs.push(performance.now() - start);
    repeated.push(vector);
    return vector;
  }
  const observations = [];
  for (const item of data.cases) {
    const path = `cases/${item.path}`;
    const target = fresh.find(r => r.path === path);
    if (target?.kind !== item.kind) throw new Error('Unexpected target kind');
    const vector = await query(item.query);
    observations.push({
      direction: item.direction, kind: item.kind, shape: item.shape, rank: rank(fresh, vector, path),
      sectionRank: item.kind === 'section' ? rank(fresh.filter(r => r.kind === 'section'), vector, path) : 0,
      zeroOverlap: overlap(item.query, target.terms) === 0,
    });
  }
  const probes = [];
  for (const [path, text] of data.probes) {
    if (overlap(text, controls.find(r => r.path === path)!.terms)) throw new Error('Probe overlap');
    probes.push(rank(controls, await query(text), path));
  }
  return { metrics: scores(observations, probes), queryMs, digest: fingerprint([observations, probes, repeated]) };
}

async function measure(adapter: Adapter, data: ReturnType<typeof corpus>, model: Model, timings: number[]) {
  timings.length = 0;
  const start = performance.now();
  const { records, blobGets } = await adapter.index();
  const publishMs = performance.now() - start;
  const tree = await adapter.readTree(adapter.head());
  const inputs = embeddingInputs(records);
  const split = records.find(doc => doc.file.path === 'limits.md');
  if (!split || split.records.length < 19 || blobGets || records.length !== timings.length) throw new Error('Index contract');
  const first = await querySet(data, inputs, model);
  const second = await querySet(data, inputs, model);
  if (first.digest !== second.digest) throw new Error('Non-repeating query');
  const fileTimes = new Map(records.map(({ file }, i) => [file.path, timings[i]!]));
  const targetMs = Object.fromEntries(Object.keys(first.metrics.directions).map(direction => [direction,
    mean(data.cases.filter(row => row.direction === direction).map(row => fileTimes.get(`cases/${row.path}`)!))]));
  const latencies = [...first.queryMs, ...second.queryMs].sort((a, b) => a - b);
  const costs = {
    publishMs, fileMs: mean(timings), targetMs, queryMs: latencies.at(-1)!, meanQueryMs: mean(latencies),
    p95QueryMs: latencies[Math.ceil(latencies.length * 0.95) - 1]!,
    index: [...tree.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0),
    shard: Math.max(...[...tree].filter(([key]) => key.startsWith('records/')).map(([, value]) => Buffer.byteLength(value))),
    retained: serialize({ records, inputs }).length, files: records.length, vectors: inputs.length,
  };
  return { metrics: first.metrics, digest: fingerprint([records, first.digest]), costs };
}

export async function benchmark(model: Model) {
  const data = corpus();
  const { passage } = model;
  const timings: number[] = [];
  const pair = await pairedRepositories(data.files, {
    descriptor: passage.descriptor,
    open: async () => ({
      descriptor: passage.descriptor, budget: passage.budget,
      async encode(inputs, signal) {
        const start = performance.now();
        const output = await passage.encode(inputs, signal);
        timings.push(performance.now() - start);
        return output;
      },
    }),
  });
  const classic = await measure(pair.classic, data, model, timings);
  const github = await measure(pair.github, data, model, timings);
  if (classic.digest !== github.digest) throw new Error('Connector parity');
  return { metrics: classic.metrics, classic: classic.costs, github: github.costs };
}

export function launch(id: string) {
  const directory = id === 'bge' && process.env['SF_EVAL_BGE'] ?
    resolve(process.env['SF_EVAL_BGE']) : resolve(process.env['SF_EVAL_MODELS'] ?? '.models', id);
  return fork(new URL('./cpu.ts', import.meta.url), [id, directory], {
    env: {}, silent: true, serialization: 'advanced',
    execArgv: ['--import', new URL('../../scripts/ts-loader.mjs', import.meta.url).href],
  });
}

export async function evaluate(id: string, child: ChildProcess) {
  const recipe = recipeFor(id);
  const info = { id, dataset, permanent, recipe: fingerprint({ runtime, recipe }),
    platform: `${process.platform}-${process.arch}`, node: process.version };
  mkdirSync('evals/reports', { recursive: true });
  const save = (value: object) => writeFileSync(`evals/reports/${id}.json`, JSON.stringify({ ...info, ...value }, null, 2) + '\n');
  let stage = 'load';
  try {
    const model = await encoder(child, recipe);
    stage = 'index-and-query';
    const { metrics, classic, github } = await benchmark(model);
    const shared = { assets: Object.values(recipe.files).reduce((sum, pin) => sum + pin.bytes, 0),
      coldMs: model.coldMs, peakKiB: await model.close() };
    const control = frozenControl();
    const reference = fingerprint(metrics) === fingerprint(control) ? [] : ['control-drift'];
    const failures = [
      ...costsExceeded({ ...shared, ...classic }).map(key => `classic:${key}`),
      ...costsExceeded({ ...shared, ...github }).map(key => `github:${key}`),
      ...(id === 'bge' ? reference : assess(metrics, control)),
    ];
    save({ inputs: model.inputs, outputs: model.outputs, ...shared, classic, github, metrics, failures });
    return failures;
  } catch {
    save({ failures: [stage] });
    return [stage];
  } finally {
    if (child.connected) child.kill();
  }
}
