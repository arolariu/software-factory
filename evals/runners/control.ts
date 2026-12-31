import { rankingAdapter } from '../../src/server/slices/repository-information/ranking.js';
import { fingerprint, recipeFor } from '../experiments/embedding.js';

export const controlVersion = '4.3.2';
const recipe = recipeFor('bge');
const inputRecipe = fingerprint({ version: controlVersion, files: recipe.files, revision: recipe.revision });
if (inputRecipe !== '83564087a616c76904ea96a2123baf602d9892371bbe54b3204d1c62351e05fa') {
  throw new Error('Mismatched English control recipe');
}
const descriptor = Object.freeze({
  modelId: recipe.model, modelRevision: recipe.revision, dimensions: recipe.dimensions,
  tokenizerVersion: `transformers.js-${controlVersion}:int8:cls:normalized:batch16:query-v1`,
  pooling: recipe.pooling, normalization: 'l2', quantization: recipe.graph,
  inputRecipe, assetDigest: fingerprint(recipe.files),
});
export const control = Object.freeze({
  descriptor, ranking: rankingAdapter(descriptor, { model: 'bge', threshold: 0.65, corroboration: 0.55 }),
});
