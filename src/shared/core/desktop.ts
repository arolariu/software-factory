import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import { DESKTOP_FOLDERS, DESKTOP_PAGE_COMMANDS, DESKTOP_PLATFORMS, DESKTOP_UPDATE_REASONS, DESKTOP_UPDATE_STATES, type DESKTOP_SETTINGS } from './desktop-constants.js';
import { EmptySchema, strictObject } from './schemas.js';

/**
 * Version of the contract between TypeScript and Rust, not of the app.
 * Version 1 can gain message types, optional fields and values in the lists marked open. Any other change needs version 2.
 */
export const DESKTOP_MESSAGE_VERSION = 1;

/** Maximum UTF-8 bytes in one line of the server's output pipe, including its line break. */
export const DESKTOP_LINE_MAX_BYTES = 262_144;

/** Maximum waiting items in one `status`. Its `waitingTotal` counts the rest too. */
export const DESKTOP_WAITING_MAX = 20;

/** Response header that marks an answer as an action for the app to perform. */
export const DESKTOP_ACTION_HEADER = 'x-factory-desktop-action';

// No half of a character pair, such as half an emoji. JSON writes it as an escape, and Rust refuses a whole message for one.
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '^\\P{Cs}*$' });
// One leading slash, because `//host` and `/\host` leave the portal. No control characters, because browsers drop tabs
// and line breaks, which turns `/<tab>/host` into `//host`. No halves, as above.
const path = (maxLength: number) => Type.String({ maxLength, pattern: '^/(?![/\\\\])[^\\p{Cc}\\p{Cs}]*$' });
const count = Type.Integer({ minimum: 0 });
const flag = Type.Boolean();

// All lists use `Type.Enum`, because `names` types its values as `string` and a wrong one would compile.
// These two are open. The app shows an unknown kind with the text and link it carries, and treats an unknown outcome
// as `finished`.
const kind = Type.Enum(['run', 'job', 'discussion']);
const outcome = Type.Enum(['failed', 'finished']);

const item = { id: text(320), kind, label: text(80), title: text(120), place: text(200), href: path(1_024) };

/** Schema for one thing that waits for the owner. */
export const DesktopWaitingItem = strictObject({ ...item, decision: flag, listHref: path(256) });

/** Schema for what the tray, the badge and the window title show. */
export const DesktopStatus = strictObject({
  signedIn: flag,
  waiting: Type.Array(DesktopWaitingItem, { maxItems: DESKTOP_WAITING_MAX }),
  waitingTotal: count,
  inProgress: count,
  localSessions: count,
});
/** What the tray, the badge and the window title show. */
export type DesktopStatus = Static<typeof DesktopStatus>;

/** Schema for something that has just ended. */
export const DesktopEnded = strictObject({ ...item, outcome });
/** Something that has just ended. */
export type DesktopEnded = Static<typeof DesktopEnded>;

const settings = {
  notifyWaiting: flag,
  notifyFailed: flag,
  notifyFinished: flag,
  startAtLogin: flag,
  keepAwake: flag,
} satisfies Record<(typeof DESKTOP_SETTINGS)[number], typeof flag>;

/** Schema for the app's own settings. */
export const DesktopSettings = strictObject(settings);
/** The app's own settings. */
export type DesktopSettings = Static<typeof DesktopSettings>;

/** Schema for the settings with the app's version and data folder. */
export const DesktopSettingsView = strictObject({ ...settings, version: text(64), dataFolder: text(4_096) });
/** The settings with the app's version and data folder. */
export type DesktopSettingsView = Static<typeof DesktopSettingsView>;

/** Schema for what to show in the system's file manager. A saved file is named by the ID the app gave the page. */
export const DesktopReveal = Type.Union([
  strictObject({ target: Type.Literal('workspace'), path: text(4_096) }),
  strictObject({ target: Type.Literal('saved'), id: text(64) }),
  strictObject({ target: Type.Enum(DESKTOP_FOLDERS) }),
]);

// Where the app is with installing an update. The web reads it from a `DesktopReply`.
const update = strictObject({
  state: Type.Enum(DESKTOP_UPDATE_STATES),
  percent: Type.Integer({ minimum: 0, maximum: 100 }),
  reason: Type.Optional(Type.Enum(DESKTOP_UPDATE_REASONS)),
});

// TypeBox types an empty object as `object`, so `quit` would compile with any data.
const empty = Type.Unsafe<Record<string, never>>(EmptySchema);

/**
 * Every message, by where it travels. The samples file uses the same six names.
 * These schemas are only for senders: a reader has to accept fields it doesn't know, and they refuse those.
 */
export const DESKTOP_MESSAGES = {
  /** Server to app: lines on the server's output pipe. */
  pipe: { status: DesktopStatus, ended: DesktopEnded },
  /** Server to app: answers marked with {@link DESKTOP_ACTION_HEADER}. */
  action: {
    'settings.read': empty,
    // `Type.Partial` drops the "no other fields" rule unless you repeat it.
    'settings.write': Type.Partial(DesktopSettings, { additionalProperties: false }),
    reveal: DesktopReveal,
    'update.read': empty,
    'update.start': strictObject({ version: text(64) }),
  },
  /** Page to app: requests the app handles itself, because they have to work before sign-in. */
  window: { zoom: strictObject({ step: Type.Enum(['in', 'out', 'reset']) }), quit: empty },
  /** App to page: results of an action or a window request. */
  reply: {
    settings: DesktopSettingsView,
    zoomed: strictObject({ percent: Type.Integer({ minimum: 50, maximum: 200 }) }),
    update,
    done: empty,
  },
  /** App to page: events. */
  page: {
    host: strictObject({ platform: Type.Enum(DESKTOP_PLATFORMS) }),
    open: strictObject({ href: path(1_024) }),
    saved: strictObject({ id: text(64), name: text(255), folder: text(4_096) }),
    saveFailed: strictObject({ name: text(255) }),
    server: empty,
    command: strictObject({ name: Type.Enum(DESKTOP_PAGE_COMMANDS) }),
  },
  /** Page to app: its answer when the app asks about unsaved work before quitting. */
  answer: { drafts: strictObject({ unsaved: flag }) },
} as const;

type Messages = typeof DESKTOP_MESSAGES;
type Channel = keyof Messages;
type Data<C extends Channel, T extends keyof Messages[C]> = Messages[C][T] extends TSchema ? Static<Messages[C][T]> : never;

interface Message<C extends Channel, T extends keyof Messages[C]> {
  v: typeof DESKTOP_MESSAGE_VERSION;
  type: T;
  data: Data<C, T>;
}

/** Any message of one channel. Its `type` tells which data it has. */
type AnyMessage<C extends Channel> = { [T in keyof Messages[C]]: Message<C, T> }[keyof Messages[C]];

/** An event the app sends to the page. */
export type DesktopPageEvent = AnyMessage<'page'>;

/** What the page asks of its window. */
export type DesktopWindowRequest = AnyMessage<'window'>;

/** What the app replies to an action or a window request. */
export type DesktopReply = AnyMessage<'reply'>;

/**
 * Builds a message, or throws if its data doesn't match its schema exactly.
 * The error names only the type, because the data can hold titles written by strangers and errors end up in logs.
 */
export function desktopMessage<C extends Channel, T extends keyof Messages[C] & string>(
  channel: C,
  type: T,
  data: Data<C, T>,
): Message<C, T> {
  const schemas: Readonly<Record<string, TSchema>> = DESKTOP_MESSAGES[channel];
  if (!Object.hasOwn(schemas, type) || !Value.Check(schemas[type]!, data)) {
    throw new Error(`Desktop message ${type} does not match its schema.`);
  }
  return { v: DESKTOP_MESSAGE_VERSION, type, data };
}

/** Writes a message as one line, or throws if it's too long. `JSON.stringify` escapes line breaks, so a title can't split it. */
export function desktopLine(message: AnyMessage<'pipe'>): string {
  const line = `${JSON.stringify(message)}\n`;
  if (new TextEncoder().encode(line).length > DESKTOP_LINE_MAX_BYTES) {
    throw new Error(`Desktop message ${message.type} is too long for one line.`);
  }
  return line;
}
