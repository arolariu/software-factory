import { createHash } from 'node:crypto';
import { SHA256_ALGORITHM } from './constants.js';

/** Computes the lowercase hexadecimal SHA-256 digest of a UTF-8 string `value`. */
export const sha256Hex = (value: string): string =>
  createHash(SHA256_ALGORITHM).update(value).digest('hex');
