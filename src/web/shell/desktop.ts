import type {
  DesktopPageEvent, DesktopReply, DesktopSettings, DesktopSettingsView, DesktopWindowRequest,
} from '../../shared/core/desktop.js';
import { DESKTOP_PAGE_COMMANDS, DESKTOP_PLATFORMS, DESKTOP_SETTINGS, DESKTOP_UPDATE_REASONS, DESKTOP_UPDATE_STATES } from '../../shared/core/desktop-constants.js';
import type { DesktopRevealRequest } from '../../shared/slices/settings/schemas.js';
import { PortalReadError, readPortal, sendStore } from './http/client.js';
import { logUiEvent } from './telemetry/logger.js';

// Of the contract itself, only types come from here. Its values would bring TypeBox into the portal, and its schemas are
// for senders: they refuse a field that a later app may add.
type EventData<T extends DesktopPageEvent['type']> = Extract<DesktopPageEvent, { type: T }>['data'];
export type DesktopPlatform = EventData<'host'>['platform'];
type CommandName = EventData<'command'>['name'];
type ZoomStep = Extract<DesktopWindowRequest, { type: 'zoom' }>['data']['step'];
/** Where the app is with installing an update. */
export type DesktopUpdateView = Extract<DesktopReply, { type: 'update' }>['data'];

interface DesktopHandlers {
  open(href: string): void;
  saved(file: EventData<'saved'>): void;
  saveFailed(name: string): void;
  /** The server has stopped, or it's back. */
  server(): void;
  command(name: CommandName): void;
}

/** The desktop app that shows this page. */
export interface Desktop {
  /** Null in a browser. */
  readonly platform: DesktopPlatform | null;
  /** Passes on the app's events. The first to listen also gets those that came before. Call the result to stop. */
  listen(handlers: Partial<DesktopHandlers>): () => void;
  /** Lets the app ask whether something is unsaved, before it quits. Call the result to stop. */
  answerDrafts(unsaved: () => boolean): () => void;
}

declare global {
  interface Window {
    /** The app's start-up script sets this up. See `receiver_script` in `src-tauri/app/src/page.rs`. */
    __factoryDesktop?: {
      readonly events: unknown[];
      /** The app calls this before it quits, and gets a message as text. */
      drafts: (() => string) | null;
    };
  }
}

const version: DesktopPageEvent['v'] = 1;

/** What each system calls its file manager. */
export const fileManager: Readonly<Record<DesktopPlatform, string>> = { windows: 'Explorer', macos: 'Finder', linux: 'Files' };

// One leading slash, because `//host` and `/\host` leave the portal. No control characters, because `new URL` drops
// tabs and line breaks, which turns `/<tab>/host` into `//host`.
const portalPath = /^\/(?![/\\])\P{Cc}*$/u;

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isOneOf = <T extends string>(names: readonly T[], value: unknown): value is T => names.some((name) => name === value);

/**
 * Reads one event from the app, or returns null if the portal can't use it. A later version 1 can have more fields, so
 * this checks the ones the portal uses and leaves out the rest.
 */
export function readDesktopEvent(value: unknown): DesktopPageEvent | null {
  if (!isObject(value)) return null;
  const { v, type, data } = value;
  if (v !== version || !isObject(data)) return null;
  const { platform, href, id, name, folder } = data;
  switch (type) {
    case 'host': return isOneOf(DESKTOP_PLATFORMS, platform) ? { v, type, data: { platform } } : null;
    case 'open': return typeof href === 'string' && portalPath.test(href) ? { v, type, data: { href } } : null;
    case 'saved': return typeof id === 'string' && typeof name === 'string' && typeof folder === 'string'
      ? { v, type, data: { id, name, folder } } : null;
    case 'saveFailed': return typeof name === 'string' ? { v, type, data: { name } } : null;
    case 'server': return { v, type, data: {} };
    case 'command': return isOneOf(DESKTOP_PAGE_COMMANDS, name) ? { v, type, data: { name } } : null;
    default: return null;
  }
}

function handle(event: DesktopPageEvent, handlers: Partial<DesktopHandlers>): void {
  switch (event.type) {
    case 'open': handlers.open?.(event.data.href); break;
    case 'saved': handlers.saved?.(event.data); break;
    case 'saveFailed': handlers.saveFailed?.(event.data.name); break;
    case 'server': handlers.server?.(); break;
    case 'command': handlers.command?.(event.data.name); break;
    case 'host': break; // Only the first event counts.
  }
}

/** Finds the desktop app around the page. In a browser there is none, and nothing ever happens. */
export function createDesktop(target: Window = window): Desktop {
  const app = target.__factoryDesktop;
  if (!app) return { platform: null, listen: () => () => {}, answerDrafts: () => () => {} };
  const { events } = app;
  // The start-up script puts `host` first. It stays there, so whoever asks next finds the platform too.
  const host = readDesktopEvent(events[0]);
  const listeners = new Set<Partial<DesktopHandlers>>();
  const skipped = new Set<string>();

  function deliver() {
    if (!listeners.size) return;
    for (const message of events.splice(1)) {
      const event = readDesktopEvent(message);
      if (event) for (const handlers of listeners) handle(event, handlers);
      else skip(message);
    }
  }

  // Logs each type once, and never what's in the message.
  function skip(message: unknown) {
    const type = isObject(message) ? String(message['type']) : 'none';
    if (skipped.has(type)) return;
    skipped.add(type);
    logUiEvent('warn', 'UI_DESKTOP_EVENT_SKIPPED', { 'operation.name': type });
  }

  target.addEventListener('factory-desktop', deliver);
  return {
    platform: host?.type === 'host' ? host.data.platform : null,
    listen(handlers) {
      listeners.add(handlers);
      deliver();
      return () => { listeners.delete(handlers); };
    },
    answerDrafts(unsaved) {
      app.drafts = () => JSON.stringify({ v: version, type: 'drafts', data: { unsaved: unsaved() } });
      return () => { app.drafts = null; };
    },
  };
}

const settingsPath = '/api/desktop/settings';

const unreadable = () => new Error('Unreadable answer from the desktop app');

/** Reads the app's answer. Like an event, it can have fields that the portal doesn't know. */
function readReply(value: unknown, expected: DesktopReply['type']) {
  const { v, type, data } = isObject(value) ? value : {};
  if (v !== version || type !== expected || !isObject(data)) throw unreadable();
  return data;
}

function readSettingsReply(value: unknown): DesktopSettingsView {
  const data = readReply(value, 'settings');
  const { version: appVersion, dataFolder } = data;
  if (!DESKTOP_SETTINGS.every((name) => typeof data[name] === 'boolean') || typeof appVersion !== 'string' || typeof dataFolder !== 'string') {
    throw unreadable();
  }
  const choices = Object.fromEntries(DESKTOP_SETTINGS.map((name) => [name, data[name]])) as DesktopSettings;
  return { ...choices, version: appVersion, dataFolder };
}

// One at a time, also after the tab was left. A slow change could end after a newer one otherwise.
let lastRequest: Promise<unknown> = Promise.resolve();
function inTurn(request: () => Promise<unknown>): Promise<DesktopSettingsView> {
  const reply = lastRequest.then(request).then(readSettingsReply);
  lastRequest = reply.catch(() => {});
  return reply;
}

function readUpdateReply(value: unknown): DesktopUpdateView {
  const { state, percent, reason } = readReply(value, 'update');
  if (!isOneOf(DESKTOP_UPDATE_STATES, state) || typeof percent !== 'number' || !Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw unreadable();
  }
  if (reason === undefined) return { state, percent };
  if (!isOneOf(DESKTOP_UPDATE_REASONS, reason)) throw unreadable();
  return { state, percent, reason };
}

/** Reads the app's own settings. This and the next two go through the server, because the page can't call the app. */
export const readDesktopSettings = (signal: AbortSignal): Promise<DesktopSettingsView> =>
  inTurn(() => readPortal<unknown>(settingsPath, signal));

export const saveDesktopSettings = (change: Partial<DesktopSettings>, signal: AbortSignal): Promise<DesktopSettingsView> =>
  inTurn(() => sendStore<unknown>(settingsPath, 'PUT', change, signal));

/** Shows a folder or a saved file in the system's file manager. */
export async function revealInFiles(target: DesktopRevealRequest, signal: AbortSignal): Promise<void> {
  await sendStore('/api/desktop/reveal', 'POST', target, signal);
}

const updatePath = '/api/desktop/update';

/** Where the app is with an update. It never waits for the network. */
export async function readDesktopUpdate(signal: AbortSignal): Promise<DesktopUpdateView> {
  return readUpdateReply(await readPortal<unknown>(updatePath, signal));
}

/** Asks the app to download and install this version, which the server has to have offered. It returns where the app is. */
export async function startDesktopUpdate(version: string, signal: AbortSignal): Promise<DesktopUpdateView> {
  return readUpdateReply(await sendStore<unknown>(updatePath, 'POST', { version }, signal));
}

/** Asks the app itself. This works before sign-in and while the server is down, so it isn't traced either. */
async function askWindow({ type, data }: Pick<DesktopWindowRequest, 'type' | 'data'>): Promise<unknown> {
  const response = await fetch('/__factory_desktop_window', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: version, type, data }),
  });
  if (!response.ok) throw await PortalReadError.from(response);
  return response.json();
}

/** Makes the page larger or smaller, and returns its new size in percent. */
export async function requestZoom(step: ZoomStep): Promise<number> {
  const { percent } = readReply(await askWindow({ type: 'zoom', data: { step } }), 'zoomed');
  if (typeof percent !== 'number') throw unreadable();
  return percent;
}

/** Quits the app. It asks the owner first if that would interrupt something. */
export async function requestQuit(): Promise<void> {
  await askWindow({ type: 'quit', data: {} });
}
