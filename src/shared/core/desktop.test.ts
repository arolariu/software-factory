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
  // What is sent today. Every type, field and listed value is in one of these. Every optional field is left out of one,
  // so a reader that insists on it fails its tests.
  current: Type.Array(Message),
  // What a newer version 1 might send. A reader takes what it knows ("read") or skips a type it doesn't know ("skipped").
  later: Type.Array(strictObject({ means: Type.Enum(['read', 'skipped']), message: Message })),
  // What a reader drops before it carries on. Each has one thing wrong.
  refused: Type.Array(Fragment),
});
const SamplesFile = Type.Object({
  pipe: Samples, action: Samples, window: Samples, reply: Samples, page: Samples, answer: Samples,
});

const samples: unknown = JSON.parse(readFileSync(new URL('./desktop.samples.test.json', import.meta.url), 'utf8'));
if (!Value.Check(SamplesFile, samples)) {
  const [problem] = Value.Errors(SamplesFile, samples);
  throw new Error(`desktop.samples.test.json${problem?.instancePath}: ${problem?.message}`);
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
    if (Type.IsUnion(schema)) {
      const options = schema.anyOf.map((option) => list(option, path).filter((entry) => entry !== path));
      const entries = options.flat();
      // Every entry has to belong to one option, or a sample of another could hide that it's missing.
      if (options.some((option) => option.length === 0) || new Set(entries).size < entries.length) {
        throw new Error(`Can't tell the options of ${path} apart.`);
      }
      return [path, ...entries];
    }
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
      paths.add(`${path}=${String(value as string | number | boolean | null)}`);
    }
  };
  for (const { type, data } of messages) visit(data, type);
  return paths;
}

/** Lists the optional fields that no message leaves out, written like {@link definedPaths} does. */
function neverLeftOut(types: Readonly<Record<string, TSchema>>, messages: readonly Static<typeof Message>[]): string[] {
  const list = (schema: TSchema, path: string, values: readonly unknown[]): string[] => {
    if (Type.IsArray(schema)) return list(schema.items, `${path}[]`, values.flat());
    if (Type.IsUnion(schema)) return schema.anyOf.flatMap((option) => list(option, path, values));
    if (!Type.IsObject(schema)) return [];
    // Objects of another union option don't count. They lack the field because they can't have it.
    const objects = values.filter((value) => Value.Check(schema, value));
    return Object.entries(schema.properties).flatMap(([name, field]) => {
      const having = objects.filter((object) => Object.hasOwn(object, name));
      const always = Type.IsOptional(field) && having.length === objects.length;
      const inside = list(field, `${path}.${name}`, having.map((object) => object[name]));
      return always ? [`${path}.${name}`, ...inside] : inside;
    });
  };
  return Object.entries(types).flatMap(([type, schema]) =>
    list(schema, type, messages.filter((message) => message.type === type).map(({ data }) => data)));
}

describe('desktop message contract', () => {
  const ended: DesktopEnded = {
    id: 'run:9c', kind: 'run', outcome: 'failed', label: 'Run failed', title: 'Add CSV export',
    place: 'acme/web-portal #198', href: '/runs/9c',
  };
  /**
   * A status with everything at its limit, and texts made of one character. No character of an address takes more than
   * four bytes. The types are `Required`, because a later field is optional and would go unmeasured if it's missing here.
   */
  const largest = (character: string): Required<DesktopStatus> => {
    const item: Required<DesktopStatus['waiting'][number]> = {
      id: character.repeat(320), kind: 'discussion', decision: false,
      label: character.repeat(80), title: character.repeat(120), place: character.repeat(200),
      href: `/${'🎉'.repeat(1_023)}`, listHref: `/${'🎉'.repeat(255)}`,
    };
    const waiting = Array.from({ length: DESKTOP_WAITING_MAX }, () => item);
    return { signedIn: true, waiting, waitingTotal: DESKTOP_WAITING_MAX, inProgress: 0, localSessions: 0 };
  };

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

  it.each(channels)('has a current %s sample without each optional field', (channel) => {
    expect(neverLeftOut(DESKTOP_MESSAGES[channel], samples[channel].current)).toEqual([]);
  });

  it.each(channels)('has later %s samples that today can read or skip, but not send', (channel) => {
    const schemas: Readonly<Record<string, TSchema>> = DESKTOP_MESSAGES[channel];
    const { later } = samples[channel];
    expect(new Set(later.map(({ means }) => means))).toEqual(new Set(['read', 'skipped']));
    for (const { means, message } of later) {
      const { type, data } = message;
      expect(isCurrent(channel, message), JSON.stringify(message)).toBe(false);
      expect(Object.hasOwn(schemas, type), type).toBe(means === 'read');
      if (means === 'skipped') continue;
      // Without the fields a reader ignores, and whatever the two open lists say, it's a message of today.
      const known = JSON.stringify(data)
        .replace(/"kind":"\w+"/g, '"kind":"run"')
        .replace(/"outcome":"\w+"/g, '"outcome":"finished"');
      expect(() => send(channel, { type, data: Value.Clean(schemas[type]!, JSON.parse(known)) }), known).not.toThrow();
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

  // JSON writes half an emoji as an escape, and Rust refuses a whole message for one. No sample shows this, because
  // Rust couldn't read the samples file.
  it.each([['first', '\ud83c'], ['second', '\udf89']])('refuses the %s half of an emoji', (_name, half) => {
    expect(() => desktopMessage('pipe', 'ended', { ...ended, title: `Party ${half}` })).toThrow('Desktop message ended');
    expect(() => desktopMessage('page', 'open', { href: `/search?q=${half}` })).toThrow('Desktop message open');
  });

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
    // JSON writes a control character as six bytes. No character takes more.
    ['characters that JSON escapes', '\u0001'],
  ])('fits the largest allowed status in one line, in %s', (_name, character) => {
    const line = desktopLine(desktopMessage('pipe', 'status', largest(character)));
    expect(Buffer.byteLength(line)).toBeLessThan(DESKTOP_LINE_MAX_BYTES);
  });

  it('measures every field of a status, and each text and the list at its limit', () => {
    const message = desktopMessage('pipe', 'status', largest('x'));
    const measured = sampledPaths([message]);
    const fields = definedPaths({ status: DESKTOP_MESSAGES.pipe.status }).map((path) => path.replace(/=.*/, ''));
    expect(fields.filter((field) => !measured.has(field))).toEqual([]);
    const { data: status } = message;
    const item = status.waiting[0]!;
    const refuses = (waiting: DesktopStatus['waiting'], reason: string) =>
      expect(() => desktopMessage('pipe', 'status', { ...status, waiting }), reason).toThrow('Desktop message status');
    refuses([...status.waiting, item], 'one item more');
    for (const [field, value] of Object.entries(item)) {
      if (typeof value === 'string') refuses([{ ...item, [field]: `${value}x` }], field);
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
    const a = strictObject({ is: Type.Literal('a') });
    const b = strictObject({ is: Type.Literal('b'), id: Type.Optional(Type.String()) });
    expect(list(Type.Union([a, b]))).toEqual(['type.field', 'type.field.is=a', 'type.field.is=b', 'type.field.id']);
    // A sample of one option would hide that nothing shows the other's `id`, or the text.
    for (const other of [strictObject({ is: Type.Literal('c'), id: Type.String() }), Type.String()]) {
      expect(() => list(Type.Union([b, other]))).toThrow('Can\'t tell the options of type.field apart.');
    }
    for (const unlisted of [Type.Null(), Type.Object({ open: Type.String() })]) {
      expect(() => list(unlisted)).toThrow('Can\'t list what type.field allows.');
    }
  });

  it('notices an optional field that no sample leaves out, in an object, a list and a union', () => {
    const note = Type.Optional(Type.String());
    const type = strictObject({
      note,
      list: Type.Array(strictObject({ id: Type.Integer(), note })),
      either: Type.Union([strictObject({ a: Type.Boolean(), note }), strictObject({ b: Type.Boolean() })]),
    });
    const check = (...current: Static<typeof type>[]) =>
      neverLeftOut({ type }, current.map((data) => ({ v: DESKTOP_MESSAGE_VERSION, type: 'type', data })));
    const full = { note: 'x', list: [{ id: 1, note: 'x' }], either: { a: true, note: 'x' } };
    // The other option can't have a note, so it doesn't show that this one can do without.
    expect(check(full, { ...full, either: { b: true } })).toEqual(['type.note', 'type.list[].note', 'type.either.note']);
    expect(check(full, { list: [{ id: 1, note: 'x' }, { id: 2 }], either: { a: true } })).toEqual([]);
  });
});
