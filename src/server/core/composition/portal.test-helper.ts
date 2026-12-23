import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import type { GitHubHostProfile } from '../../slices/identity/github-hosts.js';
import { createRegistry, openApplicationVault } from '../../slices/identity/module.js';
import { CREDENTIAL_VAULT_FILENAME, REPOSITORY_CURSORS_HMAC_DOMAIN } from './constants.js';
import { createConfiguredPortal } from './portal.js';

export interface IdentityFiles {
  readonly configFile: string;
  readonly keyFile: string;
}

/** Composes a portal with redirect sign-in for the GitHub Apps in `configFile`, which management mode does not offer. */
export function openIdentityPortal(db: SQLite.Database, dataDir: string, files: IdentityFiles, fetcher: typeof fetch) {
  const { publicOrigin, github } = JSON.parse(readFileSync(files.configFile, 'utf8')) as {
    publicOrigin: string; github: GitHubHostProfile[];
  };
  const key = readFileSync(files.keyFile);
  const cursorKey = createHmac('sha256', key).update(REPOSITORY_CURSORS_HMAC_DOMAIN).digest();
  const vault = openApplicationVault(db, join(dataDir, CREDENTIAL_VAULT_FILENAME), key);
  return createConfiguredPortal(db, { origin: publicOrigin, registry: createRegistry(github) }, vault, cursorKey, fetcher);
}
