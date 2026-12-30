import type { InformationStatusDto } from './schemas.js';

export const maxSourceBytes = 524_288;
export const maxLanguageBytes = 64 * 1024 ** 2;
export const maxPackStorageBytes = 1024 ** 3 + maxLanguageBytes;

type Limit = NonNullable<InformationStatusDto['limit']>;
export class IndexLimit extends Error {
  readonly limit: Limit;
  constructor(limit: Limit) {
    super('LIMIT_EXCEEDED');
    this.limit = limit;
  }
}

export function bound(resource: Limit['resource'], unit: Limit['unit'], actual: number, maximum: number) {
  if (actual > maximum) throw new IndexLimit({ resource, unit, actual, maximum });
}

// Git object ID of the frozen v1 schema.json. This only selects a read budget;
// admission still requires the exact schema, validated records and a locally trusted head.
const legacySchemaBlob = '167fa7610e7bdbb88be52500a10a52f73253912c';

export function checkInformationSizes(entries: readonly { path: string; size: number; blob: string }[]) {
  const paths = new Set<string>();
  let total = 0, shards = 0, shardBytes = 0, legacy = false;
  for (const { path, size, blob } of entries) {
    if (paths.has(path) || !/^(?:manifest|schema|records\/\d{4})\.json$/u.test(path)) throw new Error('FOREIGN_BRANCH');
    paths.add(path);
    bound('Index shard', 'bytes', size, 4 * 1024 ** 2);
    total += size;
    if (path === 'schema.json') legacy = blob === legacySchemaBlob;
    if (path.startsWith('records/')) {
      shards++;
      shardBytes += size;
    }
  }
  bound('Index shards', 'items', shards, 4096);
  if (legacy) bound('Index', 'bytes', shardBytes, 64 * 1024 ** 2);
  bound('Index', 'bytes', total, (legacy ? 66 : 64) * 1024 ** 2);
}
