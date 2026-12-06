export type VisualEvidenceMode = 'draft' | 'completion';
export type FrontendClassificationReason = 'label' | 'ui-ux-change';
export type VisualEvidenceProblemCode =
  | 'MISSING_SECTION'
  | 'TOO_FEW_IMAGES'
  | 'UNLABELED_IMAGE'
  | 'MISSING_BEFORE'
  | 'MISSING_AFTER'
  | 'MISSING_DESCRIPTION'
  | 'MISSING_TARGET'
  | 'INVALID_TARGET'
  | 'MISSING_CAPTURE_INSTRUCTION'
  | 'PLACEHOLDER_MISMATCH'
  | 'PLACEHOLDER_EVIDENCE';

export interface FrontendClassification {
  isFrontendRelated: boolean;
  reasons: FrontendClassificationReason[];
}

export interface VisualEvidenceProblem {
  code: VisualEvidenceProblemCode;
  message: string;
  entryIndex?: number;
}

export interface VisualEvidenceEntry {
  syntax: 'markdown' | 'html';
  label: 'before' | 'after' | 'unlabeled';
  altText: string;
  caption: string;
  target: string;
  isPlaceholder: boolean;
}

export interface ParsedVisualEvidence {
  sectionFound: boolean;
  entries: VisualEvidenceEntry[];
}

export interface VisualEvidenceResult extends ParsedVisualEvidence {
  valid: boolean;
  problems: VisualEvidenceProblem[];
}

const frontendLabels = new Set(['frontend', 'ui', 'ux', 'accessibility']);
const heading = /^[ \t]{0,3}#{1,2}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm;
const markdownImage = /!\[([^\]]*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g;
const htmlImage = /<img\b[^>]*>/gi;
const attribute = (name: string) =>
  new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, 'i');
const beforePlaceholder = /^BEFORE_SCREENSHOT_URL$/i;
const afterPlaceholder = /^AFTER_SCREENSHOT_URL$/i;
const imagePath = /\.(?:avif|gif|jpe?g|png|svg|webp)(?:[?#].*)?$/i;
const beforeWord = /\bbefore\b/i;
const afterWord = /\bafter\b/i;
const nonRenderedMarkdown =
  /(^[ \t]*(`{3,}|~{3,}).*$[\s\S]*?^[ \t]*\2[ \t]*$)|(`+[^`\n]+`+)|(<!--[\s\S]*?-->)/gm;
const rawHtmlContainer = /<(script|style|template|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const isPlaceholderTarget = (target: string) => beforePlaceholder.test(target) || afterPlaceholder.test(target);

export function classifyFrontendRelated(input: {
  labels: readonly string[]; changesUiUx: boolean;
}): FrontendClassification {
  const reasons: FrontendClassificationReason[] = [];
  if (input.labels.some((label) => frontendLabels.has(label.trim().toLowerCase()))) reasons.push('label');
  if (input.changesUiUx) reasons.push('ui-ux-change');
  return { isFrontendRelated: reasons.length > 0, reasons };
}

const uiUxText =
  /\b(?:accessibility|button|dark mode|dialog|form field|front[- ]end|keyboard (?:focus|navigation)|light mode|modal|screen reader|settings panel|tooltip|toast|ui|user experience|user interface|ux)\b/i;

export function classifyFrontendWorkItem(input: {
  labels: readonly string[];
  title?: string | undefined;
  body?: string | undefined;
  prompt?: string | undefined;
  changesUiUx?: boolean | undefined;
}): FrontendClassification {
  const text = [input.title, input.body, input.prompt].filter((part): part is string => Boolean(part?.trim())).join('\n');
  return classifyFrontendRelated({
    labels: input.labels,
    changesUiUx: input.changesUiUx === true || uiUxText.test(text),
  });
}

function maskNonRenderedMarkdown(body: string): string {
  const mask = (value: string) => value.replace(/[^\r\n]/g, ' ');
  return body.replace(rawHtmlContainer, mask).replace(nonRenderedMarkdown, mask);
}

function beforeAndAfterSection(body: string): { found: boolean; text: string } {
  const rendered = maskNonRenderedMarkdown(body);
  for (const match of rendered.matchAll(heading)) {
    if (match[0].trimStart().startsWith('##') && match[1]?.trim().toLowerCase() === 'before and after') {
      const start = (match.index ?? 0) + match[0].length;
      const rest = rendered.slice(start);
      const next = rest.match(/^[ \t]{0,3}#{1,2}[ \t]+.+$/m);
      return { found: true, text: next ? rest.slice(0, next.index) : rest };
    }
  }
  return { found: false, text: '' };
}

function readAttribute(tag: string, name: string): string {
  const match = attribute(name).exec(tag);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

function hasImageSyntax(text: string): boolean {
  return /<img\b[^>]*>/i.test(text) || /!\[[^\]]*\]\(/.test(text);
}

function textAround(section: string, index: number, length: number): { current: string; previous: string; next: string } {
  const lineStart = section.lastIndexOf('\n', Math.max(0, index - 1)) + 1;
  const lineEnd = section.indexOf('\n', index + length);
  const currentLine = section.slice(lineStart, lineEnd < 0 ? section.length : lineEnd);
  const previousLines = section.slice(0, lineStart).trimEnd().split('\n');
  const previousText = previousLines.at(-1) ?? '';
  const nextLineStart = lineEnd < 0 ? section.length : lineEnd + 1;
  const nextLineEnd = section.indexOf('\n', nextLineStart);
  const nextLine = section.slice(nextLineStart, nextLineEnd < 0 ? section.length : nextLineEnd);
  return {
    current: currentLine,
    previous: hasImageSyntax(previousText) ? '' : previousText,
    next: hasImageSyntax(nextLine) ? '' : nextLine,
  };
}

function figureCaption(section: string, index: number): string {
  const start = section.lastIndexOf('<figure', index);
  if (start < 0 || section.lastIndexOf('</figure>', index) > start) return '';
  const end = section.indexOf('</figure>', index);
  if (end < 0) return '';
  return section.slice(index, end).match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1] ?? '';
}

function cleanText(text: string): string {
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`#>-]/g, ' ')
    .replace(/\b(?:screenshot|image|capture|placeholder)\b/gi, ' ')
    .replace(/\bbefore\b/gi, ' ')
    .replace(/\bafter\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function labelFor(text: string): VisualEvidenceEntry['label'] {
  const hasBefore = beforeWord.test(text);
  const hasAfter = afterWord.test(text);
  if (hasBefore === hasAfter) return 'unlabeled';
  return hasBefore ? 'before' : 'after';
}

function entryLabel(...texts: string[]): VisualEvidenceEntry['label'] {
  for (const text of texts) {
    const label = labelFor(text);
    if (label !== 'unlabeled') return label;
  }
  return 'unlabeled';
}

function htmlTagRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '<') continue;
    const opening = /^<\s*\/?\s*[A-Za-z][A-Za-z0-9-]*(?=[\s/>])/.exec(text.slice(start));
    if (!opening) continue;
    let quote = '';
    let end = start + opening[0].length;
    for (; end < text.length; end += 1) {
      const char = text[end] ?? '';
      if (quote) {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        ranges.push({ start, end: end + 1 });
        break;
      }
    }
    if (end < text.length) start = end;
  }
  return ranges;
}

export function parseVisualEvidenceSection(body: string): ParsedVisualEvidence {
  const section = beforeAndAfterSection(body);
  if (!section.found) return { sectionFound: false, entries: [] };

  const htmlRanges = htmlTagRanges(section.text);
  const entries: Array<{ index: number; entry: VisualEvidenceEntry }> = [];
  for (const match of section.text.matchAll(markdownImage)) {
    if (htmlRanges.some(({ start, end }) => match.index >= start && match.index < end)) continue;
    const altText = match[1] ?? '';
    const target = (match[2] ?? match[3] ?? '').trim();
    const context = textAround(section.text, match.index, match[0].length);
    const captionText = altText
      ? context.current.replace(new RegExp(escapeRegExp(altText), 'g'), '')
      : context.current;
    entries.push({
      index: match.index,
      entry: {
        syntax: 'markdown',
        label: entryLabel(altText, context.current, context.previous, context.next),
        altText: altText.trim(),
        caption: cleanText(`${captionText}\n${context.previous}\n${context.next}`),
        target,
        isPlaceholder: isPlaceholderTarget(target),
      },
    });
  }
  for (const match of section.text.matchAll(htmlImage)) {
    const altText = readAttribute(match[0], 'alt');
    const target = readAttribute(match[0], 'src');
    const context = textAround(section.text, match.index, match[0].length);
    const caption = figureCaption(section.text, match.index);
    const surrounding = context.current.replace(match[0], ' ');
    entries.push({
      index: match.index,
      entry: {
        syntax: 'html',
        label: entryLabel(altText, surrounding, caption, context.previous, context.next),
        altText,
        caption: cleanText(`${caption}\n${surrounding}\n${context.previous}\n${context.next}`),
        target,
        isPlaceholder: isPlaceholderTarget(target),
      },
    });
  }
  entries.sort((left, right) => left.index - right.index);
  return { sectionFound: true, entries: entries.map(({ entry }) => entry) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function describe(entry: VisualEvidenceEntry): boolean {
  return /[\p{L}\p{N}]/u.test(cleanText(entry.altText)) || /[\p{L}\p{N}]/u.test(entry.caption);
}

function renderableTarget(target: string): boolean {
  try {
    const url = new URL(target);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname.length > 0;
  } catch {
    return imagePath.test(target);
  }
}

export function validateVisualEvidence(body: string, mode: VisualEvidenceMode): VisualEvidenceResult {
  const parsed = parseVisualEvidenceSection(body);
  const problems: VisualEvidenceProblem[] = [];
  if (!parsed.sectionFound) {
    problems.push({ code: 'MISSING_SECTION', message: 'Frontend work must include a "## Before and after" section.' });
    return { ...parsed, valid: false, problems };
  }

  if (parsed.entries.length < 2) {
    problems.push({
      code: 'TOO_FEW_IMAGES',
      message: `The "Before and after" section has ${parsed.entries.length} screenshot${parsed.entries.length === 1 ? '' : 's'}; at least 2 are required.`,
    });
  }

  parsed.entries.forEach((entry, entryIndex) => {
    if (entry.label === 'unlabeled') {
      problems.push({
        code: 'UNLABELED_IMAGE',
        message: `Screenshot ${entryIndex + 1} must be labeled as Before or After.`,
        entryIndex,
      });
    }
    if (!describe(entry)) {
      problems.push({
        code: 'MISSING_DESCRIPTION',
        message: `Screenshot ${entryIndex + 1} needs descriptive alt text or a caption.`,
        entryIndex,
      });
    }
    if (!entry.target) {
      problems.push({
        code: 'MISSING_TARGET',
        message: `Screenshot ${entryIndex + 1} needs an image target.`,
        entryIndex,
      });
    } else if (!entry.isPlaceholder && !renderableTarget(entry.target)) {
      problems.push({
        code: 'INVALID_TARGET',
        message: `Screenshot ${entryIndex + 1} needs an attached image URL or image file path.`,
        entryIndex,
      });
    }
    if (mode === 'completion' && entry.isPlaceholder) {
      problems.push({
        code: 'PLACEHOLDER_EVIDENCE',
        message: `${entry.label === 'unlabeled' ? 'Each screenshot' : `The ${entry.label} screenshot`} must be replaced with an attached image before completion.`,
        entryIndex,
      });
    }
    if (mode === 'draft' && entry.isPlaceholder) {
      if (!/[\p{L}\p{N}]/u.test(entry.caption)) {
        problems.push({
          code: 'MISSING_CAPTURE_INSTRUCTION',
          message: `Screenshot ${entryIndex + 1} needs a short instruction explaining what to capture.`,
          entryIndex,
        });
      }
      const matchesLabel = entry.label === 'before'
        ? beforePlaceholder.test(entry.target)
        : entry.label === 'after' && afterPlaceholder.test(entry.target);
      if (!matchesLabel) {
        problems.push({
          code: 'PLACEHOLDER_MISMATCH',
          message: `Screenshot ${entryIndex + 1} must use the placeholder matching its ${entry.label === 'unlabeled' ? 'Before or After label' : entry.label} label.`,
          entryIndex,
        });
      }
    }
  });

  if (!parsed.entries.some(({ label }) => label === 'before')) {
    problems.push({ code: 'MISSING_BEFORE', message: 'The "Before and after" section needs a labeled Before screenshot.' });
  }
  if (!parsed.entries.some(({ label }) => label === 'after')) {
    problems.push({ code: 'MISSING_AFTER', message: 'The "Before and after" section needs a labeled After screenshot.' });
  }
  return { ...parsed, valid: problems.length === 0, problems };
}
