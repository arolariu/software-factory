import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  GROUP_OR_OTHER_PERMISSION_MASK,
  PRIVATE_KEY_FILE_MODE,
  VAULT_KEY_BYTE_LENGTH,
} from './constants.js';

/**
 * Loads an existing 32-byte owner-private master key at `path`, or atomically generates and links
 * a new key when `vaultExists` is `false`. Zeroes temporary key material before returning.
 */
export function loadOrInitializeVaultKey(path: string, vaultExists: boolean): Buffer {
  function read(): Buffer {
    const metadata = lstatSync(path);
    if (
      !metadata.isFile() ||
      (process.platform !== 'win32' && (metadata.mode & GROUP_OR_OTHER_PERMISSION_MASK) !== 0)
    ) {
      throw new Error('Credential encryption key is not a private file.');
    }
    const key = readFileSync(path);
    if (key.length !== VAULT_KEY_BYTE_LENGTH) {
      throw new Error('Credential encryption key must contain 32 bytes.');
    }
    return key;
  }
  if (existsSync(path)) return read();
  if (vaultExists) throw new Error('Credential encryption key is missing for the existing vault.');
  const secret = randomBytes(VAULT_KEY_BYTE_LENGTH);
  const temp = `${path}.${randomUUID()}`;
  writeFileSync(temp, secret, { mode: PRIVATE_KEY_FILE_MODE, flag: 'wx', flush: true });
  try {
    try {
      linkSync(temp, path);
    } catch (error) {
      if (!existsSync(path)) throw error;
    }
    return read();
  } finally {
    secret.fill(0);
    unlinkSync(temp);
  }
}
