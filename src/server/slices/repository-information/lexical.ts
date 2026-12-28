import { sha256Hex } from '../../core/security/digest.js';

export function terms(text: string) {
  const words = text.normalize('NFKC').replace(/([a-z])([A-Z])/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return [...new Set(words?.filter(word => word.length <= 64))].slice(0, 512);
}

export function evidenceIds(path: string, key: string, blob: string, start: number, end: number) {
  const sourceId = sha256Hex(JSON.stringify([path, key]));
  return { sourceId, id: evidenceId(sourceId, blob, start, end) };
}

export function evidenceId(sourceId: string, blob: string, start: number, end: number) {
  return sha256Hex(JSON.stringify([sourceId, blob, start, end]));
}
