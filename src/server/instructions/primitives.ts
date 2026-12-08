import Type, { type TSchema } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../shared/api/schemas.js';

const sourceName = /^[a-z-]{1,40}$/;
const maxDiagnosticMessageChars = 240;
const markdownFenceOpen = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const markdownFenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const markdownHeading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const propertyNamesSubschema = /(?<!\/properties)\/propertyNames(?:\/|$)/;
const repoRelativePathPattern =
  '^(?![\\s\\S]*[\\\\\\x00-\\x1f\\x7f])(?!\\s*/)(?!\\s*[A-Za-z]:)(?![\\s\\S]*(?:^|/)\\s*\\.{1,2}\\s*(?:/|$))(?=[\\s\\S]*\\S)[\\s\\S]+$';

export const nonBlankString = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
export const pieceIdSchema = Type.String({ pattern: '^[a-z][a-z0-9-]{0,31}$' });
export const shaSchema = Type.String({ pattern: '^[0-9a-f]{40}$' });
export const repoRelativePathSchema = Type.String({ minLength: 1, maxLength: 300, pattern: repoRelativePathPattern });
export const severitySchema = Type.Enum(['high', 'medium', 'low']);
export const findingSchema = strictObject({
  severity: severitySchema,
  criterionIndex: Type.Optional(Type.Integer({ minimum: 1 })),
  path: repoRelativePathSchema,
  line: Type.Optional(Type.Integer({ minimum: 1 })),
  summary: nonBlankString(500),
  suggestion: nonBlankString(1_000),
});

export interface ValidationDiagnostic {
  code: string;
  path: string;
  message: string;
}

export function isSafeRepoRelativePath(value: string): boolean {
  if (value.length === 0 || Array.from(value).length > 300) return false;
  if (value.includes('\\') || /[\x00-\x1f\x7f]/.test(value)) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return false;
  return !trimmed.split('/').some((segment) => {
    const clean = segment.trim();
    return clean === '.' || clean === '..';
  });
}

function formatJsonPointer(instancePath: string): string {
  if (!instancePath) return '$';
  const segments = instancePath.split('/').slice(1).map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  return segments.reduce((path, segment) => {
    if (/^\d+$/.test(segment)) return `${path}[${segment}]`;
    return /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/.test(segment) ? `${path}.${segment}` : `${path}["?"]`;
  }, '$');
}

function clipDiagnosticMessage(message: string): string {
  const normalized = message.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  return chars.length <= maxDiagnosticMessageChars
    ? normalized
    : `${chars.slice(0, maxDiagnosticMessageChars - 1).join('')}…`;
}

export function formatTypeBoxDiagnostics(schema: TSchema, value: unknown, maxItems = 12): ValidationDiagnostic[] {
  if (maxItems <= 0) return [];
  const diagnostics: ValidationDiagnostic[] = [];
  const seen = new Set<string>();
  for (const error of Value.Errors(schema, value)) {
    if (error.keyword === 'boolean' && error.schemaPath.endsWith('/additionalProperties')) continue;
    if (propertyNamesSubschema.test(error.schemaPath)) continue;
    const path = formatJsonPointer(error.instancePath);
    const rawMessage = error.keyword === 'propertyNames' ? 'must have valid property names' : error.message;
    const message = clipDiagnosticMessage(rawMessage);
    const key = `${path}\0${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push({ code: error.keyword, path, message });
    if (diagnostics.length >= maxItems) break;
  }
  return diagnostics;
}

// Model and CI text that the factory posts to GitHub as the requester must not @-mention anyone (on a PR, @copilot
// starts Copilot work) or forge a marker. GitHub decodes character references such as &#64; before it finds mentions,
// so an & that starts one (numeric with or without a ;, or named with a ;) is broken up first. Every @ is broken up,
// because GitHub also folds look-alike letters such as U+212A KELVIN SIGN into usernames.
export const neutralizeGitHubText = (text: string): string =>
  text
    .replace(/&(?!lt;!--)(?=#|[A-Za-z][A-Za-z0-9]*;)/g, '&\u200b')
    .replace(/<!--/g, '&lt;!--')
    .replace(/@(?!\u200b)/g, '@\u200b');

// JSON escapes leave the data unchanged for the agent but keep raw mentions, character references, tags and comments
// out of the text.
export const escapeJsonUntrusted = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(/[<@&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function fenceUntrusted(source: string, text: string): string {
  if (!sourceName.test(source)) throw new Error('An untrusted-data source is 1 to 40 lowercase letters or hyphens.');
  return `<untrusted-data source="${source}">\n${text.replace(/<\/untrusted-data/gi, '<\\/untrusted-data')}\n</untrusted-data>`;
}

// The block opens at the last top-level ```json fence, which must be closed.
export function lastJsonBlock(text: string): { before: string; json: string } | null {
  const last = scanMarkdown(text).jsonFences.at(-1);
  if (!last || last.contentEnd === null) return null;
  return {
    before: text.slice(0, last.openStart),
    json: text.slice(last.contentStart, last.contentEnd).replace(/^\r?\n/, '').replace(/\r?\n$/, ''),
  };
}

interface TopLevelJsonFence {
  openStart: number;
  contentStart: number;
  contentEnd: number | null;
}

interface MarkdownScan {
  headings: Array<{ level: number; text: string }>;
  closedFences: Array<{ language: string; hasContent: boolean }>;
  jsonFences: TopLevelJsonFence[];
}

function scanMarkdown(text: string): MarkdownScan {
  const headings: Array<{ level: number; text: string }> = [];
  const closedFences: Array<{ language: string; hasContent: boolean }> = [];
  const jsonFences: TopLevelJsonFence[] = [];
  let activeFence: {
    char: string;
    length: number;
    language: string;
    hasContent: boolean;
    isJsonFence: boolean;
    openStart: number;
    contentStart: number;
  } | null = null;

  let offset = 0;
  while (offset <= text.length) {
    const nl = text.indexOf('\n', offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = nl === -1 ? text.length + 1 : nl + 1;

    if (activeFence) {
      const closeMatch = markdownFenceClose.exec(line);
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.length) {
        closedFences.push({ language: activeFence.language, hasContent: activeFence.hasContent });
        if (activeFence.isJsonFence) {
          jsonFences.push({
            openStart: activeFence.openStart,
            contentStart: activeFence.contentStart,
            contentEnd: offset,
          });
        }
        activeFence = null;
        offset = nextOffset;
        continue;
      }
      if (line.trim().length > 0) activeFence.hasContent = true;
      offset = nextOffset;
      continue;
    }

    const openMatch = markdownFenceOpen.exec(line);
    if (openMatch) {
      const marker = openMatch[1]!;
      const char = marker[0]!;
      const info = openMatch[2]!.trim();
      if (char === '~' || !info.includes('`')) {
        const language = info.split(/\s+/)[0]!.toLowerCase();
        activeFence = {
          char,
          length: marker.length,
          language,
          hasContent: false,
          isJsonFence: char === '`' && info === 'json',
          openStart: offset,
          contentStart: Math.min(nextOffset, text.length),
        };
        offset = nextOffset;
        continue;
      }
    }

    const headingMatch = markdownHeading.exec(line);
    if (headingMatch) {
      headings.push({ level: headingMatch[1]!.length, text: headingMatch[2]!.trim() });
    }
    offset = nextOffset;
  }

  if (activeFence?.isJsonFence) {
    jsonFences.push({
      openStart: activeFence.openStart,
      contentStart: activeFence.contentStart,
      contentEnd: null,
    });
  }

  return { headings, closedFences, jsonFences };
}

export function extractMarkdownHeadings(text: string, level = 2): string[] {
  return scanMarkdown(text).headings.filter((heading) => heading.level === level).map((heading) => heading.text);
}

export function hasNonEmptyFencedBlock(text: string, language: string): boolean {
  const target = language.trim().toLowerCase();
  return scanMarkdown(text).closedFences.some((fence) => fence.language === target && fence.hasContent);
}
