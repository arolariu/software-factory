import { posix } from 'node:path';
import GithubSlugger from 'github-slugger';
import { toString } from 'mdast-util-to-string';
import frontmatter from 'remark-frontmatter';
import gfm from 'remark-gfm';
import parse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { sha256Hex } from '../../core/security/digest.js';
import { formatFor, languagePacks } from './catalog.js';
import { bound } from './inventory.js';
import { byteOffsets, evidenceIds, lexical, proseTerms } from './lexical.js';
import type { AnalyzedFile, ExtractedFile, SourceFile } from './types.js';

const markdown = unified().use(parse).use(frontmatter, ['yaml', 'toml']).use(gfm);
type DocumentTree = ReturnType<typeof markdown.parse>;

function mask(tree: DocumentTree, input: string, bytes: Buffer, at: (offset: number) => number) {
  const definitions = new Map<string, string>();
  const links: ExtractedFile['links'] = [];
  visit(tree, node => {
    const { start, end } = node.position!;
    const from = at(start.offset!), to = at(end.offset!);
    if (node.type === 'definition') {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      bytes.fill(32, from, to);
    } else if (node.type === 'html') bytes.fill(32, from, to);
    else if (node.type === 'image' || node.type === 'imageReference') {
      bytes.fill(32, from, to);
      if (node.alt) bytes.write(node.alt, from, to - from);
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
    const url = node.type === 'link' ? node.url : definitions.get(node.identifier);
    if (!url || url.length > 1024 || /^(?:[a-z]+:|\/)|[\\?]/iu.test(url)) return;
    const { start, end } = node.position!;
    links.push({ kind: 'link', url, start: at(start.offset!), end: at(end.offset!) });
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

export function sectionDigest(text: string) {
  return sha256Hex(text.trimEnd());
}

export function extractDocument(file: SourceFile, text: string): ExtractedFile {
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  const input = text.slice(bom);
  const tree = markdown.parse(input);
  const offsets = byteOffsets(text);
  const at = (index: number) => offsets(index + bom);
  const bytes = Buffer.from(text);
  const searchable = Buffer.from(bytes);
  const links = mask(tree, input, searchable, at);
  const starts = sections(tree, file.path, at);
  const result: ExtractedFile = { file, records: [], links };
  for (const [index, { offset, title, key, anchorId }] of starts.entries()) {
    const stop = starts[index + 1]?.offset ?? bytes.length;
    if (/^[\s*_#=+>`~-]*$/u.test(searchable.subarray(offset, stop).toString())) continue;
    for (let start = offset; start < stop;) {
      let end = Math.min(stop, start + 4096);
      while (end < stop && (bytes[end]! & 0xc0) === 0x80) end--;
      const terms = proseTerms(searchable.subarray(start, end).toString());
      const ids = evidenceIds(file.path, key, file.blob, start, end);
      const digest = sectionDigest(bytes.subarray(start, end).toString());
      result.records.push({ ...ids, title, anchorId, digest, kind: 'section', start, end, ...lexical(terms) });
      bound('Section records', 'items', result.records.length, 4096);
      start = end;
    }
  }
  return result;
}

export function referenceKeys({ file, links }: ExtractedFile, allowed: (path: string) => boolean, catalog = languagePacks): AnalyzedFile['links'] {
  return links.flatMap(({ url, ...origin }) => {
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
      return [{ ...origin, pathId: sha256Hex(path), anchorId }];
    } catch (error) {
      if (error instanceof URIError) return [];
      throw error;
    }
  });
}
