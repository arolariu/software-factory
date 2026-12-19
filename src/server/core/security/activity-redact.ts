import {
  ACTIVITY_CREDENTIAL_VALUE_KEYS,
  ACTIVITY_REDACTED_PLACEHOLDER,
  ACTIVITY_SECRET_PATTERNS,
  ACTIVITY_TRUNCATION_SUFFIX,
  DISALLOWED_ACTIVITY_PAYLOAD_KEYS,
  ENV_ASSIGNMENT_CREDENTIAL_PATTERN,
  HEADER_CREDENTIAL_PATTERN,
  INLINE_JSON_CREDENTIAL_PATTERN,
  MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
  MAX_ACTIVITY_SANITIZE_DEPTH,
  MAX_ACTIVITY_TITLE_CHARS,
  MAX_CONSOLE_INLINE_CHARS,
  MIN_ACTIVITY_PAYLOAD_JSON_CHARS,
  MIN_CONSOLE_TRUNCATE_CHARS,
  MIN_KNOWN_SECRET_BASE64_LENGTH,
  MIN_KNOWN_SECRET_LENGTH,
  PROTOTYPE_POLLUTION_KEYS,
  URL_QUERY_SECRET_PATTERN,
  URL_USERINFO_SECRET_PATTERN,
} from './constants.js';
import { sha256Hex } from './digest.js';

export { MAX_ACTIVITY_PAYLOAD_JSON_CHARS, MAX_ACTIVITY_TITLE_CHARS, MAX_CONSOLE_INLINE_CHARS };
/** Backward-compatible alias for {@link MAX_CONSOLE_INLINE_CHARS}. */
export const maxConsoleInlineChars = MAX_CONSOLE_INLINE_CHARS;

/** Source metadata identifying an engine lifecycle activity entry for deterministic deduplication. */
export interface LifecycleActivitySource {
  occurredAt: number;
  kind: string;
  pieceId: string | null;
  label: string;
}

/** Maps a legacy or engine lifecycle activity `kind` to its canonical `engine.*` SDK event type. */
export function lifecycleActivitySdkType(kind: string): string {
  return kind === 'state' ? 'engine.state_changed' : `engine.${kind}`;
}

/** Computes the canonical `lifecycle:<sha256>` deduplication source version for an activity entry. */
export function lifecycleActivitySourceVersion(
  item: LifecycleActivitySource,
  occurrence = 0,
): string {
  const digest = sha256Hex(
    `${item.occurredAt}\0${item.kind}\0${item.pieceId ?? ''}\0${item.label}\0${occurrence}`,
  );
  return `lifecycle:${digest}`;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function isDisallowedPayloadKey(key: string): boolean {
  if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
  return DISALLOWED_ACTIVITY_PAYLOAD_KEYS.has(normalizeKey(key));
}

function isCredentialValueKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (ACTIVITY_CREDENTIAL_VALUE_KEYS.has(normalized)) return true;
  if (normalized.endsWith('password') || normalized.endsWith('passwd') || normalized.endsWith('passphrase')) {
    return true;
  }
  return (
    normalized.endsWith('secret') ||
    normalized.endsWith('secretkey') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('privatekey') ||
    normalized.endsWith('token')
  );
}

/** Redacts sensitive URL query parameter values (`token`, `access_token`, `api_key`, `sig`, etc.) in `text`. */
export function redactUrlQuerySecrets(text: string): string {
  return text.replace(URL_QUERY_SECRET_PATTERN, `$1${ACTIVITY_REDACTED_PLACEHOLDER}`);
}

function redactInlineJsonCredentials(text: string): string {
  return text.replace(INLINE_JSON_CREDENTIAL_PATTERN, `$1${ACTIVITY_REDACTED_PLACEHOLDER}$3`);
}

function redactFreeFormCredentials(text: string): string {
  return text
    .replace(URL_USERINFO_SECRET_PATTERN, `$1${ACTIVITY_REDACTED_PLACEHOLDER}$3`)
    .replace(HEADER_CREDENTIAL_PATTERN, `$1${ACTIVITY_REDACTED_PLACEHOLDER}`)
    .replace(
      ENV_ASSIGNMENT_CREDENTIAL_PATTERN,
      (
        _match,
        prefix: string,
        dqOpen?: string,
        _dqVal?: string,
        dqClose?: string,
        sqOpen?: string,
        _sqVal?: string,
        sqClose?: string,
      ) => {
        if (dqOpen && dqClose) return `${prefix}${dqOpen}${ACTIVITY_REDACTED_PLACEHOLDER}${dqClose}`;
        if (sqOpen && sqClose) return `${prefix}${sqOpen}${ACTIVITY_REDACTED_PLACEHOLDER}${sqClose}`;
        return `${prefix}${ACTIVITY_REDACTED_PLACEHOLDER}`;
      },
    );
}

function redactRawString(text: string, knownSecrets?: readonly string[]): string {
  let result = text;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (secret.length < MIN_KNOWN_SECRET_LENGTH) continue;
      if (result.includes(secret)) {
        result = result.replaceAll(secret, ACTIVITY_REDACTED_PLACEHOLDER);
      }
      const b64 = Buffer.from(secret, 'utf8').toString('base64');
      if (b64.length >= MIN_KNOWN_SECRET_BASE64_LENGTH && result.includes(b64)) {
        result = result.replaceAll(b64, ACTIVITY_REDACTED_PLACEHOLDER);
      }
    }
  }
  result = result
    .replace(ACTIVITY_SECRET_PATTERNS[0]!, ACTIVITY_REDACTED_PLACEHOLDER)
    .replace(ACTIVITY_SECRET_PATTERNS[1]!, ACTIVITY_REDACTED_PLACEHOLDER)
    .replace(ACTIVITY_SECRET_PATTERNS[2]!, ACTIVITY_REDACTED_PLACEHOLDER)
    .replace(ACTIVITY_SECRET_PATTERNS[3]!, `$1${ACTIVITY_REDACTED_PLACEHOLDER}`);
  return redactFreeFormCredentials(redactInlineJsonCredentials(redactUrlQuerySecrets(result)));
}

function parseJsonContainer(text: string): object | null {
  const trimmed = text.trim();
  if (
    trimmed.length < 2 ||
    !((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function sanitizeJsonEncodedString(
  text: string,
  seen: Set<object>,
  depth: number,
  knownSecrets?: readonly string[],
): string | null {
  if (depth >= MAX_ACTIVITY_SANITIZE_DEPTH) return null;
  const parsed = parseJsonContainer(text);
  return parsed && JSON.stringify(sanitizeValue(parsed, seen, depth + 1, knownSecrets));
}

/** Check JSON data and embedded examples without treating JSON reformatting as redaction. */
export function containsSecrets(value: unknown, knownSecrets?: readonly string[]): boolean {
  function check(item: unknown, depth: number): boolean {
    if (typeof item === 'string') {
      if (redactRawString(item, knownSecrets) !== item) return true;
      item = parseJsonContainer(item);
    }
    if (item === null || typeof item !== 'object') return false;
    if (depth >= MAX_ACTIVITY_SANITIZE_DEPTH) return true;
    return Object.entries(item).some(([key, entry]) => {
      const normalized = normalizeKey(key);
      const headerMap = normalized === 'headers' && entry !== null && typeof entry === 'object' && !Array.isArray(entry);
      return (!headerMap && isDisallowedPayloadKey(key)) || normalized === 'proxyauthorization' ||
        isCredentialValueKey(key) || redactRawString(key, knownSecrets) !== key || check(entry, depth + 1);
    });
  }
  return check(value, 0);
}

/** Redacts secrets, credentials, and JSON-encoded credential fields across structured or free-form `text`. */
export function redactSecrets(text: string, knownSecrets?: readonly string[]): string {
  const parsedJson = sanitizeJsonEncodedString(text, new Set<object>(), 0, knownSecrets);
  if (parsedJson !== null) return parsedJson;
  return redactRawString(text, knownSecrets);
}

/** Truncates `text` to `maxChars` (`>= 16`), appending a truncation marker and recording `originalChars`. */
export function truncateConsoleText(
  text: string,
  maxChars: number = MAX_CONSOLE_INLINE_CHARS,
): { text: string; truncated: boolean; originalChars?: number } {
  const limit = Math.max(MIN_CONSOLE_TRUNCATE_CHARS, maxChars);
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  const keep = Math.max(1, limit - ACTIVITY_TRUNCATION_SUFFIX.length);
  return {
    text: `${text.slice(0, keep)}${ACTIVITY_TRUNCATION_SUFFIX}`,
    truncated: true,
    originalChars: text.length,
  };
}

/** Redacts secrets from `text` before truncating to `options.maxChars` so truncation never splits a secret pattern. */
export function redactAndTruncate(
  text: string,
  options?: { maxChars?: number; knownSecrets?: readonly string[] },
): { text: string; truncated: boolean; originalChars?: number } {
  const redacted = redactSecrets(text, options?.knownSecrets);
  return truncateConsoleText(redacted, options?.maxChars);
}

function isSkippedPropertyValue(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function sanitizeValue(
  value: unknown,
  seen: Set<object>,
  depth: number,
  knownSecrets?: readonly string[],
): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const parsedJson = sanitizeJsonEncodedString(value, seen, depth, knownSecrets);
    if (parsedJson !== null) return parsedJson;
    return redactRawString(value, knownSecrets);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof RegExp || value instanceof URL) {
    return redactSecrets(value.toString(), knownSecrets);
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSecrets(value.message, knownSecrets),
    };
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[binary ${value.byteLength}B]`;
  }

  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_ACTIVITY_SANITIZE_DEPTH) return '[MaxDepth]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen, depth + 1, knownSecrets));
    }
    if (value instanceof Set) {
      const items: unknown[] = [];
      for (const item of value) {
        items.push(sanitizeValue(item, seen, depth + 1, knownSecrets));
      }
      return items;
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) {
        const key = String(k);
        if (isDisallowedPayloadKey(key) || isSkippedPropertyValue(v)) continue;
        const safeKey = redactSecrets(key, knownSecrets);
        if (isDisallowedPayloadKey(safeKey)) continue;
        out[safeKey] =
          isCredentialValueKey(key) || isCredentialValueKey(safeKey)
            ? ACTIVITY_REDACTED_PLACEHOLDER
            : sanitizeValue(v, seen, depth + 1, knownSecrets);
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (isDisallowedPayloadKey(key) || isSkippedPropertyValue(entry)) continue;
      const safeKey = redactSecrets(key, knownSecrets);
      if (isDisallowedPayloadKey(safeKey)) continue;
      out[safeKey] =
        isCredentialValueKey(key) || isCredentialValueKey(safeKey)
          ? ACTIVITY_REDACTED_PLACEHOLDER
          : sanitizeValue(entry, seen, depth + 1, knownSecrets);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function shrinkFieldToFit(
  payload: Record<string, unknown>,
  key: string,
  maxJsonChars: number,
): void {
  const value = payload[key];
  if (typeof value !== 'string') return;
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    payload[key] = `${value.slice(0, mid)}${ACTIVITY_TRUNCATION_SUFFIX}`;
    if (JSON.stringify(payload).length <= maxJsonChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  payload[key] = lo === 0 ? ACTIVITY_TRUNCATION_SUFFIX : `${value.slice(0, lo)}${ACTIVITY_TRUNCATION_SUFFIX}`;
}

/**
 * Deep-redacts secrets, strips disallowed SDK/prototype keys, and bounds serialized `JSON.stringify(payload).length`
 * to at most `maxJsonChars` even when control characters expand under JSON escaping.
 */
export function fitActivityPayload(
  payload: Record<string, unknown>,
  maxJsonChars: number = MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
  knownSecrets?: readonly string[],
): Record<string, unknown> {
  const limit = Math.max(MIN_ACTIVITY_PAYLOAD_JSON_CHARS, maxJsonChars);
  const sanitized = sanitizeValue(payload, new Set<object>(), 0, knownSecrets) as Record<
    string,
    unknown
  >;
  if (JSON.stringify(sanitized).length <= limit) return sanitized;

  const bounded: Record<string, unknown> = { ...sanitized, truncated: true };
  if (typeof bounded['detail'] === 'string') {
    if (bounded['originalChars'] === undefined) {
      bounded['originalChars'] = bounded['detail'].length;
    }
    shrinkFieldToFit(bounded, 'detail', limit);
  }
  if (JSON.stringify(bounded).length > limit) {
    delete bounded['detail'];
  }
  if (JSON.stringify(bounded).length > limit) {
    const droppable = Object.keys(bounded)
      .filter((key) => key !== 'truncated' && key !== 'originalChars' && key !== 'summary')
      .map((key) => ({ key, size: JSON.stringify(bounded[key]).length }))
      .sort((a, b) => b.size - a.size);

    for (const { key } of droppable) {
      if (typeof bounded[key] === 'string') {
        shrinkFieldToFit(bounded, key, limit);
        if (JSON.stringify(bounded).length <= limit) break;
      }
      delete bounded[key];
      if (JSON.stringify(bounded).length <= limit) break;
    }
  }
  if (JSON.stringify(bounded).length > limit) {
    shrinkFieldToFit(bounded, 'summary', limit);
  }
  if (JSON.stringify(bounded).length > limit) {
    return { truncated: true };
  }
  return bounded;
}
