import type { InformationConfigurationDto, InformationDefaultsDto } from '../../../shared/slices/repository-information/configuration.js';
import type { InformationDiscoveryDto, InformationStatusDto, PackPlanDto, PackStorageDto } from '../../../shared/slices/repository-information/schemas.js';

export const repositories = [
  { id: 'one', repoId: 'work', generation: 1, name: 'Navigator', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/atlas/navigator', accountLabel: 'Team', state: 'connected', access: 'checked', artifactBranch: null },
  { id: 'two', repoId: 'other', generation: 1, name: 'Maps', provider: 'local_git', host: 'local', targetBranch: 'stable',
    repositoryUrl: '/issues?repo=other', accountLabel: 'Classic Git', state: 'connected', access: 'checked', artifactBranch: null },
];
const settings = { formats: null, model: 'granite',
  retrieval: { exact: true, lexical: true, semantic: true, graph: true, perChannel: 64, graphSeeds: 8, graphFanOut: 8 },
  ranking: { weights: { exact: 1, lexical: 1, semantic: 1 }, constant: 60, limit: 8,
    threshold: 0.79, corroboration: 0.74, corroborationRank: 2 } };
const range = (maximum: number, minimum = 1) => ({ minimum, maximum });
const formats = [
  { id: 'markdown', label: 'Markdown', version: 4, suffixes: ['.md'], bytes: 0 },
  { id: 'typescript', label: 'TypeScript', version: 1, suffixes: ['.ts'], bytes: 1_415_624 },
  { id: 'csharp', label: 'C#', version: 1, suffixes: ['.cs'], bytes: 5_104_798 },
];
const models = [
  { id: 'granite', label: 'Granite 97M Multilingual R2', version: 1, bytes: 123_564_497, ready: true,
    maxTokens: 512, dimensions: 384, minimumThreshold: 0.79, minimumCorroboration: 0.74 },
  { id: 'bekko8', label: 'Bekko A8M', version: 1, bytes: 164_511_413, ready: false,
    maxTokens: 512, dimensions: 384, minimumThreshold: 0.38, minimumCorroboration: 0.25 },
];
const limits = { perChannel: range(64), graphSeeds: range(8), graphFanOut: range(8), weight: range(100, 0.01),
  constant: range(1000), limit: range(20), corroborationRank: range(8), scoreMaximum: 1, observations: 256,
  graphHops: 1, passageBytes: 4096, maxSourceBytes: 524288, maxPackStorageBytes: 1140850688, maxLanguageBytes: 67108864 };
export const defaults: InformationDefaultsDto = { version: 1, revision: 8, settings, catalog: { release: settings, formats, models, limits } };
export const fullCatalog: InformationDefaultsDto['catalog'] = {
  ...defaults.catalog,
  formats: [formats[0]!, formats[1]!,
    { id: 'tsx', label: 'TSX', suffixes: ['.tsx'], version: 1, bytes: 1_447_413 },
    { id: 'javascript', label: 'JavaScript', suffixes: ['.js', '.jsx', '.mjs', '.cjs'], version: 1, bytes: 412_692 },
    formats[2]!,
    { id: 'python', label: 'Python', suffixes: ['.py'], version: 1, bytes: 458_497 },
    { id: 'go', label: 'Go', suffixes: ['.go'], version: 1, bytes: 217_894 },
    { id: 'rust', label: 'Rust', suffixes: ['.rs'], version: 1, bytes: 1_114_643 },
    { id: 'java', label: 'Java', suffixes: ['.java'], version: 1, bytes: 415_803 },
  ],
  models: [...models,
    { ...models[1]!, id: 'granite311', label: 'Granite 311M Multilingual R2',
      bytes: 347_964_115, minimumThreshold: 0.84, minimumCorroboration: 0.79 },
    { ...models[1]!, id: 'bekko25', label: 'Bekko A25M', bytes: 233_713_127,
      minimumThreshold: 0.39, minimumCorroboration: 0.27 },
  ],
};
export const configuration: InformationConfigurationDto = {
  version: 1, connectionId: 'one', generation: 1, binding: 'c'.repeat(64), revision: 2, defaultsRevision: defaults.revision,
  defaults: settings, effective: settings, override: {}, catalog: defaults.catalog,
};
export const storage: PackStorageDto = {
  version: 1, storageBytes: 1_415_624, languageBytes: 1_415_624, maxStorageBytes: limits.maxPackStorageBytes,
  maxLanguageBytes: limits.maxLanguageBytes, packs: [
    { id: 'typescript', state: 'installed', installedBytes: 1_415_624, busy: false, affected: ['one', 'two'] },
    { id: 'csharp', state: 'missing', installedBytes: 0, busy: false, affected: ['one'] },
    { id: 'granite', state: 'missing', installedBytes: 0, busy: false, affected: ['one', 'two'] },
    { id: 'bekko8', state: 'missing', installedBytes: 0, busy: false, affected: [] },
  ],
};
const source = { ref: 'refs/heads/stable', commit: 'a'.repeat(40) };
export const indexStatus: InformationStatusDto = { generation: 1, source, head: null, state: 'not_indexed',
  reason: null, operationId: null, phase: 'idle', done: 0, total: 0, audit: null, counts: null };
export const discovery: InformationDiscoveryDto = {
  generation: 1, source, head: null, fingerprint: 'd'.repeat(64), skipped: 2, nextOffset: null,
  detected: [{ format: 'typescript', files: 17 }, { format: 'csharp', files: 2 }],
  groups: [{ position: 0, directory: 'lib', format: 'typescript', label: 'TypeScript',
    requiresPack: true, files: 17, bytes: 4096, approved: false }],
};
export const plan: PackPlanDto = {
  digest: 'e'.repeat(64), packs: [{ id: 'granite', label: 'Granite 97M Multilingual R2', version: 1 }],
  files: [
    { packIds: ['granite'], name: 'model.onnx', source: 'IBM', host: 'huggingface.co',
      revision: 'a'.repeat(40), bytes: 98_247_878, installed: false, license: 'Apache-2.0' },
    { packIds: ['granite'], name: 'tokenizer.json', source: 'IBM', host: 'huggingface.co',
      revision: 'a'.repeat(40), bytes: 25_301_672, installed: true, license: 'Apache-2.0' },
  ], missingBytes: 98_247_878, storageBytes: 98_247_878, redirectHosts: ['cdn-lfs.hf.co'],
};
