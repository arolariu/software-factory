import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { UPDATE_MANIFEST_URL } from '../../../shared/slices/updates/constants.js';

const root = resolve(import.meta.dirname, '../../../..');

interface Config {
  plugins: { updater: { endpoints: string[]; pubkey: string; requireSignedVersion: boolean; windows: { installMode: string } } };
}

const config = JSON.parse(readFileSync(resolve(root, 'src-tauri/app/tauri.conf.json'), 'utf8')) as Config;

it('configures the updater as the server expects', () => {
  const { updater } = config.plugins;
  // The server reads this same file, so that the banner and the installer agree.
  expect(updater.endpoints).toEqual([UPDATE_MANIFEST_URL]);
  expect(updater.windows.installMode).toBe('passive');
  // The endpoint's answer isn't signed, so the signature has to say which version it is for.
  expect(updater.requireSignedVersion).toBe(true);
  expect(Buffer.from(updater.pubkey, 'base64').toString('utf8')).toMatch(/^untrusted comment: minisign public key/);
});
