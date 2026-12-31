import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import './ts-loader.mjs';

const { lockDataDirectory, InstanceLockError } = await import('../src/server/core/persistence/instance-lock.ts');
const { languagePacks } = await import('../src/server/slices/repository-information/catalog.ts');
const { recipes } = await import('../src/server/slices/repository-information/model-catalog.ts');
const { packStore } = await import('../src/server/slices/repository-information/packs.ts');

const [data, source, ...ids] = process.argv.slice(2);
const catalog = ids.length === 1 ? [...languagePacks, ...recipes] : languagePacks;
const packs = catalog.filter(pack => pack.files.length && ids.includes(pack.id));
if (!data || !source || !isAbsolute(data) || !isAbsolute(source) || !ids.length || packs.length !== ids.length) {
  console.error('Usage: node scripts/seed-language-packs.mjs <absolute-data-dir> <absolute-source-dir> <catalog-id> [...]');
  process.exitCode = 1;
} else {
  let release;
  try {
    if (!(await lstat(data)).isDirectory()) throw new Error('Invalid data directory');
    release = lockDataDirectory(data);
    const store = packStore(join(data, 'packs'), () => { throw new Error('Offline'); });
    await store.seed(packs, source, AbortSignal.timeout(120_000));
    console.log(`Verified ${packs.length} ${packs[0].graph ? 'model' : 'language'} pack(s).`);
  } catch (error) {
    console.error(error instanceof InstanceLockError ? 'Stop the factory before provisioning index packs.' :
      'Check the selected catalog files, factory directory permissions and free space.');
    process.exitCode = 1;
  } finally {
    release?.();
  }
}
