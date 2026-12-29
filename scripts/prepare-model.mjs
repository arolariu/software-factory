import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  assets, manifest, modelDirectory, readVerified, verifyBytes, verifyModelAssets,
} from '../src/server/slices/repository-information/model-assets.ts';

const { model, revision, license } = assets;
const apache = resolve(import.meta.dirname, '../node_modules/@huggingface/transformers/LICENSE');

async function download(path, limit) {
  let url = new URL(path, 'https://huggingface.co');
  const signal = AbortSignal.timeout(360_000);
  for (let hop = 0; hop < 6; hop++) {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || url.protocol !== 'https:' ||
        url.username || url.password || url.port || !/(^|\.)(huggingface\.co|hf\.co)$/.test(url.hostname)) break;
    const response = await fetch(url, { credentials: 'omit', redirect: 'manual', signal });
    if (response.status === 200) {
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        if ((length += chunk.length) > limit) throw new Error('Oversized model asset');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    url = new URL(location, url);
  }
  throw new Error('Cannot provision model');
}

async function checkOrigin(source, metadata) {
  if (!source) {
    const repo = JSON.parse(await download(`/api/models/${model}/revision/${revision}`, 1024 ** 2));
    if (repo.id === model && repo.sha === revision && repo.cardData?.license === license) return;
  } else if (metadata) {
    const repo = JSON.parse(await readFile(metadata, 'utf8'));
    if (repo.model === model && repo.revision === revision && repo.license === license) return;
  } else {
    return verifyModelAssets(source);
  }
  throw new Error('Model origin or license mismatch');
}

async function prepare(args) {
  const [mode, source, metadata] = args;
  if (args.length && !(mode === '--fetch' && args.length === 1) &&
      !(mode === '--from' && source && args.length <= 3)) {
    throw new Error('Use --fetch or --from DIR [METADATA]');
  }
  if (!mode || existsSync(modelDirectory)) return verifyModelAssets(modelDirectory);
  await checkOrigin(source, metadata);
  const staging = `${modelDirectory}-${randomUUID()}`;
  await mkdir(join(staging, 'onnx'), { recursive: true });
  try {
    for (const [name, pin] of Object.entries(assets.files)) {
      let bytes;
      if (name === 'LICENSE.txt' && (!source || metadata)) bytes = await readVerified(apache, pin);
      else if (source) bytes = await readVerified(join(source, name), pin);
      else bytes = verifyBytes(await download(`/${model}/resolve/${revision}/${name}`, pin.bytes), pin);
      await writeFile(join(staging, name), bytes, { flag: 'wx' });
    }
    await writeFile(join(staging, 'assets.json'), manifest, { flag: 'wx' });
    await verifyModelAssets(staging);
    await rename(staging, modelDirectory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

try {
  await prepare(process.argv.slice(2));
} catch {
  console.error('Missing or invalid .models/granite. Check the pinned assets and license. ' +
    'Provision a clean directory with --from DIR [METADATA] or explicitly authorize --fetch.');
  process.exitCode = 1;
}
