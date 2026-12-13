export const maxConsoleInlineChars = 4_000;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /((?:\\?["'])?\bAuthorization(?:\\?["'])?\s*:\s*(?:\\?["'])?(?:Bearer|Basic|token)\s+)[^\s"',}\\]+/gi,
];

const REDACTED = '[REDACTED]';
const TRUNCATION_SUFFIX = '\n… [truncated]';

export function redactSecrets(text: string, knownSecrets?: readonly string[]): string {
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
  return result;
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
