import { closeLocalModel, descriptor, openLocalModel } from './embeddings.js';
import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';
import { operations } from './operations.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { githubPublication, githubSource };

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
