import { createEmbeddingRuntime } from './embeddings.js';
import { defaultRecipe, selectedRecipe } from './model-catalog.js';
import { operations } from './operations.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

export { githubPublication } from './github-publication.js';
export { githubSource, githubSourceMetadata } from './github-source.js';
export { packStore } from './packs.js';

export function localEmbedding(packs: InformationDeps['packs'], select?: (id: string) => string): InformationDeps['embedding'] {
  const runtime = createEmbeddingRuntime(packs);
  function bind(pack: typeof defaultRecipe) {
    return { pack, descriptor: pack.descriptor, open: (signal: AbortSignal) => runtime.open(pack, signal) };
  }
  return { ...bind(defaultRecipe), close: runtime.close,
    forConnection: id => bind(select ? selectedRecipe(select(id)) : defaultRecipe) };
}

export function createRepositoryInformationModule(deps: InformationDeps) {
  return operations(deps, informationStore(deps.db));
}
