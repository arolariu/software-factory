import { Socket } from 'node:net';
import { parentPort, workerData } from 'node:worker_threads';
import { serveEncoder } from './embedding-runtime.js';

globalThis.fetch = Socket.prototype.connect = () => { throw new Error('Offline'); };
await serveEncoder(parentPort!, workerData);
