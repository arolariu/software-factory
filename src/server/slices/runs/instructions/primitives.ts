import Type, { type TSchema } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../../shared/core/schemas.js';

export { escapeJsonUntrusted, fenceUntrusted, neutralizeGitHubText } from '../../../core/security/text-neutralizer.js';

const maxDiagnosticMessageChars = 240;
const markdownFenceOpen = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const markdownFenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const markdownHeadingPrefix = /^ {0,3}(#{1,6})[ \t]+/;
const blockquotePrefix = /^ {0,3}>[ \t]?/;
const listItemPrefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const htmlType1Open = /^ {0,3}<(?:pre|script|style|textarea)(?:[\s>]|$)/i;
const htmlType1Close = /<\/(?:pre|script|style|textarea)>/i;
const htmlType2Open = /^ {0,3}<!--/;
const htmlType2Close = /-->/;
const htmlType3Open = /^ {0,3}<\?/;
const htmlType3Close = /\?>/;
const htmlType4Open = /^ {0,3}<![A-Za-z]/;
const htmlType4Close = />/;
const htmlType5Open = /^ {0,3}<!\[CDATA\[/;
const htmlType5Close = /\]\]>/;
const htmlType6Open =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$)/i;
const htmlType7Open =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)[ \t]*$/;
const propertyNamesSubschema = /(?<!\/properties)\/propertyNames(?:\/|$)/;
const repoRelativePathPattern =
  '^(?![\\s\\S]*[\\\\\\x00-\\x1f\\x7f])(?!\\s*/)(?!\\s*[A-Za-z]:)(?![\\s\\S]*(?:^|/)\\s*\\.{1,2}\\s*(?:/|$))(?=[\\s\\S]*\\S)[\\s\\S]+$';

/** Builds a TypeBox string schema requiring at least one non-whitespace character up to `maxLength`. */
export const nonBlankString = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
export const instructionTextSchemas = {
  role: nonBlankString(64),
  guidance: nonBlankString(500),
  directive: nonBlankString(2_000),
};
export const encodedGitHubMention = /&(?:#0*64|#x0*40|commat;)/i;

export function assertSafeGitHubBody(body: string, label = 'Rendered GitHub instruction'): void {
  if (/@(?!\u200b)/.test(body)) {
    throw new Error(`${label} contains an unneutralized "@" mention.`);
  }
  if (encodedGitHubMention.test(body)) {
    throw new Error(`${label} contains an unneutralized encoded "@" reference.`);
  }
  if (body.includes('<!--')) {
    throw new Error(`${label} contains a raw HTML comment marker "<!--".`);
  }
}

export const pieceIdPattern = '^[a-z][a-z0-9-]{0,31}$';
export const pieceIdSchema = Type.String({ pattern: pieceIdPattern });
/** TypeBox schema for 7-to-64-character hexadecimal Git commit SHAs. */
export const shaSchema = Type.String({ pattern: '^[0-9a-f]{40}$' });
export const maxRepoRelativePathChars = 300;
export const repoRelativePathSchema = Type.String({ minLength: 1, maxLength: maxRepoRelativePathChars, pattern: repoRelativePathPattern });
/** TypeBox enum schema for review finding severities (`high`, `medium`, `low`). */
export const severitySchema = Type.Enum(['high', 'medium', 'low']);
/** TypeBox schema for a single structured review finding. */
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

/** Returns `true` when `value` is a normalized repo-relative path free of traversal or `.git` segments. */
export function isSafeRepoRelativePath(value: string): boolean {
  if (value.length === 0 || Array.from(value).length > maxRepoRelativePathChars) return false;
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

/** Extracts deterministic, bounded validation diagnostics from TypeBox `Value.Errors`. */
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

/** The block opens at the last top-level ```json fence, which must be closed, and exposes its closing offset and trailing text. */
export function trailingJsonBlock(text: string): { before: string; json: string; after: string; closeEnd: number } | null {
  const last = scanMarkdown(text).jsonFences.at(-1);
  if (!last || last.contentEnd === null || last.closeEnd === null) return null;
  return {
    before: text.slice(0, last.openStart),
    json: text.slice(last.contentStart, last.contentEnd).replace(/^\r?\n/, '').replace(/\r?\n$/, ''),
    after: text.slice(last.closeEnd),
    closeEnd: last.closeEnd,
  };
}

/** The block opens at the last top-level ```json fence, which must be closed. */
export function lastJsonBlock(text: string): { before: string; json: string } | null {
  const block = trailingJsonBlock(text);
  return block ? { before: block.before, json: block.json } : null;
}

interface TopLevelJsonFence {
  openStart: number;
  contentStart: number;
  contentEnd: number | null;
  closeEnd: number | null;
}

interface MarkdownScan {
  headings: Array<{ level: number; text: string }>;
  closedFences: Array<{ language: string; hasContent: boolean }>;
  jsonFences: TopLevelJsonFence[];
  hasVisibleProse: boolean;
}

function matchHtmlBlockStart(line: string): { endPattern: RegExp | null; closesSameLine: boolean } | null {
  if (htmlType1Open.test(line)) return { endPattern: htmlType1Close, closesSameLine: htmlType1Close.test(line) };
  if (htmlType2Open.test(line)) return { endPattern: htmlType2Close, closesSameLine: htmlType2Close.test(line) };
  if (htmlType3Open.test(line)) return { endPattern: htmlType3Close, closesSameLine: htmlType3Close.test(line) };
  if (htmlType4Open.test(line)) return { endPattern: htmlType4Close, closesSameLine: htmlType4Close.test(line) };
  if (htmlType5Open.test(line)) return { endPattern: htmlType5Close, closesSameLine: htmlType5Close.test(line) };
  if (htmlType6Open.test(line) || htmlType7Open.test(line)) return { endPattern: null, closesSameLine: false };
  return null;
}

function stripInlineHtmlComments(line: string): { visible: string; opensMultilineComment: boolean } {
  if (!line.includes('<!--')) return { visible: line, opensMultilineComment: false };

  // Index maximal backtick runs once so equal-length inline code spans pair in O(n) total time.
  const runStartsByLength = new Map<number, { positions: number[]; cursor: number }>();
  for (let i = 0; i < line.length;) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    const start = i;
    while (i < line.length && line[i] === '`') i += 1;
    const len = i - start;
    let bucket = runStartsByLength.get(len);
    if (!bucket) {
      bucket = { positions: [], cursor: 0 };
      runStartsByLength.set(len, bucket);
    }
    bucket.positions.push(start);
  }

  let visible = '';
  let index = 0;
  let opensMultilineComment = false;
  while (index < line.length) {
    if (line[index] === '`') {
      const start = index;
      while (index < line.length && line[index] === '`') index += 1;
      const ticks = index - start;
      const bucket = runStartsByLength.get(ticks)!;
      while (bucket.cursor < bucket.positions.length && bucket.positions[bucket.cursor]! <= start) {
        bucket.cursor += 1;
      }
      if (bucket.cursor < bucket.positions.length) {
        const matchedClose = bucket.positions[bucket.cursor]!;
        bucket.cursor += 1;
        visible += line.slice(start, matchedClose + ticks);
        index = matchedClose + ticks;
      } else {
        visible += line.slice(start, index);
      }
      continue;
    }
    if (line.startsWith('<!--', index)) {
      const closeIndex = line.indexOf('-->', index + 4);
      if (closeIndex === -1) {
        opensMultilineComment = true;
        break;
      }
      index = closeIndex + 3;
      continue;
    }
    visible += line[index]!;
    index += 1;
  }
  return { visible, opensMultilineComment };
}

function parseMarkdownHeading(line: string): { level: number; text: string } | null {
  const prefix = markdownHeadingPrefix.exec(line);
  if (!prefix) return null;
  let end = line.length;
  while (end > prefix[0].length && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
  let hashStart = end;
  while (hashStart > prefix[0].length && line[hashStart - 1] === '#') hashStart -= 1;
  if (hashStart < end) {
    if (hashStart === prefix[0].length) return null;
    if (line[hashStart - 1] === ' ' || line[hashStart - 1] === '\t') {
      end = hashStart;
      while (end > prefix[0].length && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
    }
  }
  const text = line.slice(prefix[0].length, end).trim();
  return text.length > 0 ? { level: prefix[1]!.length, text } : null;
}

function columnWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += ch === '\t' ? 4 - (width % 4) : 1;
  return width;
}

function stripContainerPrefixes(line: string): {
  rest: string;
  containerIndent: number;
  quoteDepth: number;
  inContainer: boolean;
} {
  let rest = line;
  let containerIndent = 0;
  let quoteDepth = 0;
  let inContainer = false;
  while (true) {
    const bq = blockquotePrefix.exec(rest);
    if (bq) {
      quoteDepth += 1;
      inContainer = true;
      rest = rest.slice(bq[0].length);
      continue;
    }
    const li = listItemPrefix.exec(rest);
    if (li) {
      containerIndent += columnWidth(li[0]);
      inContainer = true;
      rest = rest.slice(li[0].length);
      continue;
    }
    break;
  }
  return { rest, containerIndent, quoteDepth, inContainer };
}

function stripIndentColumns(line: string, columns: number): { ok: boolean; rest: string } {
  let width = 0;
  let index = 0;
  while (index < line.length && width < columns) {
    const ch = line[index]!;
    if (ch === ' ') {
      width += 1;
      index += 1;
    } else if (ch === '\t') {
      width += 4 - (width % 4);
      index += 1;
    } else {
      return { ok: false, rest: line };
    }
  }
  return { ok: width >= columns, rest: line.slice(index) };
}

function scanMarkdown(text: string): MarkdownScan {
  const headings: Array<{ level: number; text: string }> = [];
  const closedFences: Array<{ language: string; hasContent: boolean }> = [];
  const jsonFences: TopLevelJsonFence[] = [];
  let hasVisibleProse = false;
  let activeFence: {
    char: string;
    length: number;
    language: string;
    hasContent: boolean;
    isJsonFence: boolean;
    topLevel: boolean;
    containerIndent: number;
    quoteDepth: number;
    openStart: number;
    contentStart: number;
  } | null = null;
  let activeHtmlBlock: { endPattern: RegExp | null } | null = null;

  let offset = 0;
  while (offset <= text.length) {
    const nl = text.indexOf('\n', offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = nl === -1 ? text.length + 1 : nl + 1;

    if (activeFence) {
      if (activeFence.topLevel) {
        const closeMatch = markdownFenceClose.exec(line);
        if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.length) {
          closedFences.push({ language: activeFence.language, hasContent: activeFence.hasContent });
          if (activeFence.isJsonFence) {
            jsonFences.push({
              openStart: activeFence.openStart,
              contentStart: activeFence.contentStart,
              contentEnd: offset,
              closeEnd: lineEnd,
            });
          }
          activeFence = null;
          offset = nextOffset;
          continue;
        }
        if (line.trim().length > 0) {
          activeFence.hasContent = true;
        }
        offset = nextOffset;
        continue;
      }

      // Container-hosted fence (inside a list item or blockquote): ends on matching close fence or container exit.
      let inner = line;
      let quotesLeft = activeFence.quoteDepth;
      let exitedContainer = false;
      while (quotesLeft > 0) {
        const bq = blockquotePrefix.exec(inner);
        if (!bq) {
          exitedContainer = true;
          break;
        }
        inner = inner.slice(bq[0].length);
        quotesLeft -= 1;
      }
      if (!exitedContainer && inner.trim().length > 0 && activeFence.containerIndent > 0) {
        const stripped = stripIndentColumns(inner, activeFence.containerIndent);
        if (!stripped.ok) {
          exitedContainer = true;
        } else {
          inner = stripped.rest;
        }
      }
      if (exitedContainer) {
        activeFence = null;
        // Re-evaluate this line outside the exited container.
      } else {
        const closeMatch = markdownFenceClose.exec(inner);
        if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.length) {
          activeFence = null;
          offset = nextOffset;
          continue;
        }
        offset = nextOffset;
        continue;
      }
    }

    if (activeHtmlBlock) {
      if (activeHtmlBlock.endPattern !== null) {
        if (activeHtmlBlock.endPattern.test(line)) activeHtmlBlock = null;
      } else if (line.trim().length === 0) {
        activeHtmlBlock = null;
      }
      offset = nextOffset;
      continue;
    }

    const htmlStart = matchHtmlBlockStart(line);
    if (htmlStart) {
      if (!htmlStart.closesSameLine) activeHtmlBlock = { endPattern: htmlStart.endPattern };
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
          topLevel: true,
          containerIndent: 0,
          quoteDepth: 0,
          openStart: offset,
          contentStart: Math.min(nextOffset, text.length),
        };
        offset = nextOffset;
        continue;
      }
    }

    const container = stripContainerPrefixes(line);
    if (container.inContainer) {
      const nestedOpen = markdownFenceOpen.exec(container.rest);
      if (nestedOpen) {
        const marker = nestedOpen[1]!;
        const char = marker[0]!;
        const info = nestedOpen[2]!.trim();
        if (char === '~' || !info.includes('`')) {
          activeFence = {
            char,
            length: marker.length,
            language: info.split(/\s+/)[0]!.toLowerCase(),
            hasContent: false,
            isJsonFence: false,
            topLevel: false,
            containerIndent: container.containerIndent,
            quoteDepth: container.quoteDepth,
            openStart: offset,
            contentStart: Math.min(nextOffset, text.length),
          };
          offset = nextOffset;
          continue;
        }
      }
    }

    const { visible, opensMultilineComment } = stripInlineHtmlComments(line);
    const heading = parseMarkdownHeading(visible);
    if (heading) {
      headings.push(heading);
      hasVisibleProse = true;
    } else if (visible.trim().length > 0) {
      hasVisibleProse = true;
    }
    if (opensMultilineComment) activeHtmlBlock = { endPattern: htmlType2Close };
    offset = nextOffset;
  }

  if (activeFence?.isJsonFence) {
    jsonFences.push({
      openStart: activeFence.openStart,
      contentStart: activeFence.contentStart,
      contentEnd: null,
      closeEnd: null,
    });
  }

  return { headings, closedFences, jsonFences, hasVisibleProse };
}

/** Extracts rendered Markdown headings (`#`..`######`) outside fenced/indented code and HTML. */
export function extractMarkdownHeadings(text: string, level = 2): string[] {
  return scanMarkdown(text).headings.filter((heading) => heading.level === level).map((heading) => heading.text);
}

/** Returns `true` when `text` contains a non-empty closed fenced block with `language`. */
export function hasNonEmptyFencedBlock(text: string, language: string): boolean {
  const target = language.trim().toLowerCase();
  return scanMarkdown(text).closedFences.some((fence) => fence.language === target && fence.hasContent);
}

/** Returns `true` when `text` contains visible non-heading Markdown prose. */
export function hasVisibleMarkdownProse(text: string): boolean {
  return scanMarkdown(text).hasVisibleProse;
}
