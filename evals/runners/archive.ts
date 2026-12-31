import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { evaluationFixture } from '../../src/server/slices/repository-information/evaluation.test-helper.js';
import type { validateSnapshot } from '../../src/server/slices/repository-information/snapshot.js';
import type { EmbeddingLease } from '../../src/server/slices/repository-information/types.js';
import { fingerprint, recipeFor } from '../experiments/embedding.js';
import { revisions } from '../experiments/ranking.js';
import { verifyBytes } from './encoder.js';

type Model = Pick<EmbeddingLease, 'query' | 'similarity'> & {
  embed: EmbeddingLease['encode'];
  countTokens(text: string): number;
};

// Never reimplement an old reader or switch the checkout to an old commit.
// The historical module locates its verified offline model relative to itself.
export async function archive(revision: typeof revisions[keyof typeof revisions]) {
  if (!Object.values(revisions).includes(revision)) throw new Error('Unknown reader');
  mkdirSync('evals/reports', { recursive: true });
  const root = mkdtempSync(resolve('evals/reports/r-'));
  const dispose = () => rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  try {
    const tar = join(root, 'source.tar');
    execFileSync('git', ['--no-replace-objects', '-c', 'core.autocrlf=false', 'archive', '--format=tar',
      `--output=${tar}`, revision, 'src/server', 'src/shared', 'agents', 'package.json']);
    execFileSync('tar', ['-xf', tar, '-C', root]);
    const folder = 'src/server/slices/repository-information';
    for (const file of ['reader.ts', 'ranking.ts', 'embeddings.ts', 'evaluation.test-helper.ts']) {
      const path = `${folder}/${file}`;
      const bytes = readFileSync(join(root, path));
      const expected = execFileSync('git', ['--no-replace-objects', 'show', `${revision}:${path}`]);
      if (!bytes.equals(expected)) throw new Error('Reader archive mismatch');
    }
    const recipe = recipeFor('bge');
    const destination = join(root, 'dist/models/bge');
    mkdirSync(join(destination, 'onnx'), { recursive: true });
    for (const [name, pin] of Object.entries(recipe.files)) {
      const source = join(process.env['SF_EVAL_BGE'] ?? 'dist/models/bge', name);
      verifyBytes(readFileSync(source), pin);
      copyFileSync(source, join(destination, name));
    }
    const version = JSON.parse(readFileSync('node_modules/@huggingface/transformers/package.json', 'utf8')).version;
    if (version !== '4.3.2') throw new Error('Original transformers runtime missing');
    const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(root, folder, file)).href);
    const { evaluationFixture: fixture }: { evaluationFixture: typeof evaluationFixture } = await load('evaluation.test-helper.ts');
    const { validateSnapshot: decode }: { validateSnapshot: typeof validateSnapshot } = await load('snapshot.ts');
    const { openLocalModel }: { openLocalModel(): Promise<Model> } = await load('embeddings.ts');
    const modelPin = fingerprint({ version, files: recipe.files, revision: recipe.revision });
    const descriptor = {
      modelId: recipe.model, modelRevision: recipe.revision, dimensions: recipe.dimensions,
      tokenizerVersion: `transformers.js-${version}:int8:cls:normalized:batch16:query-v1`,
      pooling: recipe.pooling, normalization: 'l2', quantization: recipe.graph,
      inputRecipe: modelPin, assetDigest: fingerprint(recipe.files),
    };
    async function open() {
      const model = await openLocalModel();
      return { descriptor, encode: model.embed, query: model.query, similarity: model.similarity,
        budget: { countTokens: model.countTokens, maxTokens: 384 }, async release() {} };
    }
    return {
      modelPin, dispose, decode, embedding: { descriptor, open },
      async fixture(texts: Map<string, string>) {
        const base = await fixture(texts);
        // The old test helper uses placeholder object IDs. Supply real Git blobs
        // to every version without modifying any archived module or reader.
        const { reader } = await base.deps.access(base.owner, base.connectionId);
        reader.list = async () => [...texts].map(([path, text]) => {
          const size = Buffer.byteLength(text);
          return { path, size, blob: hash('sha1', `blob ${size}\0${text}`) };
        });
        return base;
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
