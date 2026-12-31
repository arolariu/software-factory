import { hash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import './ts-loader.mjs';

const { recipes } = await import('../src/server/slices/repository-information/model-catalog.ts');
const mit = (await readFile(join(import.meta.dirname, 'licenses/MIT.txt'), 'utf8')).replaceAll('\r\n', '\n');
const apache = '\n' + await readFile(join(import.meta.dirname, '../node_modules/@huggingface/tokenizers/LICENSE'), 'utf8');
const notices = new Set();
const lines = ['Optional index models (not bundled):'];
for (const { descriptor: { modelId, modelRevision }, files, notice } of recipes) {
  const { license } = files[0];
  const text = license === 'Apache-2.0' ? apache : mit.replace('<year> <copyright holders>', notice.copyright);
  if (notice.bytes !== Buffer.byteLength(text) || notice.sha256 !== hash('sha256', text)) throw new Error('Invalid model notice');
  lines.push(`${notice.copyright} (${license}): https://huggingface.co/${modelId}/tree/${modelRevision}`);
  notices.add(text);
}
lines.push('', ...notices, 'ONNX Runtime (Microsoft)', mit.replace('<year> <copyright holders>', 'Microsoft Corporation'));
await writeFile(join(process.argv[2], 'INFERENCE-NOTICES.txt'), lines.join('\n'));
