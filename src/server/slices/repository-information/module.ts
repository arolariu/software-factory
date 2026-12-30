import { operations } from './operations.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { githubPublication } from './github-publication.js';
export { githubSource, githubSourceMetadata } from './github-source.js';
export { packStore } from './packs.js';

export function createRepositoryInformationModule(deps: InformationDeps) {
  return operations(deps, informationStore(deps.db));
}
