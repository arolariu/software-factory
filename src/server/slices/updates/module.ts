import { RELEASE_URL_BASE, UPDATE_MANIFEST_URL, type UpdateKind } from '../../../shared/slices/updates/constants.js';
import type { UpdateDto } from '../../../shared/slices/updates/schemas.js';
import { logEvent } from '../../core/telemetry/logger.js';
import {
  CHECK_INTERVAL_MS,
  CHECK_TIMEOUT_MS,
  FIRST_CHECK_DELAY_MS,
  MAX_MANIFEST_BYTES,
  MIN_CHECK_GAP_MS,
  UPDATE_COMMAND_PREFIX,
} from './constants.js';
import { readManifest } from './manifest.js';
import { isNewer } from './version.js';

/** What the module needs from its host. */
export interface UpdatesDeps {
  /** How this installation is updated. */
  readonly kind: UpdateKind;
  /** The version this installation runs, `x.y.z`. */
  readonly version: string;
  /** Replaces the global `fetch` in tests. */
  readonly fetch?: typeof fetch;
  /** Replaces the clock in tests. */
  readonly now?: () => number;
}

/** Tells the owner whether a newer release exists. Nothing here ever throws or waits for GitHub at startup. */
export interface UpdatesPort {
  /** The last known answer. Never touches the network. */
  read(): UpdateDto;
  /** Asks GitHub unless it asked less than a minute ago, then answers like `read`. Never rejects. */
  checkNow(): Promise<UpdateDto>;
  /** The newer version, or null. This is what the desktop app may install. */
  offered(): string | null;
  /** Checks shortly after this call and then about every day. Calling it again does nothing. */
  start(): void;
  /** Cancels the schedule. */
  stop(): void;
}

type FailureCode = 'NETWORK' | 'STATUS' | 'INSECURE' | 'TOO_LARGE' | 'INVALID';
type Outcome = { readonly version: string } | { readonly code: FailureCode; readonly error?: unknown };

/** How this run of the server is updated: a desktop app by itself, a container by a new image, a checkout by a command. */
export function updateKind(runtime: { container?: boolean | undefined; desktop?: boolean | undefined }): UpdateKind {
  if (runtime.desktop) return 'desktop';
  return runtime.container ? 'container' : 'web';
}

/** The body as text, or null once it is over the limit. */
async function readBounded(response: Response): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_MANIFEST_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/** Creates the module that tells the owner about newer releases, from the release's `latest.json`. */
export function createUpdatesModule(deps: UpdatesDeps): UpdatesPort {
  const request = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let latest: string | null = null;
  let checkedAt: string | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;

  const offered = () => (latest !== null && isNewer(latest, deps.version) ? latest : null);

  function read(): UpdateDto {
    const newer = offered();
    return {
      kind: deps.kind,
      current: deps.version,
      latest,
      available: newer !== null,
      releaseUrl: newer === null ? null : `${RELEASE_URL_BASE}v${newer}`,
      command: newer !== null && deps.kind === 'web' ? `${UPDATE_COMMAND_PREFIX}${newer}` : null,
      checkedAt,
    };
  }

  async function ask(): Promise<Outcome> {
    let response: Response;
    let text: string | null;
    try {
      response = await request(UPDATE_MANIFEST_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (!response.ok) return { code: 'STATUS' };
      if (!response.url.startsWith('https://')) return { code: 'INSECURE' };
      text = await readBounded(response);
    } catch (error) {
      return { code: 'NETWORK', error };
    }
    if (text === null) return { code: 'TOO_LARGE' };
    const manifest = readManifest(text);
    return manifest ? { version: manifest.version } : { code: 'INVALID' };
  }

  function checkNow(): Promise<UpdateDto> {
    if (running === undefined) {
      if (now() - lastAttempt < MIN_CHECK_GAP_MS) return Promise.resolve(read());
      lastAttempt = now();
      running = ask()
        .then((outcome) => {
          if ('version' in outcome) {
            latest = outcome.version;
            checkedAt = new Date(now()).toISOString();
          } else {
            logEvent('warn', 'UPDATE_CHECK_FAILED', { 'reason.code': outcome.code }, outcome.error);
          }
        })
        .finally(() => {
          running = undefined;
        });
    }
    return running.then(read);
  }

  function schedule(delay: number): void {
    timer = setTimeout(() => {
      void checkNow().then(() => {
        if (!stopped) schedule(CHECK_INTERVAL_MS);
      });
    }, delay);
    timer.unref();
  }

  return {
    read,
    checkNow,
    offered,
    start() {
      if (!stopped) return;
      stopped = false;
      schedule(FIRST_CHECK_DELAY_MS);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
