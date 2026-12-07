import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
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
const e2eTaskRoot = mkdtempSync(resolve(e2eTaskParent, 'run-'));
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

function remove_owned_profile() {
  if (existsSync(profile)) {
    rmSync(owned_profile(), { force: true, recursive: true });
  }
  if (existsSync(e2eTaskRoot)) rmdirSync(e2eTaskRoot);
}
const appEnvironment: Record<string, string> = {
  FACTORY_DESKTOP_SMOKE_DATA_DIR: resolve(profile, 'data'),
  FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS: '1',
  TEMP: resolve(profile, 'temp'),
  TMP: resolve(profile, 'temp'),
  TMPDIR: resolve(profile, 'temp'),
};
if (process.platform !== 'win32') {
  Object.assign(appEnvironment, {
    HOME: resolve(profile, 'home'),
    XDG_CACHE_HOME: resolve(profile, 'xdg', 'cache'),
    XDG_CONFIG_HOME: resolve(profile, 'xdg', 'config'),
    XDG_DATA_HOME: resolve(profile, 'xdg', 'data'),
    XDG_RUNTIME_DIR: resolve(profile, 'xdg', 'runtime'),
    XDG_STATE_HOME: resolve(profile, 'xdg', 'state'),
  });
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
    for (const directory of Object.values(appEnvironment)) {
      mkdirSync(directory, { recursive: true });
    }
    mkdirSync(resolve(profile, 'xdg', 'runtime'), {
      mode: 0o700,
      recursive: true,
    });
  },
  onComplete() {
    remove_owned_profile();
  },
};
