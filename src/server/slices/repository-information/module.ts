import { closeLocalModel, descriptor, openLocalModel } from './embeddings.js';
import { githubPublication } from './github-publication.js';
import { operations } from './operations.js';
import { evidenceReader } from './reader.js';
import { bulkCosine } from './retrieval.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { githubPublication };
export { githubSource, githubSourceMetadata } from './github-source.js';
export { EvidenceFailure } from './selection.js';
export type { EvidenceQuery, EvidenceResult, EvidenceSelection, ResolvedEvidence } from './types.js';

export const localEmbedding: InformationDeps['embedding'] = {
  descriptor,
  async open(signal) {
    const model = await openLocalModel(signal);
    return { descriptor: model.descriptor, encode: model.embed, query: model.query, similarity: bulkCosine(model.similarity),
      budget: { maxTokens: model.maxPassageTokens, countTokens: model.countPassageTokens } };
  },
  close: closeLocalModel,
};

export function createRepositoryInformationModule(deps: InformationDeps) {
  const store = informationStore(deps.db);
  const reader = evidenceReader(deps, store);
  return { ...operations(deps, store, reader), candidates: reader.candidates, search: reader.search, resolve: reader.resolve };
}
