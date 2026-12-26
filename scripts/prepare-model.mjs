import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assets, descriptor } from '../src/server/slices/repository-information/model-assets.ts';

const target = join(import.meta.dirname, '../dist/models/bge');
const source = `https://huggingface.co/${descriptor.modelId}/resolve/${descriptor.modelRevision}`;
await mkdir(join(target, 'onnx'), { recursive: true });
for (const [file, digest] of Object.entries(assets)) {
  const path = join(target, file);
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const cached = !!bytes;
  if (!cached) {
    const response = await fetch(`${source}/${file}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Cannot provision ${file}: HTTP ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error(`Invalid ${file} digest. Remove the damaged file from dist/models/bge and run npm run model:prepare.`);
  }
  if (!cached) await writeFile(path, bytes, { flag: 'wx' });
}
const license = await readFile(join(import.meta.dirname, 'licenses/MIT.txt'), 'utf8');
await writeFile(join(target, 'LICENSE.txt'), `BAAI/bge-small-en-v1.5\n${source}\n\n` +
  license.replace('<year> <copyright holders>', 'the BGE model authors (BAAI)') +
  '\nONNX Runtime\nhttps://github.com/microsoft/onnxruntime\n\n' +
  license.replace('<year> <copyright holders>', 'Microsoft Corporation'));
