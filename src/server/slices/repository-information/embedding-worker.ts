import { parentPort } from 'node:worker_threads';
import { serveEncoder } from './embedding-runtime.js';

await serveEncoder(parentPort!);
