import { parentPort, workerData } from 'node:worker_threads';
import ts from 'typescript';
import { IndexLimit } from '../../../shared/slices/repository-information/limits.js';
import { bindTypescript } from './typescript-compiler.js';
import type { ApprovedUnit } from './types.js';

const { inputs, version } = workerData as { inputs: ApprovedUnit[]; version: string };
try {
  if (ts.version !== version) throw new Error('Unexpected compiler version');
  parentPort!.postMessage({ references: bindTypescript(inputs) });
} catch (error) {
  // Diagnostics and exception messages can contain source text.
  parentPort!.postMessage(error instanceof IndexLimit ? { limit: error.limit } : null);
}
