import type { IPVersion } from 'node:net';

/** Cryptographic hash algorithm name passed to `node:crypto` for SHA-256 digests. */
export const SHA256_ALGORITHM = 'sha256';

/**
 * Global Unicode pattern matching invisible format characters, zero-width joiners/spaces,
 * bidirectional override/isolate controls, variation selectors, BOMs, and language tag code points.
 */
export const HIDDEN_CHARACTER_PATTERN =
  /[\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/**
 * Non-routable, private, loopback, link-local, CGNAT, documentation, benchmarking, multicast,
 * and reserved IPv4 CIDR ranges `[network, prefixLength]` blocked by the SSRF network guard.
 */
export const BLOCKED_IPV4_SUBNETS: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * Non-routable, loopback, IPv4-compatible/translated, NAT64, discard, Teredo, documentation,
 * 6to4, unique-local, link-local, site-local, and multicast IPv6 CIDR ranges blocked by the SSRF guard.
 */
export const BLOCKED_IPV6_SUBNETS: readonly (readonly [string, number])[] = [
  ['::', 128],
  ['::1', 128],
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

/** Combined IPv4 and IPv6 SSRF blocklist subnets indexed by `node:net` {@link IPVersion}. */
export const BLOCKED_IP_SUBNETS: Readonly<Record<IPVersion, readonly (readonly [string, number])[]>> = {
  ipv4: BLOCKED_IPV4_SUBNETS,
  ipv6: BLOCKED_IPV6_SUBNETS,
};

/** Only URL scheme permitted for outbound remote MCP connections. */
export const GUARDED_HTTPS_PROTOCOL = 'https:';

/** Little-endian `PK\x03\x04` local file header signature in ZIP archives. */
export const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

/** Little-endian `PK\x01\x02` central directory file header signature in ZIP archives. */
export const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;

/** Little-endian `PK\x05\x06` end-of-central-directory signature in ZIP archives. */
export const ZIP_EOCD_SIGNATURE = 0x06054b50;

/** Minimum byte length of an empty valid ZIP archive (22-byte EOCD record). */
export const ZIP_MIN_ARCHIVE_BYTES = 22;

/** Maximum backward scan window (`22 + 65535` comment bytes) when locating the ZIP EOCD record. */
export const ZIP_MAX_EOCD_SEARCH_BYTES = 65_557;

/** Maximum `/` path segment depth allowed for an extracted ZIP entry. */
export const ZIP_MAX_PATH_SEGMENTS = 16;

/** ZIP general-purpose bit 11 flag indicating UTF-8 filename and comment encoding. */
export const ZIP_UTF8_FLAG = 0x0800;

/** ZIP general-purpose bit 0 flag indicating traditional or strong entry encryption (rejected). */
export const ZIP_ENCRYPTED_FLAG = 0x0001;

/** ZIP general-purpose bit 3 flag indicating a trailing data descriptor after compressed bytes. */
export const ZIP_DATA_DESCRIPTOR_FLAG = 0x0008;

/** ZIP compression method `0` (`STORE`, uncompressed). */
export const ZIP_STORE_METHOD = 0;

/** ZIP compression method `8` (`DEFLATE`, RFC 1951). */
export const ZIP_DEFLATE_METHOD = 8;

/**Deterministic zlib compression level used when writing canonical ZIP archives. */
export const ZIP_DEFLATE_LEVEL = 6;

/** Canonical plugin directory names that must never be stripped as a synthetic wrapper folder on ZIP import. */
export const RESERVED_PLUGIN_ROOT_SEGMENTS = new Set(['com.github.copilot', 'skills', 'scripts', 'docs']);

/** Default maximum compressed ZIP archive size in bytes (`10 MiB`). */
export const DEFAULT_ZIP_ARCHIVE_BYTES = 10_485_760;

/** Default maximum regular file count allowed inside an imported ZIP archive. */
export const DEFAULT_ZIP_MAX_FILES = 500;

/** Default maximum uncompressed byte size for any single file inside a ZIP archive (`5 MiB`). */
export const DEFAULT_ZIP_MAX_FILE_BYTES = 5_242_880;

/** Default maximum cumulative uncompressed byte size across all files in a ZIP archive (`25 MiB`). */
export const DEFAULT_ZIP_MAX_UNPACKED_BYTES = 26_214_400;

/** Default maximum UTF-8 byte length for a normalized relative entry path inside a ZIP archive. */
export const DEFAULT_ZIP_MAX_PATH_BYTES = 200;

/** Anchored pattern validating `<untrusted-data source="...">` provenance attribute names (`1..40` lowercase/hyphen chars). */
export const UNTRUSTED_DATA_SOURCE_PATTERN = /^[a-z-]{1,40}$/;

/** Zero-width space inserted to neutralize GitHub `@`-mentions and HTML character references without visibly altering text. */
export const ZERO_WIDTH_SPACE = '\u200b';

/** Matches `&` starting numeric or named HTML character references (excluding already-escaped `&lt;!--`). */
export const GITHUB_CHAR_REF_AMPERSAND_PATTERN = /&(?!lt;!--)(?=#|[A-Za-z][A-Za-z0-9]*;)/g;

/** Matches HTML comment openers (`<!--`) so untrusted text cannot forge hidden reconciliation markers. */
export const HTML_COMMENT_OPEN_PATTERN = /<!--/g;

/** Matches `@` not already followed by {@link ZERO_WIDTH_SPACE} to prevent unintended GitHub mentions. */
export const BARE_AT_MENTION_PATTERN = /@(?!\u200b)/g;

/** Matches `<`, `@`, and `&` inside serialized JSON so untrusted values cannot break fences or trigger mentions. */
export const JSON_UNTRUSTED_ESCAPE_PATTERN = /[<@&]/g;

/** Case-insensitive pattern matching `</untrusted-data` closing tags inside untrusted payloads. */
export const UNTRUSTED_CLOSING_TAG_PATTERN = /<\/untrusted-data/gi;

/** Default maximum inline character length for console and activity excerpt strings. */
export const MAX_CONSOLE_INLINE_CHARS = 4_000;

/** Maximum serialized JSON character length allowed for `run_activity_events.payload_json`. */
export const MAX_ACTIVITY_PAYLOAD_JSON_CHARS = 16_000;

/** Maximum character length for sanitized `run_activity_events.title` strings. */
export const MAX_ACTIVITY_TITLE_CHARS = 300;

/** Minimum known-secret length eligible for literal substring redaction. */
export const MIN_KNOWN_SECRET_LENGTH = 8;

/** Minimum base64-encoded secret length eligible for substring redaction. */
export const MIN_KNOWN_SECRET_BASE64_LENGTH = 12;

/** Minimum character ceiling accepted by `truncateConsoleText`. */
export const MIN_CONSOLE_TRUNCATE_CHARS = 16;

/** Minimum JSON character ceiling accepted by `fitActivityPayload`. */
export const MIN_ACTIVITY_PAYLOAD_JSON_CHARS = 64;

/** Maximum object/array recursion depth traversed when sanitizing activity payloads. */
export const MAX_ACTIVITY_SANITIZE_DEPTH = 12;

/** Redaction placeholder substituted for secrets and credentials in activity text and payloads. */
export const ACTIVITY_REDACTED_PLACEHOLDER = '[REDACTED]';

/** Truncation suffix appended when console or activity text exceeds its character budget. */
export const ACTIVITY_TRUNCATION_SUFFIX = '\n… [truncated]';

/** Regexes matching PEM private keys, GitHub tokens, JWTs, and `Authorization` header credentials. */
export const ACTIVITY_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /((?:\\?["'])?\bAuthorization(?:\\?["'])?\s*:\s*(?:\\?["'])?(?:Bearer|Basic|token)\s+)[^\s"',}\\]+/gi,
];

/** Matches `user:password@` credentials embedded in URL userinfo components. */
export const URL_USERINFO_SECRET_PATTERN =
  /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s@:?#]+:)([^/\s@]+)(@)/gi;

/** Matches sensitive HTTP credential and cookie headers in free-form text. */
export const HEADER_CREDENTIAL_PATTERN =
  /((?:\\?["'])?\b(?:x-api-key|api-key|x-auth-token|x-access-token|proxy-authorization|set-cookie|cookie)(?:\\?["'])?\s*:\s*(?:\\?["'])?)(\[REDACTED\]|[^\r\n"',}\\]+)/gi;

/** Matches shell environment assignments carrying API keys, passwords, tokens, or secrets. */
export const ENV_ASSIGNMENT_CREDENTIAL_PATTERN =
  /((?:^|[\s;,({])(?:export\s+)?(?:[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|secret(?:[_-]?key)?|password|passwd|passphrase|private[_-]?key|token|signing[_-]?key|credentials?))\s*=\s*)(?:(")((?:\\.|[^"\\])*)(")|(')((?:\\.|[^'\\])*)(')|(\[REDACTED\]|[^\s"'`,;)}\]\\]+))/gim;

/** Matches sensitive query-string parameters (`token`, `access_token`, `api_key`, `secret`, `sig`, etc.) in URLs. */
export const URL_QUERY_SECRET_PATTERN =
  /([?&](?:token|access_token|refresh_token|oauth_token|auth_token|id_token|client_secret|key|api_key|apikey|secret|password|passwd|passphrase|private_key|sig|signature|auth|credential)=)(\[REDACTED\]|[^&#\s"'`)}\]>\\,;]+)/gi;

/** Normalized (lowercase, separator-stripped) SDK and OAuth payload keys dropped outright from activity JSON. */
export const DISALLOWED_ACTIVITY_PAYLOAD_KEYS = new Set([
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

/** Normalized object/Map keys whose scalar or nested values are replaced with `[REDACTED]`. */
export const ACTIVITY_CREDENTIAL_VALUE_KEYS = new Set([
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

/** Matches inline JSON string properties carrying credentials inside mixed or truncated log text. */
export const INLINE_JSON_CREDENTIAL_PATTERN =
  /((?:\\?")(?:[a-z0-9_-]{0,64}(?:password|passwd|passphrase|secret|secret[_-]?key|api[_-]?key|private[_-]?key|token)|pwd|signing[_-]?key|client[_-]?assertion|credentials?|set[_-]?cookie|cookie|authorization)(?:\\?")\s*:\s*(?:\\?"))((?:\\.|[^"\\])*)((?:\\?"))/gi;

/** Object property names blocked to prevent prototype pollution during payload sanitization. */
export const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
