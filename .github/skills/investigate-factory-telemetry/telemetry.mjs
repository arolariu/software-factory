#!/usr/bin/env node
// Reads what a Software Factory recorded, and never writes to it. SKILL.md beside this file explains the results.
import { closeSync, createReadStream, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const usage = `Usage: node telemetry.mjs <command> <data folder> [...]
  overview [from] [to]   what failed, stalled, restarted or was lost, and what was slow
  around <time> [secs]   every record near a moment, 5 seconds by default, without metrics
  trace <id>             one trace as a tree, by its ID or the start of it
  state                  problem codes that the database holds
  run <id>               one run's events, without their content
Times are UTC, such as 2026-12-25T11:38 or 2026-12-25T11:38:27Z.`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [command, folder, first, second] = process.argv.slice(2);
if (!command || !folder) fail(usage);
const data = resolve(folder);

const time = (text, fallback) => {
  if (text === undefined) return fallback;
  const ms = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(text) ? text : `${text}Z`);
  return Number.isNaN(ms) ? fail(`Not a time: ${text}\n${usage}`) : ms;
};
const clock = (ms) => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
const label = (record) => (record.signal === 'log' ? record.event : record.name);
const details = ({ attrs = {}, error }) =>
  [...Object.entries(attrs).map(([key, value]) => `${key}=${value}`), ...(error?.frames ? [`at ${error.frames.join(' < ')}`] : [])].join(' ');

/**
 * Opens the telemetry files, and returns them oldest first. A running server renames and deletes them, so this opens them all
 * before it reads one, newest first: a file that moves in between is then found twice, not missed.
 */
function files() {
  const telemetry = join(data, 'telemetry');
  const history = join(telemetry, 'history');
  const seen = new Set();
  const found = [];
  const add = (file) => {
    let handle;
    try {
      handle = openSync(file, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    // The first record has its own time and number, so it tells a file from others, also under a second name or as a copy.
    const start = Buffer.alloc(1_024);
    const id = start.toString('latin1', 0, readSync(handle, start, 0, start.length, 0));
    if (id === '' || seen.has(id)) return closeSync(handle);
    seen.add(id);
    found.unshift({ handle, written: fstatSync(handle).mtimeMs });
  };
  add(join(telemetry, 'otel.ndjson'));
  add(join(telemetry, 'otel.1.ndjson'));
  const kept = existsSync(history) ? readdirSync(history).filter((name) => name.endsWith('.ndjson')) : [];
  kept.sort().reverse().forEach((name) => add(join(history, name)));
  return found.length > 0 ? found : fail(`No telemetry in ${telemetry}.`);
}

async function* records(from = -Infinity) {
  const all = files();
  for (const [index, { handle }] of all.entries()) {
    // Everything before the window can be left out, but for the last file: it shows the usual pace before the window.
    if (all[index + 1]?.written < from) {
      closeSync(handle);
      continue;
    }
    for await (const line of createInterface({ input: createReadStream('', { fd: handle, start: 0 }), crlfDelay: Infinity })) {
      let record;
      try { record = JSON.parse(line); } catch { continue; } // The last line can be half written.
      const { type, code } = record.error ?? {};
      const attrs = { ...(type && { 'error.type': type }), ...(code && { 'error.code': code }), ...record.attrs };
      yield { ...record, attrs, at: Date.parse(record.ts) };
    }
  }
}

function top(map, count, print) {
  const rows = [...map.values()].sort((a, b) => b.count - a.count);
  rows.slice(0, count).forEach((row) => console.log(print(row)));
  if (rows.length > count) console.log(`  … and ${rows.length - count} more kinds`);
  if (rows.length === 0) console.log('  none');
}

async function overview(from, to) {
  const problems = new Map(), names = new Map(), slow = [], restarts = [], stalls = [];
  const counts = { trace: 0, metric: 0, log: 0 };
  let begin = Infinity, end = -Infinity, seq, lost = 0;
  const processes = [[]]; // The times of the metric rounds of each process, which can have its own interval.
  for await (const record of records(from)) {
    const previous = seq;
    seq = record.seq;
    const inside = record.at + (record.durationMs ?? 0) >= from && record.at <= to;
    // The numbers have no gaps in one process and begin again in the next one.
    if (previous !== undefined && seq < previous) {
      if (inside) restarts.push(record.at);
      processes.push([]);
    } else if (previous !== undefined && inside) lost += seq - previous - 1;
    if (record.source === 'server' && record.name === 'factory.process.uptime') processes.at(-1).push(record.at);
    if (!inside) continue;
    counts[record.signal] += 1;
    begin = Math.min(begin, record.at);
    end = Math.max(end, record.at + (record.durationMs ?? 0));
    if (record.signal === 'metric') continue;
    if (record.signal === 'log' ? record.level === 'error' || record.level === 'warn' : record.status === 'error') {
      const code = record.attrs?.['error.code'] ?? record.attrs?.['http.response.status_code'] ?? '';
      const table = record.attrs?.['db.table'] ?? '';
      const key = [record.level ?? 'trace', record.source, label(record), code, table].join(' ').replace(/ +/g, ' ').trim();
      // A trace is written when it ends, so the records aren't in the order of their times.
      const known = problems.get(key) ?? { key, count: 0, first: Infinity, last: -Infinity, trace: record.traceId };
      problems.set(key, { ...known, count: known.count + 1, first: Math.min(known.first, record.at), last: Math.max(known.last, record.at) });
    }
    if (record.signal === 'trace') {
      const known = names.get(record.name) ?? { name: record.name, count: 0, total: 0, max: 0 };
      names.set(record.name, { ...known, count: known.count + 1, total: known.total + record.durationMs, max: Math.max(known.max, record.durationMs) });
      if (slow.length < 15 || record.durationMs > slow.at(-1).durationMs) {
        slow.push(record);
        slow.sort((a, b) => b.durationMs - a.durationMs).splice(15);
      }
    }
  }
  if (begin === Infinity) fail('No records in that time.');
  for (const ticks of processes) {
    const gaps = ticks.slice(1).map((at, i) => ({ from: ticks[i], gap: at - ticks[i] }));
    // The usual gap, because a process that ends writes a last round early.
    const usual = gaps.map(({ gap }) => gap).sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
    for (const stall of gaps) {
      if (stall.gap > usual * 2.5 && stall.from + stall.gap >= from && stall.from <= to) stalls.push(stall);
    }
  }
  console.log(`From ${clock(begin)} to ${clock(end)} UTC: ${counts.trace} traces, ${counts.metric} metrics, ${counts.log} logs`);
  console.log(`Restarts: ${restarts.map(clock).join(', ') || 'none'}`);
  console.log(`Records lost: ${lost}`);
  console.log('\nServer stalled, because no metrics came:');
  stalls.sort((a, b) => b.gap - a.gap).slice(0, 10).forEach(({ from: at, gap }) => console.log(`  ${clock(at)}  ${(gap / 1_000).toFixed(1)} s`));
  if (stalls.length === 0) console.log('  none');
  console.log('\nProblems: count, first, last, kind, one trace');
  top(problems, 30, (row) => `  ${row.count}  ${clock(row.first)}  ${clock(row.last)}  ${row.key}  ${row.trace ?? 'no trace'}`);
  console.log('\nSlowest: start, duration, name, status, trace');
  slow.forEach((record) => console.log(`  ${clock(record.at)}  ${record.durationMs.toFixed(0)} ms  ${record.name}  ${record.status}  ${record.traceId}`));
  console.log('\nMost time in total: ms, count, longest, name');
  [...names.values()].sort((a, b) => b.total - a.total).slice(0, 12)
    .forEach((row) => console.log(`  ${row.total.toFixed(0)}  ${row.count}  ${row.max.toFixed(0)}  ${row.name}`));
}

const line = (record) => `${clock(record.at)}  ${record.source}  ${record.signal === 'log'
  ? `${record.level.toUpperCase()} ${record.event}` : `${record.name} ${record.durationMs.toFixed(1)} ms ${record.status}`}`;

async function around(center, seconds) {
  const found = [];
  // A trace has its start as its time, so one that began earlier can still have lasted into the window.
  for await (const record of records(center - seconds * 1_000)) {
    if (record.signal === 'metric' || record.at > center + seconds * 1_000) continue;
    if (record.at + (record.durationMs ?? 0) >= center - seconds * 1_000) found.push(record);
  }
  found.sort((a, b) => a.at - b.at || a.seq - b.seq);
  found.forEach((record) => console.log(`${line(record)}  ${record.traceId?.slice(0, 8) ?? 'no trace'}  ${details(record)}`));
  if (found.length === 0) console.log('No records in that time.');
}

async function showTrace(id) {
  const found = [];
  for await (const record of records()) if (record.signal !== 'metric' && record.traceId?.startsWith(id)) found.push(record);
  if (found.length === 0) fail(`No trace ${id}.`);
  const ids = new Set(found.map(({ traceId }) => traceId));
  if (ids.size > 1) fail(`Several traces begin like that:\n${[...ids].slice(0, 10).join('\n')}`);
  const spans = new Set(found.filter(({ signal }) => signal === 'trace').map(({ spanId }) => spanId));
  const under = Map.groupBy(found.sort((a, b) => a.at - b.at || a.seq - b.seq), (record) => {
    const parent = record.signal === 'log' ? record.spanId : record.parentSpanId;
    return spans.has(parent) ? parent : '';
  });
  const show = (parent, depth) => (under.get(parent) ?? []).forEach((record) => {
    console.log(`${'  '.repeat(depth)}${line(record)}  ${details(record)}`);
    if (record.signal === 'trace') show(record.spanId, depth + 1);
  });
  show('', 0);
}

/** A run that another device mirrored can have any text as its code, so this shows only what looks like one. */
const safeCode = (code) => (code === null ? '' : /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : '(not a code)');

/** The SDK and its tools choose these names, so this shows only what looks like one. */
const safeName = (name) => (name === null ? '' : /^[\w.:/-]{1,128}$/.test(name) ? name : '(not a name)');

async function open() {
  const { default: SQLite } = await import('better-sqlite3');
  const file = join(data, 'factory.sqlite');
  return existsSync(file) ? new SQLite(file, { readonly: true, fileMustExist: true }) : fail(`No database in ${data}.`);
}

async function state() {
  const db = await open();
  console.log(`Database v${db.pragma('user_version', { simple: true })}, ${db.pragma('quick_check', { simple: true })}`);
  console.log('Problem codes: count, latest, table.column, code');
  const columns = db.prepare("SELECT t.name AS tbl, c.name AS col FROM pragma_table_list t, pragma_table_info(t.name) c WHERE t.schema = 'main' AND t.type = 'table'").all();
  for (const [tbl, own] of Map.groupBy(columns, (row) => row.tbl)) {
    const names = own.map(({ col }) => col);
    const latest = ['updated_at', 'last_synced_at', 'last_schedule_error_at', 'created_at'].find((name) => names.includes(name));
    for (const col of names.filter((name) => /(?:problem|error|attention|reason)_code$|^problem$/.test(name))) {
      const rows = db.prepare(`SELECT "${col}" AS code, count(*) AS count, ${latest ? `max("${latest}")` : 'NULL'} AS at FROM "${tbl}" WHERE "${col}" IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`).all();
      rows.forEach(({ code, count, at }) => console.log(`  ${count}  ${at === null ? '-' : clock(at)}  ${tbl}.${col}  ${safeCode(code)}`));
    }
  }
  console.log('Unfinished runs and those that changed last:');
  db.prepare("SELECT id, state, updated_at AS at FROM runs ORDER BY state IN ('completed', 'rejected', 'stopped', 'failed'), updated_at DESC LIMIT 10").all()
    .forEach(({ id, state: now, at }) => console.log(`  ${clock(at)}  ${now}  ${id}`));
  db.close();
}

async function run(id) {
  const db = await open();
  const row = db.prepare('SELECT state, work_mode AS mode, attention_code AS code, attention_note IS NOT NULL AS note, created_at AS begun, updated_at AS changed FROM runs WHERE id = ?').get(id);
  if (!row) fail(`No run ${id}.`);
  console.log(`${row.state} ${safeCode(row.code)}${row.note ? ' (with a note)' : ''}, ${row.mode}, started ${clock(row.begun)}, changed ${clock(row.changed)}`);
  db.prepare('SELECT kind, state, problem_code AS code, attempts, updated_at AS at FROM run_effects WHERE run_id = ? ORDER BY rowid').all(id)
    .forEach((write) => console.log(`write  ${clock(write.at)}  ${write.kind} ${write.state} ${safeCode(write.code)} attempts=${write.attempts}`));
  const levels = ['', 'error', 'warn', 'info', 'debug', 'trace'];
  for (const event of db.prepare("SELECT seq, level, category, sdk_type AS type, status, payload_json ->> '$.toolName' AS tool, occurred_at AS at FROM run_activity_events WHERE run_id = ? ORDER BY seq").iterate(id)) {
    console.log(`${event.seq}  ${clock(event.at)}  ${levels[event.level]}  ${event.category}  ${safeName(event.type)} ${event.status} ${safeName(event.tool)}`);
  }
  db.close();
}

if (command === 'overview') await overview(time(first, -Infinity), time(second, Infinity));
else if (command === 'around' && first) await around(time(first), Number(second ?? 5) || fail(usage));
else if (command === 'trace' && first) await showTrace(first);
else if (command === 'state') await state();
else if (command === 'run' && first) await run(first);
else fail(usage);
