import {
  context,
  logs,
  metrics,
  SpanKind,
  trace,
  type Attributes,
  type Counter,
  type Histogram,
  type Meter,
  type Span,
} from '@opentelemetry/api';
import SQLite from 'better-sqlite3';
import {
  DB_TABLE_IDENTIFIER_PATTERN,
  DEFAULT_SLOW_QUERY_MS,
  SQLITE_CONFLICT_ACTIONS,
  SQLITE_TELEMETRY_SCOPE,
} from './constants.js';
import { recordSafeFailure } from './errors.js';
import { isTelemetrySuppressed } from './fastify.js';
import { logEvent } from './logger.js';
import { matchesSecretPattern } from './sanitize.js';

function isSqliteError(error: unknown): boolean {
  return (
    error instanceof SQLite.SqliteError ||
    (error instanceof Error && error.name === 'SqliteError')
  );
}

/** Logical SQLite database instance label emitted on `db.instance` telemetry attributes. */
export type DbInstance = 'factory' | 'vault';

/** Bounded SQL statement verb classification emitted on `db.operation` telemetry attributes. */
export type DbOperation = 'select' | 'insert' | 'update' | 'delete' | 'pragma' | 'other';
type InternalDbOperation = DbOperation | 'tx' | 'backup';

const instrumentedDatabases = new WeakSet<object>();

interface CachedDbInstruments {
  readonly isNoop: boolean;
  readonly queryCount: Counter;
  readonly queryDuration: Histogram;
  readonly queryErrors: Counter;
}

const meterInstruments = new WeakMap<Meter, CachedDbInstruments>();

function getDbInstruments(meter: Meter): CachedDbInstruments {
  let cached = meterInstruments.get(meter);
  if (cached === undefined) {
    const queryCount = meter.createCounter('factory.db.query.count');
    const queryDuration = meter.createHistogram('factory.db.query.duration', { unit: 's' });
    const queryErrors = meter.createCounter('factory.db.errors');
    const isNoop =
      meter.constructor.name === 'NoopMeter' || queryCount.constructor.name === 'NoopCounterMetric';
    cached = { isNoop, queryCount, queryDuration, queryErrors };
    meterInstruments.set(meter, cached);
  }
  return cached;
}

interface SqlToken {
  kind: 'word' | 'ident' | 'punct' | 'literal';
  raw: string;
  upper: string;
}

function tokenizeFirstStatement(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const len = sql.length;
  let i = 0;
  let depth = 0;

  while (i < len) {
    const ch = sql[i]!;

    if (ch <= ' ') {
      i += 1;
      continue;
    }

    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'") {
          i += 1;
          if (sql[i] === "'") {
            i += 1;
            continue;
          }
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'literal', raw: '', upper: '' });
      continue;
    }

    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      i += 1;
      const start = i;
      while (i < len && sql[i] !== close) i += 1;
      const raw = sql.slice(start, i);
      if (i < len) i += 1;
      tokens.push({ kind: 'ident', raw, upper: raw.toUpperCase() });
      continue;
    }

    if (ch === ';' && depth === 0) {
      if (tokens.length > 0) break;
      i += 1;
      continue;
    }

    if (ch === '(' || ch === ')' || ch === '.' || ch === ',') {
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
      tokens.push({ kind: 'punct', raw: ch, upper: ch });
      i += 1;
      continue;
    }

    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const start = i;
      i += 1;
      while (i < len) {
        const c = sql[i]!;
        if (
          (c >= 'A' && c <= 'Z') ||
          (c >= 'a' && c <= 'z') ||
          (c >= '0' && c <= '9') ||
          c === '_'
        ) {
          i += 1;
        } else {
          break;
        }
      }
      const raw = sql.slice(start, i);
      tokens.push({ kind: 'word', raw, upper: raw.toUpperCase() });
      continue;
    }

    i += 1;
  }

  return tokens;
}

function validateTableIdentifier(raw: string | undefined): string {
  if (!raw || !DB_TABLE_IDENTIFIER_PATTERN.test(raw) || matchesSecretPattern(raw)) {
    return 'unknown';
  }
  return raw;
}

function readTableAt(tokens: readonly SqlToken[], startIndex: number): string {
  const first = tokens[startIndex];
  if (!first || (first.kind !== 'word' && first.kind !== 'ident')) {
    return 'unknown';
  }
  if (tokens[startIndex + 1]?.kind === 'punct' && tokens[startIndex + 1]?.raw === '.') {
    const second = tokens[startIndex + 2];
    if (second && (second.kind === 'word' || second.kind === 'ident')) {
      return validateTableIdentifier(second.raw);
    }
    return 'unknown';
  }
  return validateTableIdentifier(first.raw);
}

function findMainVerbIndex(tokens: readonly SqlToken[]): number {
  const first = tokens[0];
  if (!first || first.kind !== 'word') return -1;
  if (first.upper !== 'WITH') return 0;

  let depth = 0;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'punct') {
      if (token.raw === '(') depth += 1;
      else if (token.raw === ')' && depth > 0) depth -= 1;
      continue;
    }
    if (
      depth === 0 &&
      token.kind === 'word' &&
      (token.upper === 'SELECT' ||
        token.upper === 'INSERT' ||
        token.upper === 'REPLACE' ||
        token.upper === 'UPDATE' ||
        token.upper === 'DELETE')
    ) {
      return i;
    }
  }
  return -1;
}

function findTopLevelKeyword(tokens: readonly SqlToken[], startIndex: number, keyword: string): number {
  let depth = 0;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'punct') {
      if (token.raw === '(') depth += 1;
      else if (token.raw === ')' && depth > 0) depth -= 1;
      continue;
    }
    if (depth === 0 && token.kind === 'word' && token.upper === keyword) {
      return i;
    }
  }
  return -1;
}

/** Extracts a low-cardinality `{ operation, table }` summary from the first SQL statement without reading string literals. */
export function parseSqlSummary(sql: string): { operation: DbOperation; table: string } {
  const tokens = tokenizeFirstStatement(sql);
  const verbIdx = findMainVerbIndex(tokens);
  if (verbIdx < 0) return { operation: 'other', table: 'unknown' };

  const verb = tokens[verbIdx]!.upper;

  if (verb === 'SELECT') {
    const fromIdx = findTopLevelKeyword(tokens, verbIdx + 1, 'FROM');
    const table = fromIdx >= 0 ? readTableAt(tokens, fromIdx + 1) : 'unknown';
    return { operation: 'select', table };
  }

  if (verb === 'INSERT') {
    let idx = verbIdx + 1;
    if (
      tokens[idx]?.kind === 'word' &&
      tokens[idx]?.upper === 'OR' &&
      tokens[idx + 1]?.kind === 'word' &&
      SQLITE_CONFLICT_ACTIONS.has(tokens[idx + 1]!.upper)
    ) {
      idx += 2;
    }
    if (tokens[idx]?.kind === 'word' && tokens[idx]?.upper === 'INTO') idx += 1;
    return { operation: 'insert', table: readTableAt(tokens, idx) };
  }

  if (verb === 'REPLACE') {
    let idx = verbIdx + 1;
    if (tokens[idx]?.kind === 'word' && tokens[idx]?.upper === 'INTO') idx += 1;
    return { operation: 'insert', table: readTableAt(tokens, idx) };
  }

  if (verb === 'UPDATE') {
    let idx = verbIdx + 1;
    if (
      tokens[idx]?.kind === 'word' &&
      tokens[idx]?.upper === 'OR' &&
      tokens[idx + 1]?.kind === 'word' &&
      SQLITE_CONFLICT_ACTIONS.has(tokens[idx + 1]!.upper)
    ) {
      idx += 2;
    }
    return { operation: 'update', table: readTableAt(tokens, idx) };
  }

  if (verb === 'DELETE') {
    let idx = verbIdx + 1;
    if (tokens[idx]?.kind === 'word' && tokens[idx]?.upper === 'FROM') idx += 1;
    return { operation: 'delete', table: readTableAt(tokens, idx) };
  }

  if (verb === 'PRAGMA') {
    return { operation: 'pragma', table: readTableAt(tokens, verbIdx + 1) };
  }

  if (verb === 'CREATE') {
    let idx = verbIdx + 1;
    if (
      tokens[idx]?.kind === 'word' &&
      (tokens[idx]!.upper === 'TEMP' ||
        tokens[idx]!.upper === 'TEMPORARY' ||
        tokens[idx]!.upper === 'UNIQUE')
    ) {
      idx += 1;
    }
    if (tokens[idx]?.kind === 'word' && tokens[idx]!.upper === 'TABLE') {
      idx += 1;
      if (
        tokens[idx]?.kind === 'word' &&
        tokens[idx]!.upper === 'IF' &&
        tokens[idx + 1]?.kind === 'word' &&
        tokens[idx + 1]!.upper === 'NOT' &&
        tokens[idx + 2]?.kind === 'word' &&
        tokens[idx + 2]!.upper === 'EXISTS'
      ) {
        idx += 3;
      }
      return { operation: 'other', table: readTableAt(tokens, idx) };
    }
    if (tokens[idx]?.kind === 'word' && tokens[idx]!.upper === 'INDEX') {
      const onIdx = findTopLevelKeyword(tokens, idx + 1, 'ON');
      return { operation: 'other', table: onIdx >= 0 ? readTableAt(tokens, onIdx + 1) : 'unknown' };
    }
    return { operation: 'other', table: 'unknown' };
  }

  if (verb === 'DROP') {
    let idx = verbIdx + 1;
    if (tokens[idx]?.kind === 'word' && tokens[idx]!.upper === 'TABLE') {
      idx += 1;
      if (
        tokens[idx]?.kind === 'word' &&
        tokens[idx]!.upper === 'IF' &&
        tokens[idx + 1]?.kind === 'word' &&
        tokens[idx + 1]!.upper === 'EXISTS'
      ) {
        idx += 2;
      }
      return { operation: 'other', table: readTableAt(tokens, idx) };
    }
    return { operation: 'other', table: 'unknown' };
  }

  if (verb === 'ALTER') {
    let idx = verbIdx + 1;
    if (tokens[idx]?.kind === 'word' && tokens[idx]!.upper === 'TABLE') {
      return { operation: 'other', table: readTableAt(tokens, idx + 1) };
    }
    return { operation: 'other', table: 'unknown' };
  }

  return { operation: 'other', table: 'unknown' };
}

/** Wraps a `better-sqlite3` database handle in an idempotent `Proxy` recording spans, metrics, and slow-query warnings. */
export function instrumentDatabase(
  db: SQLite.Database,
  instance: DbInstance,
  options?: { slowQueryMs?: number },
): SQLite.Database {
  if (instrumentedDatabases.has(db)) return db;
  const slowQueryMs = options?.slowQueryMs ?? DEFAULT_SLOW_QUERY_MS;

  function buildAttrs(operation: InternalDbOperation, table?: string): Attributes {
    return Object.freeze({
      'db.system': 'sqlite',
      'db.instance': instance,
      'db.operation': operation,
      ...(table !== undefined ? { 'db.table': table } : {}),
    });
  }

  function recordMetrics(
    instruments: CachedDbInstruments,
    attrs: Attributes,
    durationMs: number,
    errorCode?: string,
  ): void {
    if (instruments.isNoop) return;
    instruments.queryCount.add(1, attrs);
    instruments.queryDuration.record(durationMs / 1_000, attrs);
    if (errorCode !== undefined) {
      instruments.queryErrors.add(1, { ...attrs, 'error.code': errorCode });
    }
  }

  function recordSlowIfNeeded(
    span: Span,
    attrs: Attributes,
    durationMs: number,
  ): void {
    if (durationMs < slowQueryMs) return;
    span.setAttribute('db.slow', true);
    logEvent('warn', 'DB_SLOW_QUERY', {
      ...attrs,
      duration_ms: Math.round(durationMs * 100) / 100,
    });
  }

  function traceSync<T>(
    spanName: string,
    operation: InternalDbOperation,
    attrs: Attributes,
    work: () => T,
    onSuccess?: (span: Span, result: T) => void,
  ): T {
    if (isTelemetrySuppressed()) return work();
    const instruments = getDbInstruments(metrics.getMeter(SQLITE_TELEMETRY_SCOPE));
    const span = trace
      .getTracer(SQLITE_TELEMETRY_SCOPE)
      .startSpan(spanName, { kind: SpanKind.CLIENT, attributes: attrs });
    if (
      !span.isRecording() &&
      instruments.isNoop &&
      !logs.getLogger(SQLITE_TELEMETRY_SCOPE).enabled()
    ) {
      return work();
    }
    const spanCtx = trace.setSpan(context.active(), span);
    return context.with(spanCtx, () => {
      const start = performance.now();
      try {
        const result = work();
        onSuccess?.(span, result);
        const durationMs = performance.now() - start;
        recordSlowIfNeeded(span, attrs, durationMs);
        recordMetrics(instruments, attrs, durationMs);
        return result;
      } catch (error) {
        const durationMs = performance.now() - start;
        if (operation === 'tx' && !isSqliteError(error)) {
          recordMetrics(instruments, attrs, durationMs);
        } else {
          const info = recordSafeFailure(error, 'error', attrs);
          recordMetrics(instruments, attrs, durationMs, info.code);
        }
        throw error;
      } finally {
        span.end();
      }
    });
  }

  function wrapStatement<T extends SQLite.Statement>(
    stmt: T,
    summary: { operation: DbOperation; table: string },
  ): T {
    const spanName = `sqlite.${summary.operation}.${summary.table.toLowerCase()}`;
    const baseAttrs = buildAttrs(summary.operation, summary.table);
    const proxy = new Proxy(stmt, {
      get(target, prop, _receiver) {
        if (prop === 'get' || prop === 'all') {
          return (...params: unknown[]) =>
            traceSync(spanName, summary.operation, baseAttrs, () =>
              (target[prop] as (...args: unknown[]) => unknown)(...params),
            );
        }
        if (prop === 'run') {
          return (...params: unknown[]) =>
            traceSync(
              spanName,
              summary.operation,
              baseAttrs,
              () => target.run(...params),
              (span, result) => {
                span.setAttribute('db.rows_changed', Number(result.changes));
              },
            );
        }
        if (prop === 'iterate') {
          return function* (...params: unknown[]) {
            if (isTelemetrySuppressed()) {
              yield* target.iterate(...params);
              return;
            }
            const instruments = getDbInstruments(metrics.getMeter(SQLITE_TELEMETRY_SCOPE));
            const span = trace
              .getTracer(SQLITE_TELEMETRY_SCOPE)
              .startSpan(spanName, { kind: SpanKind.CLIENT, attributes: baseAttrs });
            if (
              !span.isRecording() &&
              instruments.isNoop &&
              !logs.getLogger(SQLITE_TELEMETRY_SCOPE).enabled()
            ) {
              yield* target.iterate(...params);
              return;
            }
            const spanCtx = trace.setSpan(context.active(), span);
            const start = performance.now();
            let failed = false;
            try {
              const inner = context.with(spanCtx, () => target.iterate(...params));
              for (const row of inner) {
                yield row;
              }
            } catch (error) {
              failed = true;
              const durationMs = performance.now() - start;
              const info = context.with(spanCtx, () => recordSafeFailure(error, 'error', baseAttrs));
              recordMetrics(instruments, baseAttrs, durationMs, info.code);
              throw error;
            } finally {
              if (!failed) {
                const durationMs = performance.now() - start;
                context.with(spanCtx, () =>
                  recordSlowIfNeeded(span, baseAttrs, durationMs),
                );
                recordMetrics(instruments, baseAttrs, durationMs);
              }
              span.end();
            }
          };
        }

        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const result = Reflect.apply(value as (...a: unknown[]) => unknown, target, args);
            return result === target ? proxy : result;
          };
        }
        return value;
      },
    });
    return proxy;
  }

  const txAttrs = buildAttrs('tx', undefined);
  const backupAttrs = buildAttrs('backup', undefined);

  function wrapTransactionVariant<F extends (...args: never[]) => unknown>(variant: F): F {
    return ((...args: Parameters<F>) =>
      traceSync('sqlite.transaction', 'tx', txAttrs, () => variant(...args))) as F;
  }

  const dbProxy = new Proxy(db, {
    get(target, prop, _receiver) {
      if (prop === 'prepare') {
        return (source: string) => {
          const summary = parseSqlSummary(source);
          const stmt = target.prepare(source);
          return wrapStatement(stmt, summary);
        };
      }

      if (prop === 'exec') {
        return (source: string) => {
          const summary = parseSqlSummary(source);
          const spanName = `sqlite.${summary.operation}.${summary.table.toLowerCase()}`;
          traceSync(spanName, summary.operation, buildAttrs(summary.operation, summary.table), () =>
            target.exec(source),
          );
          return dbProxy;
        };
      }

      if (prop === 'pragma') {
        return (source: string, pragmaOptions?: SQLite.PragmaOptions) => {
          const summary = parseSqlSummary(`PRAGMA ${source}`);
          const spanName = `sqlite.pragma.${summary.table.toLowerCase()}`;
          return traceSync(spanName, 'pragma', buildAttrs('pragma', summary.table), () =>
            target.pragma(source, pragmaOptions),
          );
        };
      }

      if (prop === 'transaction') {
        return <F extends (...args: never[]) => unknown>(fn: F) => {
          const rawTx = target.transaction(fn);
          const wrapped = wrapTransactionVariant(rawTx) as SQLite.Transaction<F>;
          wrapped.default = wrapTransactionVariant(rawTx.default);
          wrapped.deferred = wrapTransactionVariant(rawTx.deferred);
          wrapped.immediate = wrapTransactionVariant(rawTx.immediate);
          wrapped.exclusive = wrapTransactionVariant(rawTx.exclusive);
          return wrapped;
        };
      }

      if (prop === 'backup') {
        return (destinationFile: string, backupOptions?: SQLite.BackupOptions) => {
          if (isTelemetrySuppressed()) return target.backup(destinationFile, backupOptions);
          const instruments = getDbInstruments(metrics.getMeter(SQLITE_TELEMETRY_SCOPE));
          return trace.getTracer(SQLITE_TELEMETRY_SCOPE).startActiveSpan(
            'sqlite.backup',
            { kind: SpanKind.CLIENT, attributes: backupAttrs },
            async (span) => {
              const start = performance.now();
              try {
                const result = await target.backup(destinationFile, backupOptions);
                const durationMs = performance.now() - start;
                recordSlowIfNeeded(span, backupAttrs, durationMs);
                recordMetrics(instruments, backupAttrs, durationMs);
                return result;
              } catch (error) {
                const durationMs = performance.now() - start;
                const info = recordSafeFailure(error, 'error', backupAttrs);
                recordMetrics(instruments, backupAttrs, durationMs, info.code);
                throw error;
              } finally {
                span.end();
              }
            },
          );
        };
      }

      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const result = Reflect.apply(value as (...a: unknown[]) => unknown, target, args);
          return result === target ? dbProxy : result;
        };
      }
      return value;
    },
  });

  instrumentedDatabases.add(dbProxy);
  return dbProxy;
}
