import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { qualification } from '../datasets/embedding-v1.js';

export const dataset = '7dc8ddf3c972f5d41fe8f15a6be0a5e435f1b82ce655a0e5acc373037f5301f3';
const limitsSha256 = 'c4bffbf4d67827ffd496b432574519da27a22c9474bf5c45ea5f6b827e16cc79';
export const fingerprint = (value: unknown) => hash('sha256', JSON.stringify(value));

export function verify(data: ReturnType<typeof qualification>, limits: string) {
  if (fingerprint(data) !== dataset) throw new Error('Changed dataset fingerprint');
  if (hash('sha256', limits) !== limitsSha256) throw new Error('Changed limits.md resource fixture');
  return { ...data, limits };
}

export function freeze() {
  const limits = ' a'.repeat(520) + '\n' + Array.from({ length: 17 }, (_, i) => `# Span ${i}\n`).join('');
  return verify(qualification(), limits);
}

export const runtime = { tokenizer: '0.2.0', onnx: '1.30.0', batch: 16, maxTokens: 512,
  intraOpNumThreads: 2, interOpNumThreads: 1, normalization: 'l2', passagePrefix: '' } as const;

type Pin = { bytes: number; sha256: string };
export interface Recipe {
  model: string;
  revision: string;
  license: 'apache-2.0' | 'mit';
  graph: string;
  pooling: 'mean' | 'cls';
  hidden: number;
  dimensions: number;
  queryPrefix: string;
  pad: number;
  files: Record<string, Pin>;
}

const apache = { bytes: 11358, sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30' };
const mit = { bytes: 1062, sha256: 'f87bf79dbeaee9d114a85516816c606f3647729c67563c523209156ec1c31eab' };

// Historical control at 3350e47ed; the instruction belongs only on BGE queries.
export const recipes: Record<string, Recipe> = {
  bge: {
    model: 'Xenova/bge-small-en-v1.5', revision: 'ea104dacec62c0de699686887e3f920caeb4f3e3',
    license: 'mit', graph: 'onnx/model_int8.onnx', pooling: 'cls', hidden: 384, dimensions: 384, pad: 0,
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    files: {
      'LICENSE.txt': { bytes: 2366, sha256: '49ce0cbe23b3f0fd5971562aa520ef597a1344e7efb9528b026b295fc7f13dc2' },
      'config.json': { bytes: 683, sha256: 'fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350' },
      'tokenizer_config.json': { bytes: 366, sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3' },
      'special_tokens_map.json': { bytes: 125, sha256: 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3' },
      'tokenizer.json': { bytes: 711396, sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66' },
      'vocab.txt': { bytes: 231508, sha256: '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3' },
      'onnx/model_int8.onnx': { bytes: 33760831, sha256: 'bf64d05457cb391fa88d045faf5927a15ea36d96228ddf23ea970087afdc1197' },
    },
  },
  granite: {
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
  },
  granite311: {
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
  },
  arctic: {
    model: 'Snowflake/snowflake-arctic-embed-m-v2.0', revision: '95c2741480856aa9666782eb4afe11959938017f',
    license: 'apache-2.0', graph: 'onnx/model_int8.onnx', pooling: 'cls', hidden: 768, dimensions: 256,
    queryPrefix: 'query: ', pad: 1,
    files: {
      'LICENSE.txt': apache,
      'config.json': { bytes: 971, sha256: '2e0b386e7a826903b06c301f8d4dde2ac6279f7ccd3ea11f3911019a1ee0bc05' },
      'tokenizer_config.json': { bytes: 1340, sha256: '6f00514620aff01ba8b7291b2394e98daca5be264cb743805232d9ae27494b2a' },
      'special_tokens_map.json': { bytes: 964, sha256: '8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835' },
      'tokenizer.json': { bytes: 17083009, sha256: 'f1cc44ad7faaeec47241864835473fd5403f2da94673f3f764a77ebcb0a803ec' },
      'onnx/model_int8.onnx': { bytes: 310916060, sha256: '03d923bb1850ebdccb068e2f3abd8aa43fe81c50d07d037ef103fe3d0fb78e3b' },
    },
  },
  bekko8: {
    model: 'hotchpotch/bekko-embedding-v1-a8m', revision: 'c721113d59a1d91b447450324f51c4b3332c924a',
    license: 'mit', graph: 'onnx/model.onnx', pooling: 'mean', hidden: 384, dimensions: 384,
    queryPrefix: '', pad: 0,
    files: {
      'LICENSE.txt': mit,
      'config.json': { bytes: 1207, sha256: '950f344b034bb96a6ac3da045b1cd5ba037c08d8e4978471d407324622f8878e' },
      'tokenizer_config.json': { bytes: 46634, sha256: '2ee40d1066ac855e1ea38ac422dbe1f3ddf84c9d415e79272adce569668f3de4' },
      'special_tokens_map.json': { bytes: 1051, sha256: '6e3204c5a4004719c185007a745d1940471a6fb02521cfa0a00306dbb6bc5903' },
      'tokenizer.json': { bytes: 34363442, sha256: '8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392' },
      'onnx/model.onnx': { bytes: 130099079, sha256: '96d8cc6199e96357b21b2fb12f6d7ffd2d4abc7b182fe94b5468fbd6dc819af7' },
    },
  },
  bekko25: {
    model: 'hotchpotch/bekko-embedding-v1-a25m', revision: '44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c',
    license: 'mit', graph: 'onnx/model.onnx', pooling: 'mean', hidden: 384, dimensions: 384,
    queryPrefix: '', pad: 0,
    files: {
      'LICENSE.txt': mit,
      'config.json': { bytes: 1749, sha256: '1719a7afae7032fd3b1320af2673740a17ac5fa7e6a12bb5b09e2611bfe8305a' },
      'tokenizer_config.json': { bytes: 46634, sha256: '2ee40d1066ac855e1ea38ac422dbe1f3ddf84c9d415e79272adce569668f3de4' },
      'special_tokens_map.json': { bytes: 1051, sha256: '6e3204c5a4004719c185007a745d1940471a6fb02521cfa0a00306dbb6bc5903' },
      'tokenizer.json': { bytes: 34363442, sha256: '8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392' },
      'onnx/model.onnx': { bytes: 199300251, sha256: 'd676a3d4f769e63de4bf6778068761eced1721f29b1b6909e94b3f9544e2edd3' },
    },
  },
};

export function recipeFor(id: string) {
  if (!Object.hasOwn(recipes, id)) throw new Error('Unknown recipe');
  const recipe = recipes[id]!;
  if (!/^[a-f0-9]{40}$/.test(recipe.revision) || !recipe.files[recipe.graph] || !recipe.files['LICENSE.txt'] ||
      !recipe.files['tokenizer.json'] || Object.values(recipe.files).some(({ bytes, sha256 }) =>
        !Number.isSafeInteger(bytes) || bytes < 1 || !/^[a-f0-9]{64}$/.test(sha256))) throw new Error('Invalid pins');
  return recipe;
}

export function frozenControl() {
  const control = JSON.parse(readFileSync(new URL('../results/bge.json', import.meta.url), 'utf8'));
  if (fingerprint(control) !== 'a753fcff86cc8b2e77b212525f9fa0f88f4f519b1be2bce935fe667538bae895' ||
      control.dataset !== dataset || control.recipe !== fingerprint({ runtime, recipe: recipeFor('bge') })) {
    throw new Error('Changed BGE control');
  }
  return control.metrics as { english: number; cross: number };
}
