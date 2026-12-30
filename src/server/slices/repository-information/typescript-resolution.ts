import { Worker } from 'node:worker_threads';
import { bound, IndexLimit, maxSourceBytes } from '../../../shared/slices/repository-information/limits.js';
import type { ApprovedUnit, VerifiedReference } from './types.js';

// The pinned @typescript/typescript6 alias delegates to the locked compiler.
export const typescriptVersion = '6.0.3';

export async function resolveTypescript(inputs: readonly ApprovedUnit[], signal: AbortSignal): Promise<readonly VerifiedReference[]> {
  signal.throwIfAborted();
  if (!inputs.length) return [];
  bound('Source files', 'items', inputs.length, 5000);
  let total = 0;
  for (const unit of inputs) {
    const bytes = Buffer.byteLength(unit.text);
    bound('Source files', 'bytes', bytes, maxSourceBytes);
    bound('Source files', 'bytes', total += bytes, 64 * 1024 ** 2);
    bound('Declarations', 'items', unit.targets.length, 4096);
  }
  const source = import.meta.url.endsWith('.ts');
  const entry = new URL(source ? './typescript-worker.ts' : './typescript-worker.js', import.meta.url);
  const worker = new Worker(entry, {
    workerData: { inputs, version: typescriptVersion },
    env: {},
    execArgv: source ? ['--import', new URL('../../../../scripts/ts-loader.mjs', import.meta.url).href] : [],
    resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
  });
  const cancellation = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const stop = () => { void worker.terminate(); };
  cancellation.addEventListener('abort', stop, { once: true });
  try {
    const result = await new Promise<{ references: VerifiedReference[] } | { limit: IndexLimit['limit'] } | null>(resolve => {
      worker.once('message', resolve);
      worker.once('error', () => resolve(null));
      worker.once('exit', () => resolve(null));
    });
    cancellation.throwIfAborted();
    if (!result) throw new Error('TypeScript analysis failed');
    if ('limit' in result) throw new IndexLimit(result.limit);
    return result.references;
  } finally {
    cancellation.removeEventListener('abort', stop);
    await worker.terminate();
  }
}
