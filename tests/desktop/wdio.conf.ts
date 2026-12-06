import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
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

const profile = resolve(
  repo,
  process.env['FACTORY_DESKTOP_E2E_PROFILE'] ?? '.desktop-e2e-profile',
);
const appEnvironment: Record<string, string> = {
  APPDATA: resolve(profile, 'roaming'),
  FACTORY_DESKTOP_SMOKE_DATA_DIR: resolve(profile, 'data'),
  HOME: resolve(profile, 'home'),
  LOCALAPPDATA: resolve(profile, 'local'),
  TEMP: resolve(profile, 'temp'),
  TMP: resolve(profile, 'temp'),
  TMPDIR: resolve(profile, 'temp'),
  USERPROFILE: resolve(profile, 'home'),
  XDG_CACHE_HOME: resolve(profile, 'xdg', 'cache'),
  XDG_CONFIG_HOME: resolve(profile, 'xdg', 'config'),
  XDG_DATA_HOME: resolve(profile, 'xdg', 'data'),
  XDG_RUNTIME_DIR: resolve(profile, 'xdg', 'runtime'),
  XDG_STATE_HOME: resolve(profile, 'xdg', 'state'),
};
const serviceOptions: TauriServiceOptions = {
  appBinaryPath: app,
  driverProvider: 'embedded',
  embeddedPort: 4445,
  startTimeout: 90_000,
  commandTimeout: 30_000,
  statusPollTimeout: 5_000,
  autoDownloadEdgeDriver: false,
  autoInstallTauriDriver: false,
  captureBackendLogs: false,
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
    rmSync(profile, { force: true, recursive: true });
    for (const directory of Object.values(appEnvironment)) {
      mkdirSync(directory, { recursive: true });
    }
    mkdirSync(resolve(profile, 'xdg', 'runtime'), {
      mode: 0o700,
      recursive: true,
    });
  },
  onComplete() {
    rmSync(profile, { force: true, recursive: true });
  },
};
