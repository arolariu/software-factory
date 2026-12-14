export const maxConsoleInlineChars = 4_000;
export const MAX_ACTIVITY_PAYLOAD_JSON_CHARS = 16_000;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /((?:\\?["'])?\bAuthorization(?:\\?["'])?\s*:\s*(?:\\?["'])?(?:Bearer|Basic|token)\s+)[^\s"',}\\]+/gi,
];

const URL_USERINFO_SECRET_PATTERN =
  /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s@:?#]+:)([^/\s@]+)(@)/gi;

const HEADER_CREDENTIAL_PATTERN =
  /((?:\\?["'])?\b(?:x-api-key|api-key|x-auth-token|x-access-token|proxy-authorization|set-cookie|cookie)(?:\\?["'])?\s*:\s*(?:\\?["'])?)(\[REDACTED\]|[^\r\n"',}\\]+)/gi;

const ENV_ASSIGNMENT_CREDENTIAL_PATTERN =
  /((?:^|[\s;,({])(?:export\s+)?(?:[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|secret(?:[_-]?key)?|password|passwd|passphrase|private[_-]?key|token|signing[_-]?key|credentials?))\s*=\s*)(?:(")((?:\\.|[^"\\])*)(")|(')((?:\\.|[^'\\])*)(')|(\[REDACTED\]|[^\s"'`,;)}\]\\]+))/gim;

const URL_QUERY_SECRET_PATTERN =
  /([?&](?:token|access_token|refresh_token|oauth_token|auth_token|id_token|client_secret|key|api_key|apikey|secret|password|passwd|passphrase|private_key|sig|signature|auth|credential)=)(\[REDACTED\]|[^&#\s"'`)}\]>\\,;]+)/gi;

const DISALLOWED_PAYLOAD_KEYS = new Set([
  'encryptedcontent',
  'reasoningopaque',
  'authorization',
  'headers',
  'oauthtoken',
  'accesstoken',
  'refreshtoken',
  'clientsecret',
  'oauth',
]);

const CREDENTIAL_VALUE_KEYS = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'secretkey',
  'apikey',
  'xapikey',
  'token',
  'authtoken',
  'bearertoken',
  'idtoken',
  'sessiontoken',
  'privatekey',
  'credential',
  'credentials',
  'cookie',
  'setcookie',
  'webhooksecret',
  'signingkey',
  'clientassertion',
  'authheader',
]);

const INLINE_JSON_CREDENTIAL_PATTERN =
  /((?:\\?")(?:[a-z0-9_-]{0,64}(?:password|passwd|passphrase|secret|secret[_-]?key|api[_-]?key|private[_-]?key|token)|pwd|signing[_-]?key|client[_-]?assertion|credentials?|set[_-]?cookie|cookie|authorization)(?:\\?")\s*:\s*(?:\\?"))((?:\\.|[^"\\])*)((?:\\?"))/gi;

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function isDisallowedPayloadKey(key: string): boolean {
  if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
  return DISALLOWED_PAYLOAD_KEYS.has(normalizeKey(key));
}

function isCredentialValueKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (CREDENTIAL_VALUE_KEYS.has(normalized)) return true;
  if (normalized.endsWith('password') || normalized.endsWith('passwd') || normalized.endsWith('passphrase')) {
    return true;
  }
  if (
    normalized.endsWith('secret') ||
    normalized.endsWith('secretkey') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('privatekey') ||
    normalized.endsWith('token')
  ) {
    return true;
  }
  return false;
}

const REDACTED = '[REDACTED]';
const TRUNCATION_SUFFIX = '\n… [truncated]';
const MAX_SANITIZE_DEPTH = 12;

export function redactUrlQuerySecrets(text: string): string {
  return text.replace(URL_QUERY_SECRET_PATTERN, `$1${REDACTED}`);
}

function redactInlineJsonCredentials(text: string): string {
  return text.replace(INLINE_JSON_CREDENTIAL_PATTERN, `$1${REDACTED}$3`);
}

function redactFreeFormCredentials(text: string): string {
  return text
    .replace(URL_USERINFO_SECRET_PATTERN, `$1${REDACTED}$3`)
    .replace(HEADER_CREDENTIAL_PATTERN, `$1${REDACTED}`)
    .replace(
      ENV_ASSIGNMENT_CREDENTIAL_PATTERN,
      (_match, prefix: string, dqOpen?: string, _dqVal?: string, dqClose?: string, sqOpen?: string, _sqVal?: string, sqClose?: string) => {
        if (dqOpen && dqClose) return `${prefix}${dqOpen}${REDACTED}${dqClose}`;
        if (sqOpen && sqClose) return `${prefix}${sqOpen}${REDACTED}${sqClose}`;
        return `${prefix}${REDACTED}`;
      },
    );
}

function redactRawString(text: string, knownSecrets?: readonly string[]): string {
  let result = text;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (secret.length < 8) continue;
      if (result.includes(secret)) {
        result = result.replaceAll(secret, REDACTED);
      }
      const b64 = Buffer.from(secret, 'utf8').toString('base64');
      if (b64.length >= 12 && result.includes(b64)) {
        result = result.replaceAll(b64, REDACTED);
      }
    }
  }
  result = result
    .replace(SECRET_PATTERNS[0]!, REDACTED)
    .replace(SECRET_PATTERNS[1]!, REDACTED)
    .replace(SECRET_PATTERNS[2]!, REDACTED)
    .replace(SECRET_PATTERNS[3]!, `$1${REDACTED}`);
  return redactFreeFormCredentials(redactInlineJsonCredentials(redactUrlQuerySecrets(result)));
}

function sanitizeJsonEncodedString(
  text: string,
  seen: Set<object>,
  depth: number,
  knownSecrets?: readonly string[],
): string | null {
  if (depth >= MAX_SANITIZE_DEPTH) return null;
  const trimmed = text.trim();
  if (
    trimmed.length < 2 ||
    !((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object') {
      const sanitized = sanitizeValue(parsed, seen, depth + 1, knownSecrets);
      return JSON.stringify(sanitized);
    }
  } catch {
    // Not valid JSON; fall through to inline regex redaction.
  }
  return null;
}

export function redactSecrets(text: string, knownSecrets?: readonly string[]): string {
  const parsedJson = sanitizeJsonEncodedString(text, new Set<object>(), 0, knownSecrets);
  if (parsedJson !== null) return parsedJson;
  return redactRawString(text, knownSecrets);
}

export function truncateConsoleText(
  text: string,
  maxChars: number = maxConsoleInlineChars,
): { text: string; truncated: boolean; originalChars?: number } {
  const limit = Math.max(16, maxChars);
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  const keep = Math.max(1, limit - TRUNCATION_SUFFIX.length);
  return {
    text: `${text.slice(0, keep)}${TRUNCATION_SUFFIX}`,
    truncated: true,
    originalChars: text.length,
  };
}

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
  if (value instanceof RegExp) {
    return redactSecrets(value.toString(), knownSecrets);
  }
  if (value instanceof URL) {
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
  if (depth >= MAX_SANITIZE_DEPTH) return '[MaxDepth]';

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
            ? REDACTED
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
          ? REDACTED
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
    payload[key] = `${value.slice(0, mid)}${TRUNCATION_SUFFIX}`;
    if (JSON.stringify(payload).length <= maxJsonChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  payload[key] = lo === 0 ? TRUNCATION_SUFFIX : `${value.slice(0, lo)}${TRUNCATION_SUFFIX}`;
}

// Guarantees serialized payload_json always satisfies length(payload_json) <= maxJsonChars
// even when fields contain NUL/control characters that expand 6x under JSON escaping,
// while deep-redacting all string values and stripping disallowed SDK fields.
export function fitActivityPayload(
  payload: Record<string, unknown>,
  maxJsonChars: number = MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
  knownSecrets?: readonly string[],
): Record<string, unknown> {
  const limit = Math.max(64, maxJsonChars);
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
