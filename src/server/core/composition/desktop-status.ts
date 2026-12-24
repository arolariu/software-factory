import type { Writable } from 'node:stream';
import { desktopLine, desktopMessage, type DesktopStatus } from '../../../shared/core/desktop.js';
import { runWithTelemetrySuppressed } from '../telemetry/fastify.js';
import { logEvent } from '../telemetry/logger.js';
import { DESKTOP_ENDINGS_MAX, DESKTOP_STATUS_CHECK_MS, DESKTOP_STATUS_REPEAT_MS } from './constants.js';
import type { DesktopFeed } from './types.js';

const signedOut: DesktopStatus = { signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 0 };

/** For a server without a GitHub App. Nobody can sign in there. */
const emptyFeed: DesktopFeed = { status: () => signedOut, ended: () => [] };

/**
 * Tells the desktop app what waits for the owner, and which runs and jobs end, until `stop`. Every message is one line,
 * and nothing else may write to `output`. The first line is always a status, because the app refuses a server that
 * starts with anything else.
 */
export function startDesktopStatus(feed: DesktopFeed = emptyFeed, output: Writable): { stop(): void } {
  // Endings the app couldn't take yet. The feed reports each only once.
  let endings: string[] = [];
  // The last status sent, and how many checks ago that was.
  let sent: string | undefined;
  let checks = 0;
  let behind = false;
  let failing = false;

  function write(line: string): void {
    behind = !output.write(line);
  }

  function writeStatus(line: string): void {
    write(line);
    sent = line;
    checks = 0;
  }

  /** Gathers, and sends as much as the app takes. Gathers while the app is behind too, or a sign-out would go unnoticed. */
  function round(): void {
    const errors: unknown[] = [];
    // One read that fails doesn't hold up the other.
    const attempt = <T>(read: () => T): T | undefined => {
      try {
        return read();
      } catch (error) {
        errors.push(error);
        return undefined;
      }
    };
    const ended = attempt(() => feed.ended().map((ending) => desktopLine(desktopMessage('pipe', 'ended', ending))));
    const status = attempt(() => {
      const message = desktopMessage('pipe', 'status', feed.status());
      return { line: desktopLine(message), signedIn: message.data.signedIn };
    });
    if (errors.length > 0 && !failing) logEvent('error', 'DESKTOP_STATUS_FAILED', {}, errors[0]);
    failing = errors.length > 0;

    endings.push(...ended ?? []);
    if (status?.signedIn === false) endings = [];

    if (sent === undefined) writeStatus(status?.line ?? desktopLine(desktopMessage('pipe', 'status', signedOut)));
    // Endings have titles, so they go out only if this round shows that the owner is signed in. A new ending shows it too,
    // because the feed has none for anyone else.
    if (status || ended?.length) {
      while (!behind && endings.length > 0) write(endings.shift()!);
    }
    endings = endings.slice(-DESKTOP_ENDINGS_MAX);
    // Without a new status, the app keeps the one it has.
    if (behind || !status) return;
    const isDue = checks * DESKTOP_STATUS_CHECK_MS >= DESKTOP_STATUS_REPEAT_MS;
    if (status.line !== sent || isDue) writeStatus(status.line);
  }

  const check = () => runWithTelemetrySuppressed(round);
  const timer = setInterval(() => {
    checks += 1;
    check();
  }, DESKTOP_STATUS_CHECK_MS).unref();
  // The app has caught up. This gathers again before it sends anything, because the owner may have signed out by now.
  const resume = () => {
    behind = false;
    check();
  };
  const stop = () => {
    clearInterval(timer);
    output.off('drain', resume);
  };
  output.on('drain', resume);
  // A broken pipe means that the app is gone. The sidecar logs that. This stays after `stop`: a line can still fail then.
  output.on('error', stop);
  check();
  return { stop };
}
