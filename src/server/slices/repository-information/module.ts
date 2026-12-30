import { closeLocalModel, descriptor, openLocalModel } from './embeddings.js';
import { operations } from './operations.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { githubPublication } from './github-publication.js';
export { githubSource, githubSourceMetadata } from './github-source.js';
export { packStore } from './packs.js';

export const localEmbedding: InformationDeps['embedding'] = {
  descriptor,
  async open(signal) {
    const model = await openLocalModel(signal);
    return { descriptor: model.descriptor, encode: model.embed,
      budget: { maxTokens: model.maxPassageTokens, countTokens: model.countPassageTokens } };
  },
  close: closeLocalModel,
};

export function createRepositoryInformationModule(deps: InformationDeps) {
  return operations(deps, informationStore(deps.db));
}
