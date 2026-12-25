import { Writable } from 'node:stream';
import { context, logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { StackContextManager } from '@opentelemetry/sdk-trace';
import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { DESKTOP_MESSAGE_VERSION, DesktopEnded, DesktopStatus } from '../../../shared/core/desktop.js';
import { strictObject } from '../../../shared/core/schemas.js';
import { isTelemetrySuppressed } from '../telemetry/fastify.js';
import { startDesktopStatus } from './desktop-status.js';
import type { DesktopFeed } from './types.js';

const v = Type.Literal(DESKTOP_MESSAGE_VERSION);
const PipeMessage = Type.Union([
  strictObject({ v, type: Type.Literal('status'), data: DesktopStatus }),
  strictObject({ v, type: Type.Literal('ended'), data: DesktopEnded }),
]);

const statusOf = (localSessions: number): DesktopStatus => ({
  signedIn: true, waitingTotal: 1, inProgress: 0, localSessions,
  waiting: [{
    id: 'run:r1:plan', kind: 'run', decision: true, label: 'Plan approval', title: 'Fix login timeout',
    place: 'acme/web-portal #214', href: '/runs/r1#pending-plan', listHref: '/overview',
  }],
});
const signedOut: DesktopStatus = { signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 0 };
const endingOf = (runId: string): DesktopEnded => ({
  id: `run:${runId}`, kind: 'run', outcome: 'failed', label: 'Run failed', title: 'Add CSV export',
  place: 'acme/web-portal #198', href: `/runs/${runId}`,
});

let signedIn: boolean;
let localSessions: number;
let endings: DesktopEnded[];
const feed = { status: vi.fn<DesktopFeed['status']>(), ended: vi.fn<DesktopFeed['ended']>(), isSignedIn: vi.fn<DesktopFeed['isSignedIn']>() };

let lines: string[];
let output: Writable;
/** Lets the app take the line that fills the pipe, and every line after it. */
let readOn: () => Promise<void>;

/** Opens the pipe to the app as a real stream. If the app isn't reading, one line fills it. */
function openPipe(reading: boolean) {
  lines = [];
  let taken = () => {};
  output = new Writable({
    decodeStrings: false,
    ...(!reading && { highWaterMark: 1 }),
    write(line: string, _encoding, done) {
      lines.push(line);
      if (reading) done();
      else taken = done;
    },
  });
  readOn = async () => {
    reading = true;
    taken();
    await vi.advanceTimersByTimeAsync(0);
  };
}

/** Reads the pipe as the app does. Every line has to be one message of the contract. */
const messages = (): Static<typeof PipeMessage>[] => lines.map((line) => {
  const message: unknown = JSON.parse(line);
  if (!line.endsWith('\n') || !Value.Check(PipeMessage, message)) throw new Error(`Not a message of the contract: ${line}`);
  return message;
});
const types = () => messages().map(({ type }) => type);
const sent = () => messages().map(({ data }) => data);

/** Collects what is logged from here on. */
function captureLogs() {
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  onTestFinished(() => logs.disable());
  return () => exporter.getFinishedLogRecords().map(({ body, attributes }) => ({ body, attributes }));
}
const failWith = (message: string) => () => { throw Object.assign(new Error(message), { code: 'SQLITE_BUSY' }); };

beforeEach(() => {
  vi.useFakeTimers();
  signedIn = true;
  localSessions = 0;
  endings = [];
  feed.status.mockReset().mockImplementation(() => signedIn ? statusOf(localSessions) : signedOut);
  feed.ended.mockReset().mockImplementation(() => signedIn ? endings.splice(0) : []);
  feed.isSignedIn.mockReset().mockImplementation(() => signedIn);
  openPipe(true);
});
afterEach(() => { vi.useRealTimers(); });

it('writes at once, then on change, and again every minute', async () => {
  const status = startDesktopStatus(feed, output);
  expect(types()).toEqual(['status']);
  await vi.advanceTimersByTimeAsync(55_000);
  expect(types()).toHaveLength(1);
  localSessions = 1;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(types()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(types()).toHaveLength(3);
  status.stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(types()).toHaveLength(3);
});

it('writes news with the next check, endings first, and counts the minute from the last status', async () => {
  startDesktopStatus(feed, output);
  endings = [endingOf('r2'), endingOf('r3')];
  localSessions = 1;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent()).toEqual([statusOf(0), endingOf('r2'), endingOf('r3'), statusOf(1)]);

  endings = [endingOf('r4')];
  await vi.advanceTimersByTimeAsync(55_000);
  expect(sent().slice(4)).toEqual([endingOf('r4')]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent().slice(5)).toEqual([statusOf(1)]);
});

it('starts with a status, even if something has ended by then', () => {
  endings = [endingOf('r2')];
  startDesktopStatus(feed, output);
  expect(types()).toEqual(['status', 'ended']);
});

it('says that nobody is signed in where nobody can be', async () => {
  startDesktopStatus(undefined, output);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sent()).toEqual([signedOut, signedOut]);
});

it('keeps only the newest status while the app is behind, but every ending', async () => {
  openPipe(false);
  startDesktopStatus(feed, output);
  const held = output.writableLength;
  for (const [sessions, ended] of [[1, [endingOf('r2')]], [2, []], [3, [endingOf('r3')]]] as const) {
    localSessions = sessions;
    endings = [...ended];
    await vi.advanceTimersByTimeAsync(5_000);
  }
  // The stream still has just the first status to deliver. Nothing has queued up behind it.
  expect([types(), output.writableLength]).toEqual([['status'], held]);

  await readOn();
  expect(sent()).toEqual([statusOf(0), endingOf('r2'), endingOf('r3'), statusOf(3)]);
  localSessions = 4;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent().slice(4)).toEqual([statusOf(4)]);
});

it('forgets a change that is undone while the app is behind', async () => {
  openPipe(false);
  startDesktopStatus(feed, output);
  localSessions = 1;
  await vi.advanceTimersByTimeAsync(5_000);
  localSessions = 0;
  await vi.advanceTimersByTimeAsync(5_000);
  await readOn();
  expect(sent()).toEqual([statusOf(0)]);
});

it('sends an app that reads every ending, even more than 100 at once', async () => {
  startDesktopStatus(feed, output);
  const all = Array.from({ length: 130 }, (_, index) => endingOf(`r${index}`));
  endings = [...all];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent().slice(1)).toEqual(all);
});

it('drops the oldest endings once more than 100 wait for the app', async () => {
  openPipe(false);
  startDesktopStatus(feed, output);
  const all = Array.from({ length: 130 }, (_, index) => endingOf(`r${index}`));
  for (const batch of [all.slice(0, 60), all.slice(60)]) {
    endings = batch;
    await vi.advanceTimersByTimeAsync(5_000);
  }
  await readOn();
  expect(sent().slice(1)).toEqual(all.slice(30));
});

it.each([
  ['a while later', 5_000], ['before the next check', 0],
])('never sends titles that wait once the owner has signed out, if the app catches up %s', async (_when, delay) => {
  openPipe(false);
  startDesktopStatus(feed, output);
  endings = [endingOf('r2')];
  localSessions = 1;
  await vi.advanceTimersByTimeAsync(5_000);
  signedIn = false;
  await vi.advanceTimersByTimeAsync(delay);
  await readOn();
  expect(sent().slice(1)).toEqual([signedOut]);
});

it.each([
  ['the status', false], ['every read', true],
])('drops titles that wait once the owner has signed out, even if %s fails', async (_what, everyReadFails) => {
  openPipe(false);
  startDesktopStatus(feed, output);
  endings = [endingOf('r2')];
  await vi.advanceTimersByTimeAsync(5_000);
  signedIn = false;
  feed.status.mockImplementation(failWith('The database is busy.'));
  if (everyReadFails) feed.ended.mockImplementation(failWith('The database is busy.'));
  await readOn();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent().slice(1)).toEqual([signedOut]);
});

it.each([
  ['the owner is signed in', () => {}, []],
  // The feed has no endings for anyone who is signed out.
  ['a new ending shows that', () => { endings = [endingOf('r3')]; }, [endingOf('r3')]],
])('sends titles that wait although the status fails, if %s', async (_what, happen, news) => {
  openPipe(false);
  startDesktopStatus(feed, output);
  endings = [endingOf('r2')];
  await vi.advanceTimersByTimeAsync(5_000);
  feed.status.mockImplementation(failWith('The database is busy.'));
  happen();
  await readOn();
  expect(sent().slice(1)).toEqual([endingOf('r2'), ...news]);
});

it('keeps titles waiting while it cannot tell who is signed in', async () => {
  openPipe(false);
  startDesktopStatus(feed, output);
  endings = [endingOf('r2')];
  await vi.advanceTimersByTimeAsync(5_000);
  for (const read of [feed.status, feed.isSignedIn]) read.mockImplementation(failWith('The database is busy.'));
  await readOn();
  expect(sent().slice(1)).toEqual([signedOut]);
  feed.status.mockImplementation(() => statusOf(0));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent().slice(2)).toEqual([endingOf('r2'), statusOf(0)]);
});

it('sends an empty status when gathering fails, and carries on', async () => {
  const logged = captureLogs();
  feed.status.mockImplementationOnce(failWith('Fix login timeout'));
  startDesktopStatus(feed, output);
  expect(sent()).toEqual([signedOut]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent()).toEqual([signedOut, statusOf(0)]);
  expect(logged()).toEqual([{
    body: 'DESKTOP_STATUS_FAILED', attributes: expect.objectContaining({ 'error.type': 'Error', 'error.code': 'SQLITE_BUSY' }),
  }]);
  expect(JSON.stringify(logged())).not.toContain('Fix login timeout');
});

it('leaves the app with the last status while gathering keeps failing, and logs when that starts', async () => {
  const logged = captureLogs();
  startDesktopStatus(feed, output);
  feed.status.mockImplementation(failWith('The database is busy.'));
  endings = [endingOf('r2')];
  await vi.advanceTimersByTimeAsync(60_000);
  // An ending doesn't wait for the status, and nothing repeats a status that may be wrong by now.
  expect(sent()).toEqual([statusOf(0), endingOf('r2')]);
  expect(logged()).toHaveLength(1);

  feed.status.mockImplementation(() => statusOf(1));
  feed.ended.mockImplementation(failWith('The database is busy.'));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sent().slice(2)).toEqual([statusOf(1)]);
  expect(logged()).toHaveLength(1);

  feed.ended.mockImplementationOnce(() => []);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(logged()).toHaveLength(2);
});

it.each(['nobody is', 'it cannot tell whether somebody is'])('takes the titles away if gathering fails while %s signed in', async (reason) => {
  startDesktopStatus(feed, output);
  expect(sent().at(-1)).toEqual(statusOf(0));
  feed.status.mockImplementation(failWith('The database is busy.'));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(messages()).toHaveLength(1);
  if (reason === 'nobody is') signedIn = false;
  else feed.isSignedIn.mockImplementation(failWith('The database is busy.'));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sent().slice(1)).toEqual([signedOut]);
  signedIn = true;
  feed.status.mockImplementation(() => statusOf(0));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent().at(-1)).toEqual(statusOf(0));
});

it('gives up quietly when the pipe breaks', async () => {
  const breakPipe = () => output.emit('error', new Error('write EPIPE'));
  const status = startDesktopStatus(feed, output);
  expect(breakPipe).not.toThrow();
  localSessions = 1;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(feed.status).toHaveBeenCalledOnce();
  // A line can still fail once the server is on its way out.
  status.stop();
  expect(breakPipe).not.toThrow();
});

it('writes nothing once it has stopped, even if the app reads on', async () => {
  openPipe(false);
  const status = startDesktopStatus(feed, output);
  endings = [endingOf('r2')];
  localSessions = 1;
  await vi.advanceTimersByTimeAsync(5_000);
  status.stop();
  await readOn();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(types()).toEqual(['status']);
});

it("gathers without telemetry, and doesn't keep the process alive", async () => {
  context.setGlobalContextManager(new StackContextManager().enable());
  onTestFinished(() => context.disable());
  const suppressed: boolean[] = [];
  feed.status.mockImplementation(() => { suppressed.push(isTelemetrySuppressed()); return statusOf(0); });
  feed.ended.mockImplementation(() => { suppressed.push(isTelemetrySuppressed()); return []; });
  const setTimer = vi.spyOn(globalThis, 'setInterval');
  startDesktopStatus(feed, output);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(suppressed).toEqual([true, true, true, true]);
  expect(setTimer.mock.results.map(({ value }) => value.hasRef())).toEqual([false]);
});
