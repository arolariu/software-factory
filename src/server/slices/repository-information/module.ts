import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';
import { operations } from './operations.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { githubPublication, githubSource };

export function createRepositoryInformationModule(deps: InformationDeps) {
  return operations(deps, informationStore(deps.db));
}
