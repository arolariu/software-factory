import { posix } from 'node:path';
import GithubSlugger from 'github-slugger';
import { toString } from 'mdast-util-to-string';
import frontmatter from 'remark-frontmatter';
import gfm from 'remark-gfm';
import parse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { informationLimits } from '../../../shared/slices/repository-information/configuration.js';
import { sha256Hex } from '../../core/security/digest.js';
import { formatFor, languagePacks } from './catalog.js';
import { bound, IndexLimit } from './inventory.js';
import { byteOffsets, evidenceIds, lexical, proseTerms, wordBoundary } from './lexical.js';
import type { AnalyzedFile, ExtractedFile, PassageBudget, SourceFile } from './types.js';

const structuralMarkdown = unified().use(parse).use(frontmatter, ['yaml', 'toml']).use(gfm);
const markdown = structuralMarkdown().data('fromMarkdownExtensions', [{
  // Once remark flattens a label into alt text, an autolink is indistinguishable from visible prose.
  afterExit(token) {
    if (token.type !== 'labelText' || this.stack.at(-2)?.type !== 'image') return;
    const fragment = this.stack.at(-1);
    if (fragment?.type !== 'fragment') return;
    const source = this.sliceSerialize(token);
    visit(fragment, ['link', 'html'], node => {
      if (node.type === 'html' || source[node.position!.start.offset! - token.start.offset] !== '[') {
        fragment.children = [];
      }
    });
  },
}]);
type DocumentTree = ReturnType<typeof markdown.parse>;

// The parser rejected HTML and autolinks. Only trust angle brackets that survive literally, not flattened markup.
function imageLabel(alt: string | null | undefined, literal: boolean) {
  if (!alt || (!literal && /[<>]/u.test(alt))) return '';
  return /[^\s@]@[^\s@]+\.|:\/\/|www\./iu.test(alt) ? '' : alt;
}

function mask(tree: DocumentTree, input: string, bytes: Buffer, at: (offset: number) => number, structural: boolean) {
  const definitions = new Map<string, { url: string; start: number; end: number }>();
  const links: ExtractedFile['links'] = [];
  visit(tree, node => {
    const { start, end } = node.position!;
    const from = at(start.offset!), to = at(end.offset!);
    if (node.type === 'definition') {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, { url: node.url, start: from, end: to });
      bytes.fill(32, from, to);
    } else if (node.type === 'html') bytes.fill(32, from, to);
    else if (node.type === 'image' || node.type === 'imageReference') {
      if (structural) {
        bytes.fill(32, from, to);
        if (node.alt) bytes.write(node.alt, from, to - from);
        return;
      }
      const literal = input.startsWith(`![${node.alt}]`, start.offset);
      node.alt = imageLabel(node.alt, literal);
      bytes.fill(32, from, from + 2);
      bytes.fill(32, from + 2 + (literal ? Buffer.byteLength(node.alt) : 0), to);
    } else if (node.type === 'link' || node.type === 'linkReference') {
      // Retain only the visible label. A bare GFM URL or <autolink> has no separate label.
      if (input[start.offset!] !== '[') node.children.length = 0;
      const first = node.children[0], last = node.children.at(-1);
      bytes.fill(32, from, first ? at(first.position!.start.offset!) : to);
      if (last) bytes.fill(32, at(last.position!.end.offset!), to);
    }
  });
  visit(tree, ['link', 'linkReference'], node => {
    if (node.type !== 'link' && node.type !== 'linkReference') return;
    const definition = node.type === 'linkReference' ? definitions.get(node.identifier) : undefined;
    const url = node.type === 'link' ? node.url : definition?.url;
    if (!url || url.length > 1024 || /^(?:[a-z]+:|\/)|[\\?]/iu.test(url)) return;
    const { start, end } = node.position!;
    links.push({ kind: 'link', url, start: at(start.offset!), end: at(end.offset!),
      ...(definition && { definition: { start: definition.start, end: definition.end } }) });
    bound('References', 'items', links.length, 4096);
  });
  return links;
}

function sections(tree: DocumentTree, path: string, at: (offset: number) => number) {
  const first = tree.children[0];
  const preface = first && ['yaml', 'toml'].includes(first.type) ? at(first.position!.end.offset!) : 0;
  const starts = [{ offset: preface, title: path, key: '', anchorId: null as string | null }];
  const slugger = new GithubSlugger();
  const chain: string[] = [];
  const occurrences = new Map<string, number>();
  visit(tree, 'heading', node => {
    const full = toString(node, { includeHtml: false }).replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim();
    const title = Array.from(full).slice(0, 256).join('');
    chain.length = node.depth - 1;
    chain.push(title);
    const key = JSON.stringify(chain);
    const count = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, count);
    const slug = slugger.slug(full);
    starts.push({ offset: at(node.position!.start.offset!), title: title || path, key: `${key}:${count}`,
      anchorId: slug ? sha256Hex(slug) : null });
    bound('Section records', 'items', starts.length - 1, 4096);
  });
  return starts;
}

function splitAt(bytes: Buffer, masked: Buffer, start: number, end: number, maximum: number) {
  const inside = (i: number) => (bytes[i]! & 0xc0) === 0x80;
  while (end < maximum && inside(end)) end++;
  while (inside(end)) end--;
  const prefix = masked.toString('utf8', start, end);
  const context = prefix + masked.toString('utf8', end, end + 4);
  const offset = wordBoundary(context, prefix.length);
  // A single word may itself exceed the budget. Fall back to a whole code point.
  return offset ? start + Buffer.byteLength(prefix.slice(0, offset)) : end;
}

function citationEnd(bytes: Buffer, start: number, stop: number) {
  let end = Math.min(stop, start + informationLimits.passageBytes);
  while (end < stop && (bytes[end]! & 0xc0) === 0x80) end--;
  return end;
}

function passage(bytes: Buffer, masked: Buffer, start: number, stop: number, budget?: PassageBudget | null) {
  if (budget === null) {
    const end = citationEnd(bytes, start, stop);
    return { text: masked.toString('utf8', start, end), end };
  }
  const ceiling = start + informationLimits.passageBytes;
  let end = stop <= ceiling ? stop : splitAt(bytes, masked, start, ceiling, ceiling);
  for (;;) {
    const text = masked.toString('utf8', start, end);
    if (!budget) return { text, end };
    const actual = budget.countTokens(text);
    if (actual <= budget.maxTokens) return { text, end };
    end = splitAt(bytes, masked, start, start + Math.floor((end - start) / 2), end - 1);
    if (end === start) throw new IndexLimit({ resource: 'Section records', unit: 'tokens', actual, maximum: budget.maxTokens });
  }
}

function* sectionPassages(bytes: Buffer, masked: Buffer, start: number, stop: number, budget?: PassageBudget | null) {
  // Choose every split before restoring trailing source whitespace, so copies share passage digests.
  const contentEnd = budget === null ? stop : start + Buffer.byteLength(bytes.toString('utf8', start, stop).trimEnd());
  const content = masked.subarray(0, contentEnd);
  while (start < contentEnd) {
    const span = passage(bytes, content, start, contentEnd, budget);
    if (span.end === contentEnd && contentEnd < stop) {
      span.end = citationEnd(bytes, start, stop);
      const padded = masked.toString('utf8', start, span.end);
      if (!budget || budget.countTokens(padded) <= budget.maxTokens) span.text = padded;
    }
    yield { start, ...span };
    start = span.end;
  }
}

export function sectionDigest(text: string) {
  return sha256Hex(text.trimEnd());
}

// Only v4 verification passes null: it must reproduce the original byte splits and image labels.
export function extractDocument(file: SourceFile, text: string, budget?: PassageBudget | null) {
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  const input = text.slice(bom);
  const tree = (budget === null ? structuralMarkdown : markdown).parse(input);
  const offsets = byteOffsets(text);
  const at = (index: number) => offsets(index + bom);
  const bytes = Buffer.from(text);
  const searchable = Buffer.from(bytes);
  const links = mask(tree, input, searchable, at, budget === null);
  const starts = sections(tree, file.path, at);
  const result: ExtractedFile & { passages: string[] } = { file, records: [], links, passages: [] };
  for (const [index, { offset, title, key, anchorId }] of starts.entries()) {
    const stop = starts[index + 1]?.offset ?? bytes.length;
    if (/^[\s*_#=+>`~-]*$/u.test(searchable.subarray(offset, stop).toString())) continue;
    for (const { start, end, text: span } of sectionPassages(bytes, searchable, offset, stop, budget)) {
      result.passages.push(span);
      const terms = proseTerms(span);
      const ids = evidenceIds(file.path, key, file.blob, start, end);
      const digest = sectionDigest(bytes.subarray(start, end).toString());
      result.records.push({ ...ids, title, anchorId, digest, kind: 'section', start, end, ...lexical(terms) });
      bound('Section records', 'items', result.records.length, 4096);
    }
  }
  return result;
}

export function referenceKeys({ file, links, records }: ExtractedFile, allowed: (path: string) => boolean,
  catalog = languagePacks, legacyGraph = false): AnalyzedFile['links'] {
  let cursor = 0;
  function included({ start, end, definition }: ExtractedFile['links'][number]) {
    if (!definition || legacyGraph) return true;
    while (cursor < records.length && records[cursor]!.end <= start) cursor++;
    const passage = records[cursor];
    return passage && passage.start <= Math.min(start, definition.start) && passage.end >= Math.max(end, definition.end);
  }
  return links.flatMap(link => {
    if (!included(link)) return [];
    const { url, kind, start, end } = link;
    const [relative, anchor, extra] = url.split('#');
    if (extra !== undefined) return [];
    try {
      const decoded = decodeURIComponent(relative!);
      if (/^\/|[\\?:\x00-\x1f]/u.test(decoded)) return [];
      const path = decoded ? posix.join(posix.dirname(file.path), decoded) : file.path;
      if (!allowed(path)) return [];
      const name = anchor ? decodeURIComponent(anchor) : '';
      const format = formatFor(path, catalog);
      const document = catalog.some(pack => pack.id === format && pack.adapter === 'markdown');
      const anchorId = name ? sha256Hex(document ? name.toLowerCase() : name) : null;
      return [{ kind, start, end, pathId: sha256Hex(path), anchorId }];
    } catch (error) {
      if (error instanceof URIError) return [];
      throw error;
    }
  });
}
