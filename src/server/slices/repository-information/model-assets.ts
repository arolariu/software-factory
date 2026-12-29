import { hash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';

// This file also runs directly under Node during provisioning, before the server is built.
export const modelDirectory = resolve(import.meta.dirname,
  import.meta.url.endsWith('.ts') ? '../../../../.models/granite' : '../../models/granite');
export const graph = 'model_quint8_avx2';
export const assets = {
  model: 'ibm-granite/granite-embedding-97m-multilingual-r2',
  revision: 'd0638e6c9b1f30388df3fd3187951b547c422883',
  license: 'apache-2.0',
  files: {
    'LICENSE.txt': { bytes: 11358, sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30' },
    'config.json': { bytes: 1216, sha256: 'de948b0bdc6f356afad7a84b276d8dd7e7fe10fb9add1bb5e610621c28e41ebc' },
    'tokenizer_config.json': { bytes: 12860, sha256: '6ed69389e30a8ecabfce2f9ebcdf0c908b34056f24d994340f2f216521c057d5' },
    'special_tokens_map.json': { bytes: 871, sha256: '013787ee251ff611722479197c00853b62113ad303cb0a36524231783c676c69' },
    'tokenizer.json': { bytes: 25301672, sha256: '4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f' },
    [`onnx/${graph}.onnx`]: { bytes: 98247878, sha256: 'a6022dd8220ea6f6595562a1328ee216f4a94faa55362f2f4747c80f1e78772e' },
  },
} as const;

export const manifest = `${JSON.stringify(assets, null, 2)}\n`;
export const assetDigest = hash('sha256', manifest);

type Pin = { bytes: number; sha256: string };

export function verifyBytes(bytes: Uint8Array, pin: Pin) {
  if (bytes.length !== pin.bytes || hash('sha256', bytes) !== pin.sha256) throw new Error('Model asset mismatch');
  return bytes;
}

export async function readVerified(file: string, pin: Pin) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size !== pin.bytes) throw new Error('Invalid model asset');
  return verifyBytes(await fs.readFile(file), pin);
}

export async function verifyModelAssets(directory: string) {
  // Don't let an optional, unpinned file change how the pipeline loads the model.
  const onnx = join(directory, 'onnx');
  if (!(await fs.lstat(directory)).isDirectory() || !(await fs.lstat(onnx)).isDirectory() ||
      (await fs.readdir(directory)).length !== Object.keys(assets.files).length + 1 ||
      (await fs.readdir(onnx)).length !== 1) throw new Error('Invalid model directory');
  await readVerified(join(directory, 'assets.json'), { bytes: Buffer.byteLength(manifest), sha256: assetDigest });
  for (const [name, pin] of Object.entries(assets.files)) await readVerified(join(directory, name), pin);
}
