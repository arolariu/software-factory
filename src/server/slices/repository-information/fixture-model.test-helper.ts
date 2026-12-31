import { hash } from 'node:crypto';
import type { EmbeddingRecipe } from './types.js';

// ONNX opset 11, no weights: Cast to float, Unsqueeze axis 2 and Concat [token ID, mask].
const graph = Buffer.from(
  'CAc6owMKKAoJaW5wdXRfaWRzEgppbnB1dF9pZHNGIgRDYXN0KgkKAnRvGAGgAQIKMQoKaW5wdXRfaWRzRhIKaW5wdXRfaWRzVSIJ' +
  'VW5zcXVlZXplKgwKBGF4ZXNCAQKgAQcKMgoOYXR0ZW50aW9uX21hc2sSD2F0dGVudGlvbl9tYXNrRiIEQ2FzdCoJCgJ0bxgBoAEC' +
  'CjsKD2F0dGVudGlvbl9tYXNrRhIPYXR0ZW50aW9uX21hc2tVIglVbnNxdWVlemUqDAoEYXhlc0IBAqABBwpFCgppbnB1dF9pZHNV' +
  'Cg9hdHRlbnRpb25fbWFza1USEWxhc3RfaGlkZGVuX3N0YXRlIgZDb25jYXQqCwoEYXhpcxgCoAECEgZ0b2tlbnNaJQoJaW5wdXRf' +
  'aWRzEhgKFggHEhIKBhIEcm93cwoIEgZ0b2tlbnNaKgoOYXR0ZW50aW9uX21hc2sSGAoWCAcSEgoGEgRyb3dzCggSBnRva2Vuc2Ix' +
  'ChFsYXN0X2hpZGRlbl9zdGF0ZRIcChoIARIWCgYSBHJvd3MKCBIGdG9rZW5zCgIIAkICEAs=', 'base64');
const tokenizer = {
  model: { type: 'WordLevel', vocab: { a: 3, b: 4, '[UNK]': 1, '[SEP]': 2, '[CLS]': 5 }, unk_token: '[UNK]' },
  normalizer: null, pre_tokenizer: { type: 'WhitespaceSplit' }, decoder: null, added_tokens: [],
  post_processor: { type: 'BertProcessing', sep: ['[SEP]', 2], cls: ['[CLS]', 5] },
};

export const fixtureBytes = new Map([
  ['tokenizer_config.json', Buffer.from('{}')],
  ['tokenizer.json', Buffer.from(JSON.stringify(tokenizer))],
  ['onnx/model.onnx', graph],
]);

export function fixtureModel(pooling: 'cls' | 'mean'): EmbeddingRecipe {
  const source = 'fixture/test', revision = 'a'.repeat(40);
  const files = [...fixtureBytes].map(([name, bytes]) => ({
    kind: 'model' as const, name, license: 'MIT', source, revision, bytes: bytes.length, sha256: hash('sha256', bytes),
    url: `https://huggingface.co/${source}/resolve/${revision}/${name}`,
  }));
  return {
    id: pooling, label: 'Tokens', version: 1, graph: 'onnx/model.onnx', files, pad: 100, hidden: 2,
    notice: { bytes: 1, sha256: 'b'.repeat(64), copyright: 'Fixture' },
    pooling, maxTokens: 512, batch: 16, queryPrefix: 'b ', passagePrefix: 'a ',
    descriptor: { modelId: source, modelRevision: revision, tokenizerVersion: 'fixture', dimensions: 2,
      inputRecipe: `tokens:${pooling}`, pooling, normalization: 'l2', quantization: 'none', assetDigest: 'c'.repeat(64) },
  };
}
