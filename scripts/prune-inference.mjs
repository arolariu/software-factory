import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

/** The npm package includes other hosts and the unused browser distribution. Only prune a production install. */
export function pruneInference(modules) {
  const binaries = join(modules, 'onnxruntime-node/bin/napi-v6');
  const host = join(binaries, process.platform);
  if (!readdirSync(join(host, process.arch)).includes('onnxruntime_binding.node')) {
    throw new Error('Missing native ONNX Runtime binding');
  }
  for (const [folder, keep] of [[binaries, process.platform], [host, process.arch]]) {
    for (const entry of readdirSync(folder)) {
      if (entry !== keep) rmSync(join(folder, entry), { recursive: true });
    }
  }
  rmSync(join(modules, 'onnxruntime-web/dist'), { recursive: true });
}

if (import.meta.main) pruneInference(process.argv[2]);
