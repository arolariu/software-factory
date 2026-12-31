import { createEmbeddingRuntime } from './embeddings.js';
import { defaultRecipe, selectedRecipe } from './model-catalog.js';
import { operations } from './operations.js';
import { evidenceReader } from './reader.js';
import { bulkCosine } from './retrieval.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { checkedRetrievalPolicy, defaultRetrievalPolicy } from './retrieval.js';
export { checkedRankingPolicy, defaultRankingPolicy, queryPolicyVersion } from './ranking.js';
export { EvidenceFailure } from './selection.js';
export type { EvidenceQuery, EvidenceResult, EvidenceSelection, RankingPolicy, ResolvedEvidence, RetrievalPolicy } from './types.js';
export { githubPublication } from './github-publication.js';
export { githubSource, githubSourceMetadata } from './github-source.js';
export { packStore } from './packs.js';

export function localEmbedding(packs: InformationDeps['packs'], select?: (id: string) => string): InformationDeps['embedding'] {
  const runtime = createEmbeddingRuntime(packs);
  function bind(pack: typeof defaultRecipe) {
    return { pack, descriptor: pack.descriptor, async open(signal: AbortSignal) {
      const lease = await runtime.open(pack, signal);
      return { ...lease, similarity: bulkCosine(lease.similarity) };
    } };
  }
  return { ...bind(defaultRecipe), close: runtime.close,
    forConnection: id => bind(select ? selectedRecipe(select(id)) : defaultRecipe) };
}

export function createRepositoryInformationModule(deps: InformationDeps) {
  const store = informationStore(deps.db);
  const reader = evidenceReader(deps, store);
  return { ...operations(deps, store, reader), candidates: reader.candidates, search: reader.search, resolve: reader.resolve };
}
