import { createHash } from 'node:crypto';
import { SHA256_ALGORITHM } from './constants.js';

/** Computes the lowercase hexadecimal SHA-256 digest of a UTF-8 string `value`. */
export const sha256Hex = (value: string): string =>
  createHash(SHA256_ALGORITHM).update(value).digest('hex');

export function nestedDeeperThan(value: unknown, levels: number): boolean {
  const pending: [unknown, number][] = [[value, 1]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [item, depth] = next;
    if (typeof item !== 'object' || item === null) continue;
    if (depth > levels) return true;
    for (const child of Object.values(item)) pending.push([child, depth + 1]);
  }
  return false;
}

/** Canonical JSON for structural digests: UTF-16 object key order, original array order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => Number(a > b) - Number(a < b));
    return `{${members.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
