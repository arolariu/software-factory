import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';
import { operations } from './operations.js';
import { evidenceReader } from './reader.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { githubPublication, githubSource };

export function createRepositoryInformationModule(deps: InformationDeps) {
  const store = informationStore(deps.db);
  const jobs = operations(deps, store);
  const reader = evidenceReader(deps, store);
  return {
    ...jobs, search: reader.search, resolve: reader.resolve,
    stop() { jobs.stop(); reader.stop(); },
    clearRetry() { jobs.clearRetry(); reader.clear(); },
  };
}
