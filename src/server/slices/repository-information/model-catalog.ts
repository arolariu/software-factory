import { hash } from 'node:crypto';
import { runtime } from './native-runtime.js';
import type { EmbeddingRecipe } from './types.js';

export const tokenizerVersion = '0.2.0';
export const processing = Object.freeze({ tokenizer: tokenizerVersion, onnx: runtime, batch: 16, maxTokens: 512,
  intraOpNumThreads: 2, interOpNumThreads: 1, normalization: 'l2', passagePrefix: '' } as const);
const apache = { bytes: 11358, sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30' };
const mit = { bytes: 1062, sha256: 'f87bf79dbeaee9d114a85516816c606f3647729c67563c523209156ec1c31eab' };
const bekkoTokenizer = {
  'tokenizer_config.json': { bytes: 46634, sha256: '2ee40d1066ac855e1ea38ac422dbe1f3ddf84c9d415e79272adce569668f3de4' },
  'special_tokens_map.json': { bytes: 1051, sha256: '6e3204c5a4004719c185007a745d1940471a6fb02521cfa0a00306dbb6bc5903' },
  'tokenizer.json': { bytes: 34363442, sha256: '8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392' },
};

// License texts are release notices, not files offered by the upstream snapshots.
function recipe(id: string, label: string, copyright: string, recipe: {
  model: string; revision: string; license: 'apache-2.0' | 'mit'; graph: string; pooling: 'cls' | 'mean';
  hidden: number; dimensions: number; queryPrefix: string; pad: number; files: Record<string, typeof apache>;
}): EmbeddingRecipe {
  const { model, revision, graph, hidden, dimensions, pooling, pad, queryPrefix } = recipe;
  const { batch, maxTokens, passagePrefix, normalization } = processing;
  const { 'LICENSE.txt': notice, ...remote } = recipe.files;
  const files = Object.entries(remote).map(([name, pin]) => Object.freeze({
    kind: 'model' as const, name, source: model, revision, license: recipe.license === 'mit' ? 'MIT' : 'Apache-2.0',
    url: `https://huggingface.co/${model}/resolve/${revision}/${name}`, ...pin,
  }));
  const descriptor = Object.freeze({
    modelId: model, modelRevision: revision, tokenizerVersion: `tokenizers@${tokenizerVersion}`, dimensions,
    inputRecipe: hash('sha256', JSON.stringify({ runtime: processing, recipe })), pooling, normalization,
    quantization: `${graph}:onnxruntime-node@${runtime}:cpu`, assetDigest: hash('sha256', JSON.stringify(recipe.files)),
  });
  return Object.freeze({ id, label, version: 1, descriptor, graph, hidden, pooling, pad, queryPrefix,
    passagePrefix, maxTokens, batch, files: Object.freeze(files), notice: Object.freeze({ ...notice!, copyright }) });
}

export const defaultRecipe = recipe('granite', 'Granite 97M Multilingual R2', 'IBM', {
  model: 'ibm-granite/granite-embedding-97m-multilingual-r2', revision: 'd0638e6c9b1f30388df3fd3187951b547c422883',
  license: 'apache-2.0', graph: 'onnx/model_quint8_avx2.onnx', pooling: 'cls', hidden: 384, dimensions: 384,
  queryPrefix: '', pad: 179935,
  files: {
    'LICENSE.txt': apache,
    'config.json': { bytes: 1216, sha256: 'de948b0bdc6f356afad7a84b276d8dd7e7fe10fb9add1bb5e610621c28e41ebc' },
    'tokenizer_config.json': { bytes: 12860, sha256: '6ed69389e30a8ecabfce2f9ebcdf0c908b34056f24d994340f2f216521c057d5' },
    'special_tokens_map.json': { bytes: 871, sha256: '013787ee251ff611722479197c00853b62113ad303cb0a36524231783c676c69' },
    'tokenizer.json': { bytes: 25301672, sha256: '4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f' },
    'onnx/model_quint8_avx2.onnx': { bytes: 98247878, sha256: 'a6022dd8220ea6f6595562a1328ee216f4a94faa55362f2f4747c80f1e78772e' },
  },
});

export const recipes = Object.freeze([
  defaultRecipe,
  recipe('granite311', 'Granite 311M Multilingual R2', 'IBM', {
    model: 'ibm-granite/granite-embedding-311m-multilingual-r2', revision: '44399559930365213510b1ee2eb15ded83374f0e',
    license: 'apache-2.0', graph: 'onnx/model_quint8_avx2.onnx', pooling: 'cls', hidden: 768, dimensions: 384,
    queryPrefix: '', pad: 0,
    files: {
      'LICENSE.txt': apache,
      'config.json': { bytes: 1191, sha256: 'e1e3fc842a8e0537e25d6e4c93879698b92ae96722e8c162bef334b57978a3b0' },
      'tokenizer_config.json': { bytes: 1155500, sha256: '7947bdf0378520e69ca412b8c4dacd1cffa8aef099f851fdd5c65aa27c6b36a0' },
      'special_tokens_map.json': { bytes: 694, sha256: 'cb9e60dcf4d8d314315cb3e761fe4c2e664fda8dbf66d7815372b2639e381182' },
      'tokenizer.json': { bytes: 33384821, sha256: '0087c868b33bad550a78a08d19798cfd7f713cde4f020803b8f51f405503e15f' },
      'onnx/model_quint8_avx2.onnx': { bytes: 313421909, sha256: 'f1fdd44e7e1ac51f12ab7957c7bd092e064d596c288513bf9d326842f669edee' },
    },
  }),
  recipe('bekko8', 'Bekko A8M', 'hotchpotch', {
    model: 'hotchpotch/bekko-embedding-v1-a8m', revision: 'c721113d59a1d91b447450324f51c4b3332c924a',
    license: 'mit', graph: 'onnx/model.onnx', pooling: 'mean', hidden: 384, dimensions: 384,
    queryPrefix: '', pad: 0,
    files: {
      'LICENSE.txt': mit,
      'config.json': { bytes: 1207, sha256: '950f344b034bb96a6ac3da045b1cd5ba037c08d8e4978471d407324622f8878e' },
      ...bekkoTokenizer,
      'onnx/model.onnx': { bytes: 130099079, sha256: '96d8cc6199e96357b21b2fb12f6d7ffd2d4abc7b182fe94b5468fbd6dc819af7' },
    },
  }),
  recipe('bekko25', 'Bekko A25M', 'hotchpotch', {
    model: 'hotchpotch/bekko-embedding-v1-a25m', revision: '44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c',
    license: 'mit', graph: 'onnx/model.onnx', pooling: 'mean', hidden: 384, dimensions: 384,
    queryPrefix: '', pad: 0,
    files: {
      'LICENSE.txt': mit,
      'config.json': { bytes: 1749, sha256: '1719a7afae7032fd3b1320af2673740a17ac5fa7e6a12bb5b09e2611bfe8305a' },
      ...bekkoTokenizer,
      'onnx/model.onnx': { bytes: 199300251, sha256: 'd676a3d4f769e63de4bf6778068761eced1721f29b1b6909e94b3f9544e2edd3' },
    },
  }),
]);

export function selectedRecipe(id: string) {
  const selected = recipes.find(recipe => recipe.id === id);
  if (!selected) throw new Error('MODEL_UNAVAILABLE');
  return selected;
}

// Owner qualification is release metadata, separate from benchmark availability and recipe identity.
const qualified = new Set([defaultRecipe]);

export function ownerReady(recipe: EmbeddingRecipe) {
  return qualified.has(recipe);
}
