import { parentPort } from 'node:worker_threads';
import { embed } from '@ternlight/base';

parentPort?.on('message', (inputs: string[]) => {
  parentPort!.postMessage(inputs.map(text => embed(text)));
});
