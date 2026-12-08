import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TauriCapabilities, TauriServiceOptions } from '@wdio/tauri-service';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const configuredApp = process.env['FACTORY_DESKTOP_APP'];
if (!configuredApp) {
  throw new Error('FACTORY_DESKTOP_APP must name an installed desktop executable');
}
const app = isAbsolute(configuredApp)
  ? configuredApp
  : resolve(repo, configuredApp);
if (!existsSync(app) || !statSync(app).isFile()) {
  throw new Error('FACTORY_DESKTOP_APP must name an installed desktop executable');
}

function validate_e2e_profile(value: string): string {
  if (
    value === '.'
    || value === '..'
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
  ) {
    throw new Error(
      'FACTORY_DESKTOP_E2E_PROFILE must be a profile name, not a path',
    );
  }
  return value;
}

const e2eTaskParent = resolve(repo, '.desktop-e2e-tasks');
mkdirSync(e2eTaskParent, { recursive: true, mode: 0o700 });
const configuredTaskRoot = process.env['FACTORY_DESKTOP_E2E_TASK_ROOT'];
const e2eTaskRoot = configuredTaskRoot
  ? realpathSync(configuredTaskRoot)
  : mkdtempSync(resolve(e2eTaskParent, 'run-'));
const taskRootFromParent = relative(
  realpathSync(e2eTaskParent),
  e2eTaskRoot,
);
if (
  !taskRootFromParent
  || taskRootFromParent === '..'
  || taskRootFromParent.startsWith(`..${sep}`)
  || isAbsolute(taskRootFromParent)
) {
  throw new Error('E2E task root escaped its owned parent directory');
}
const profile = resolve(
  e2eTaskRoot,
  validate_e2e_profile(process.env['FACTORY_DESKTOP_E2E_PROFILE'] ?? 'profile'),
);
const profileOwnerMarker = resolve(profile, '.factory-desktop-e2e-owner');
const profileOwner = randomUUID();

function owned_profile(): string {
  const metadata = lstatSync(profile);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error('E2E profile is not an owned directory');
  }
  const root = realpathSync(e2eTaskRoot);
  const owned = realpathSync(profile);
  const child = relative(root, owned);
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error('E2E profile escaped its temporary task root');
  }
  if (readFileSync(profileOwnerMarker, 'utf8') !== profileOwner) {
    throw new Error('E2E profile ownership marker does not match');
  }
  return owned;
}

const appEnvironment: Record<string, string> = {
  FACTORY_DESKTOP_SMOKE_DATA_DIR: resolve(profile, 'data'),
  FACTORY_DESKTOP_SMOKE_READY_FILE: resolve(profile, 'ready'),
  FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS: '1',
  TEMP: resolve(profile, 'temp'),
  TMP: resolve(profile, 'temp'),
  TMPDIR: resolve(profile, 'temp'),
};
if (process.platform === 'linux') {
  Object.assign(appEnvironment, {
    HOME: resolve(profile, 'home'),
    XDG_CACHE_HOME: resolve(profile, 'xdg', 'cache'),
    XDG_CONFIG_HOME: resolve(profile, 'xdg', 'config'),
    XDG_DATA_HOME: resolve(profile, 'xdg', 'data'),
    XDG_RUNTIME_DIR: resolve(profile, 'xdg', 'runtime'),
    XDG_STATE_HOME: resolve(profile, 'xdg', 'state'),
  });
}
let macosKeychain: string | undefined;
let macosKeychainAccount: string | undefined;

function configure_macos_key_store(): void {
  if (process.platform !== 'darwin') return;
  macosKeychain = process.env['FACTORY_DESKTOP_E2E_KEYCHAIN'];
  if (!macosKeychain) {
    throw new Error(
      'FACTORY_DESKTOP_E2E_KEYCHAIN must name the prepared macOS test Keychain',
    );
  }
  const configuredDataDirectory =
    appEnvironment['FACTORY_DESKTOP_SMOKE_DATA_DIR'];
  if (!configuredDataDirectory) {
    throw new Error('The macOS E2E data directory is not configured');
  }
  const dataDirectory = realpathSync(configuredDataDirectory);
  macosKeychainAccount = createHash('sha256')
    .update(dataDirectory)
    .digest('hex');
  const secret = randomBytes(16).toString('hex');
  const result = spawnSync(
    'security',
    [
      'add-generic-password',
      '-A',
      '-a',
      macosKeychainAccount,
      '-s',
      'dev.arolariu.softwarefactory.desktop-vault',
      '-w',
      secret,
      '-k',
      macosKeychain,
      '-U',
    ],
    { stdio: 'ignore' },
  );
  if (result.error || result.status !== 0) {
    throw new Error('Could not preseed the macOS E2E Keychain');
  }
}

function clear_macos_key_store(): void {
  if (
    process.platform !== 'darwin'
    || !macosKeychain
    || !macosKeychainAccount
  ) {
    return;
  }
  const result = spawnSync(
    'security',
    [
      'delete-generic-password',
      '-a',
      macosKeychainAccount,
      '-s',
      'dev.arolariu.softwarefactory.desktop-vault',
      '-k',
      macosKeychain,
    ],
    { stdio: 'ignore' },
  );
  if (result.error || result.status !== 0) {
    throw new Error('Could not remove the macOS E2E Keychain entry');
  }
}

const serviceOptions: TauriServiceOptions = {
  appBinaryPath: app,
  driverProvider: 'embedded',
  embeddedPort: 4445,
  startTimeout: 90_000,
  commandTimeout: 30_000,
  statusPollTimeout: 5_000,
  autoDownloadEdgeDriver: false,
  autoInstallTauriDriver: false,
  captureBackendLogs: true,
  captureFrontendLogs: false,
  env: appEnvironment,
};
const capability: TauriCapabilities = {
  browserName: 'tauri',
  'tauri:options': { application: app },
};

export const config: WebdriverIO.Config = {
  runner: 'local',
  specs: [resolve(repo, 'tests/desktop/specs/installed-app.e2e.ts')],
  maxInstances: 1,
  maxInstancesPerCapability: 1,
  logLevel: 'warn',
  bail: 0,
  waitforTimeout: 20_000,
  connectionRetryTimeout: 120_000,
  connectionRetryCount: 1,
  services: [['@wdio/tauri-service', serviceOptions]],
  capabilities: [capability],
  framework: 'mocha',
  reporters: ['spec'],
  mochaOpts: {
    ui: 'bdd',
    timeout: 90_000,
  },
  onPrepare() {
    mkdirSync(profile, { mode: 0o700 });
    writeFileSync(profileOwnerMarker, profileOwner, {
      flag: 'wx',
      mode: 0o600,
    });
    for (const directoryKey of [
      'FACTORY_DESKTOP_SMOKE_DATA_DIR',
      'TEMP',
      'TMP',
      'TMPDIR',
      'HOME',
      'XDG_CACHE_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_RUNTIME_DIR',
      'XDG_STATE_HOME',
    ]) {
      const directory = appEnvironment[directoryKey];
      if (directory) mkdirSync(directory, { recursive: true });
    }
    mkdirSync(resolve(profile, 'xdg', 'runtime'), {
      mode: 0o700,
      recursive: true,
    });
    owned_profile();
    configure_macos_key_store();
  },
  onComplete() {
    clear_macos_key_store();
  },
};
