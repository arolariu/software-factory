import { sha256Hex } from '../../core/security/digest.js';

export function tokens(text: string) {
  const words = text.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.flatMap(word => {
    const parts = word.split(/_+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u);
    return parts.length === 1 ? parts : [word, ...parts];
  }).map(word => word.toLowerCase()).filter(word => word.length > 0 && word.length <= 64 && word !== '_');
}

export function terms(text: string) {
  return [...new Set(tokens(text))].slice(0, 512);
}

export function evidenceIds(path: string, key: string, blob: string, start: number, end: number) {
  const sourceId = sha256Hex(JSON.stringify([path, key]));
  return { sourceId, id: sha256Hex(JSON.stringify([sourceId, blob, start, end])) };
}
