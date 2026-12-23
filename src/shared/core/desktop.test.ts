import { readFileSync } from 'node:fs';
import { inspect, isDeepStrictEqual } from 'node:util';
import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  DESKTOP_LINE_MAX_BYTES,
  DESKTOP_MESSAGE_VERSION,
  DESKTOP_MESSAGES,
  DESKTOP_WAITING_MAX,
  desktopLine,
  desktopMessage,
  type DesktopEnded,
  type DesktopPageEvent,
  type DesktopReply,
  type DesktopStatus,
} from './desktop.js';
import { strictObject } from './schemas.js';

type Channel = keyof typeof DESKTOP_MESSAGES;
const channels = Object.keys(DESKTOP_MESSAGES) as Channel[];

const Message = Type.Object({ v: Type.Literal(DESKTOP_MESSAGE_VERSION), type: Type.String(), data: Type.Unknown() });
/** A message that may lack any of its parts. */
const Fragment = Type.Object({
  v: Type.Optional(Type.Unknown()),
  type: Type.Optional(Type.String()),
  data: Type.Optional(Type.Unknown()),
});

const Samples = strictObject({
  // What is sent today. Every type, field and listed value is in one of these.
  current: Type.Array(Message),
  // What a newer version 1 might send. A reader takes what it knows ("read") or skips a type it doesn't know ("skipped").
  later: Type.Array(strictObject({ means: Type.Enum(['read', 'skipped']), message: Message })),
  // What a reader drops before it carries on. Each has one thing wrong.
  refused: Type.Array(Fragment),
});
const SamplesFile = Type.Object({
  pipe: Samples, action: Samples, window: Samples, reply: Samples, page: Samples, answer: Samples,
});

const samples: unknown = JSON.parse(readFileSync(new URL('./desktop.samples.json', import.meta.url), 'utf8'));
if (!Value.Check(SamplesFile, samples)) {
  const [problem] = Value.Errors(SamplesFile, samples);
  throw new Error(`desktop.samples.json${problem?.instancePath}: ${problem?.message}`);
}

/** Sends a sample. TypeScript can't tell that its type and its data belong together. */
const send = (channel: Channel, { type, data }: Static<typeof Fragment>) =>
  desktopMessage(channel, type as never, data as never);

/** Tells whether today's sender can produce exactly this message. */
function isCurrent(channel: Channel, message: Static<typeof Fragment>): boolean {
  try {
    return isDeepStrictEqual(send(channel, message), message);
  } catch {
    return false;
  }
}

/** Lists every type, field and listed value that the schemas allow, such as `status.waiting[].kind=run`. */
function definedPaths(types: Readonly<Record<string, TSchema>>): string[] {
  const list = (schema: TSchema, path: string): string[] => {
    if (Type.IsObject(schema) && 'additionalProperties' in schema && schema.additionalProperties === false) {
      return [path, ...Object.entries(schema.properties).flatMap(([name, field]) => list(field, `${path}.${name}`))];
    }
    if (Type.IsArray(schema)) return [path, ...list(schema.items, `${path}[]`)];
    if (Type.IsUnion(schema)) return schema.anyOf.flatMap((option) => list(option, path));
    if (Type.IsEnum(schema)) return schema.enum.map((value) => `${path}=${value}`);
    if (Type.IsLiteral(schema)) return [`${path}=${schema.const}`];
    if (Type.IsString(schema) || Type.IsInteger(schema) || Type.IsBoolean(schema)) return [path];
    // An unknown kind, or an object that allows other fields. Skipping it would hide what no sample shows.
    throw new Error(`Can't list what ${path} allows.`);
  };
  return Object.entries(types).flatMap(([type, schema]) => list(schema, type));
}

/** Collects every type, field and value in these messages, written like {@link definedPaths} does. */
function sampledPaths(messages: readonly Static<typeof Message>[]): Set<string> {
  const paths = new Set<string>();
  const visit = (value: unknown, path: string): void => {
    paths.add(path);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, `${path}[]`);
    } else if (typeof value === 'object' && value !== null) {
      for (const [name, field] of Object.entries(value)) visit(field, `${path}.${name}`);
    } else {
      paths.add(`${path}=${value}`);
    }
  };
  for (const { type, data } of messages) visit(data, type);
  return paths;
}

describe('desktop message contract', () => {
  const idle: DesktopStatus = { signedIn: true, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 0 };
  const ended: DesktopEnded = {
    id: 'run:9c', kind: 'run', outcome: 'failed', label: 'Run failed', title: 'Add CSV export',
    place: 'acme/web-portal #198', href: '/runs/9c',
  };
  /** A waiting item with every text at its limit, written with one character. */
  const widest = (character: string): DesktopStatus['waiting'][number] => ({
    id: character.repeat(320), kind: 'discussion', decision: false,
    label: character.repeat(80), title: character.repeat(120), place: character.repeat(200),
    href: `/${character.repeat(1_023)}`, listHref: `/${character.repeat(255)}`,
  });

  it('has samples for exactly the places messages travel', () => {
    expect(Object.keys(samples)).toEqual(channels);
  });

  it.each(channels)('accepts every current %s sample unchanged', (channel) => {
    for (const message of samples[channel].current) expect(send(channel, message)).toEqual(message);
  });

  it.each(channels)('shows every %s field and value in a current sample', (channel) => {
    const sampled = sampledPaths(samples[channel].current);
    expect(definedPaths(DESKTOP_MESSAGES[channel]).filter((path) => !sampled.has(path))).toEqual([]);
  });

  it.each(channels)('has later %s samples that today can read or skip, but not send', (channel) => {
    const { later } = samples[channel];
    expect(new Set(later.map(({ means }) => means))).toEqual(new Set(['read', 'skipped']));
    for (const { means, message } of later) {
      expect(Object.hasOwn(DESKTOP_MESSAGES[channel], message.type), message.type).toBe(means === 'read');
      expect(isCurrent(channel, message), JSON.stringify(message)).toBe(false);
    }
  });

  it.each(channels)('has refused %s samples for each way to break the outer shape', (channel) => {
    const { current, refused } = samples[channel];
    // Each starts from a good message, so nothing else can be the reason to refuse it.
    const { v, type, data } = current[0]!;
    expect(refused.slice(0, 5)).toEqual([
      { v: 2, type, data }, { type, data }, { v, data }, { v, type }, { v, type, data: [] },
    ]);
    expect(refused.filter((message) => isCurrent(channel, message))).toEqual([]);
  });

  // To a browser the last two are `//evil.example`: it reads `\` as `/` and drops tabs.
  it.each(['https://evil.example/', '//evil.example', '/\\evil.example', '/\t/evil.example'])(
    'refuses the address %j',
    (href) => {
      expect(() => desktopMessage('page', 'open', { href })).toThrow('Desktop message open');
      expect(samples.page.refused).toContainEqual({ v: 1, type: 'open', data: { href } });
      expect(samples.pipe.refused).toContainEqual({ v: 1, type: 'ended', data: { ...ended, href } });
    },
  );

  it('is strict about what it sends', () => {
    // @ts-expect-error `quit` has no data.
    expect(() => desktopMessage('window', 'quit', { now: true })).toThrow('Desktop message quit');
    // @ts-expect-error There is no such setting.
    expect(() => desktopMessage('action', 'settings.write', { theme: 'dark' })).toThrow('Desktop message settings.write');
    // @ts-expect-error An address is text.
    expect(() => desktopMessage('page', 'open', { href: 3 })).toThrow('Desktop message open');
    // @ts-expect-error That isn't one of the listed steps.
    expect(() => desktopMessage('window', 'zoom', { step: 'sideways' })).toThrow('Desktop message zoom');
    // @ts-expect-error It isn't a message, although every object has a property with this name.
    expect(() => desktopMessage('page', 'toString', {})).toThrow('Desktop message toString');
  });

  it('types what each reader gets by its message type', () => {
    expectTypeOf<Extract<DesktopPageEvent, { type: 'host' }>>()
      .toEqualTypeOf<{ v: 1; type: 'host'; data: { platform: 'windows' | 'macos' | 'linux' } }>();
    expectTypeOf<Extract<DesktopReply, { type: 'done' }>>()
      .toEqualTypeOf<{ v: 1; type: 'done'; data: Record<string, never> }>();
  });

  it('names only the type when it refuses, because errors end up in logs', () => {
    let logged = '';
    try {
      desktopMessage('pipe', 'ended', { ...ended, title: 'Written by a stranger', href: '//evil.example' });
    } catch (error) {
      logged = inspect(error);
    }
    expect(logged).toContain('Error: Desktop message ended does not match its schema.\n');
    expect(logged).not.toMatch(/stranger|evil/);
  });

  it.each([
    ['four-byte characters', '🎉'],
    // JSON writes half a surrogate pair as six bytes. No character takes more.
    ['characters that JSON escapes', '\ud83c'],
  ])('fits the largest allowed status in one line, in %s', (_name, character) => {
    const waiting = Array.from({ length: DESKTOP_WAITING_MAX }, () => widest(character));
    const line = desktopLine(desktopMessage('pipe', 'status', { ...idle, waiting, waitingTotal: 20 }));
    expect(Buffer.byteLength(line)).toBeLessThan(DESKTOP_LINE_MAX_BYTES);
  });

  it('refuses one item more, or one character more in any of its texts', () => {
    const item = widest('x');
    const refuses = (waiting: DesktopStatus['waiting'], reason: string) =>
      expect(() => desktopMessage('pipe', 'status', { ...idle, waiting }), reason).toThrow('Desktop message status');
    refuses(Array.from({ length: DESKTOP_WAITING_MAX + 1 }, () => item), 'one item more');
    for (const field of ['id', 'label', 'title', 'place', 'href', 'listHref'] as const) {
      refuses([{ ...item, [field]: `${item[field]}x` }], field);
    }
  });

  it('keeps a title with line breaks on one line', () => {
    const message = desktopMessage('pipe', 'ended', { ...ended, title: 'Fix login\r\ntimeout\n' });
    const line = desktopLine(message);
    expect(line).toMatch(/^[^\r\n]+\n$/);
    expect(JSON.parse(line)).toEqual(message);
  });

  it('refuses a line over the limit, counted in bytes', () => {
    // `é` takes two bytes, so counting characters would let one byte too many through.
    const line = (length: number) =>
      desktopLine({ v: 1, type: 'ended', data: { ...ended, title: `é${'x'.repeat(length)}` } });
    const room = DESKTOP_LINE_MAX_BYTES - Buffer.byteLength(line(0));
    expect(Buffer.byteLength(line(room))).toBe(DESKTOP_LINE_MAX_BYTES);
    expect(() => line(room + 1)).toThrow(new Error('Desktop message ended is too long for one line.'));
  });

  it('can list every kind of schema in the contract, and throws on any other', () => {
    const list = (field: TSchema) => definedPaths({ type: strictObject({ field }) }).slice(1);
    expect(list(Type.Optional(Type.Boolean()))).toEqual(['type.field']);
    expect(list(Type.Array(Type.Enum(['a', 'b'])))).toEqual(['type.field', 'type.field[]=a', 'type.field[]=b']);
    expect(list(Type.Union([strictObject({ is: Type.Literal('a') }), strictObject({ id: Type.String() })])))
      .toEqual(['type.field', 'type.field.is=a', 'type.field', 'type.field.id']);
    for (const unlisted of [Type.Null(), Type.Object({ open: Type.String() })]) {
      expect(() => list(unlisted)).toThrow('Can\'t list what type.field allows.');
    }
  });
});
