import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { assets, modelDirectory, verifyModelAssets } from '../src/server/slices/repository-information/model-assets.ts';

export async function stageModel(source, destination) {
  await verifyModelAssets(source);
  await mkdir(join(destination, 'onnx'), { recursive: true });
  for (const file of ['assets.json', ...Object.keys(assets.files)]) {
    await copyFile(join(source, file), join(destination, file));
  }
  await verifyModelAssets(destination);

  // Keep attribution beside the model: an extra file inside would invalidate the pinned inventory.
  const mit = await readFile(join(import.meta.dirname, 'licenses/MIT.txt'), 'utf8');
  await writeFile(join(dirname(destination), 'NOTICE.txt'), [
    'IBM Granite Embedding 97M Multilingual R2 — IBM, distributed unmodified under Apache-2.0.',
    `https://huggingface.co/${assets.model}/tree/${assets.revision}`,
    'See granite/LICENSE.txt and granite/assets.json for the license and exact files.',
    '', 'ONNX Runtime (Microsoft)', mit.replace('<year> <copyright holders>', 'Microsoft Corporation'),
  ].join('\n'));
}

if (import.meta.main) {
  await stageModel(modelDirectory, resolve(import.meta.dirname, '../dist/server/models/granite'));
}
