import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { verifyNative } from '../src/server/slices/repository-information/native-runtime.ts';

/** The npm package includes other hosts and the unused browser distribution. Only prune a production install. */
export async function pruneInference(modules) {
  const binaries = join(realpathSync(modules), 'onnxruntime-node/bin/napi-v6');
  const host = join(binaries, process.platform);
  const target = join(host, process.arch);
  for (const file of await verifyNative(target)) rmSync(join(target, file));
  for (const [folder, keep] of [[binaries, process.platform], [host, process.arch]]) {
    for (const entry of readdirSync(folder)) {
      if (entry !== keep) rmSync(join(folder, entry), { recursive: true });
    }
  }
  rmSync(join(modules, 'onnxruntime-web/dist'), { recursive: true });
}

if (import.meta.main) await pruneInference(process.argv[2]);
