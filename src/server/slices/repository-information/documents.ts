import { posix } from 'node:path';
import GithubSlugger from 'github-slugger';
import { toString } from 'mdast-util-to-string';
import frontmatter from 'remark-frontmatter';
import gfm from 'remark-gfm';
import parse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { sha256Hex } from '../../core/security/digest.js';
import { evidenceIds, terms } from './lexical.js';
import type { EmbeddingModel, EvidenceRecord, ExtractedFile, SourceFile } from './types.js';

const markdown = unified().use(parse).use(frontmatter, ['yaml', 'toml']).use(gfm);

function sections(text: string, path: string) {
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  const tree = markdown.parse(text.slice(bom));
  const slugger = new GithubSlugger();
  const links: string[] = [];
  visit(tree, node => {
    if ((node.type === 'link' || node.type === 'definition') && node.url.length <= 1024 &&
      !/^(?:[a-z]+:|\/)|[\\?]/iu.test(node.url)) links.push(node.url);
  });
  const first = tree.children[0];
  const preface = first && ['yaml', 'toml'].includes(first.type) ? first.position!.end.offset! : 0;
  const starts = [{ offset: preface + bom, title: path, slug: '' }];
  visit(tree, 'heading', node => {
    const title = toString(node, { includeHtml: false });
    starts.push({ offset: node.position!.start.offset! + bom, title: title.slice(0, 256) || path, slug: slugger.slug(title) });
  });
  return { starts, links };
}

function span(bytes: Buffer, start: number, stop: number, count: EmbeddingModel['countTokens']) {
  let end = Math.min(start + 4096, stop);
  while (end < stop && (bytes[end]! & 0xc0) === 0x80) end--;
  const text = bytes.subarray(start, end).toString();
  if (end === stop && count(text) <= 384) return text;
  let low = 0, high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (count(text.slice(0, mid)) <= 384) low = mid;
    else high = mid - 1;
  }
  if (low < text.length && /[\uDC00-\uDFFF]/u.test(text[low]!)) low--;
  const prefix = text.slice(0, low);
  for (const separator of ['\n\n', '\n', ' ']) {
    const cut = prefix.lastIndexOf(separator) + separator.length;
    if (cut > low * 0.6 && count(prefix.slice(0, cut)) <= 384) return prefix.slice(0, cut);
  }
  if (!prefix || count(prefix) > 384) throw new Error('LIMIT_EXCEEDED');
  return prefix;
}

export function extractDocument(file: SourceFile, text: string, count: EmbeddingModel['countTokens']): ExtractedFile {
  const { starts, links } = sections(text, file.path);
  const anchors = new Map<string, string>();
  const result: ExtractedFile = { file, records: [], inputs: [], links, anchors };
  // mdast locates nodes in UTF-16; Git evidence spans count original UTF-8 bytes.
  let offset = Buffer.byteLength(text.slice(0, starts[0]!.offset));
  for (const [index, { offset: from, title, slug }] of starts.entries()) {
    const bytes = Buffer.from(text.slice(from, starts[index + 1]?.offset));
    let part = 0;
    for (let cursor = 0; cursor < bytes.length;) {
      const input = span(bytes, cursor, bytes.length, count);
      const start = offset + cursor;
      cursor += Buffer.byteLength(input);
      if (/^[\s*_#=+>`~-]*$/u.test(input)) continue;
      const end = offset + cursor;
      const ids = evidenceIds(file.path, `${slug}:${part++}`, file.blob, start, end);
      if (slug && part === 1) anchors.set(sha256Hex(slug), ids.id);
      result.records.push({ ...ids, title, kind: 'section', start, end, terms: terms(input) });
      result.inputs.push(input);
    }
    offset += bytes.length;
  }
  return result;
}

export function referenceKeys({ file, links }: ExtractedFile, allowed: (path: string) => boolean) {
  return links.flatMap(link => {
    const [relative, anchor] = link.split('#');
    try {
      const path = relative ? posix.join(posix.dirname(file.path), decodeURIComponent(relative)) : file.path;
      return allowed(path) ? [{ pathId: sha256Hex(path), anchorId: anchor ? sha256Hex(decodeURIComponent(anchor).toLowerCase()) : null }] : [];
    } catch (error) {
      if (error instanceof URIError) return [];
      throw error;
    }
  });
}

export function resolveReferences(files: readonly {
  file: SourceFile; records: EvidenceRecord[]; links: ReturnType<typeof referenceKeys>; anchors?: Map<string, string> | undefined;
}[]) {
  const paths = new Map(files.map(entry => [sha256Hex(entry.file.path), entry]));
  const inbound = new Map<string, number>();
  const edges = files.map(({ links }) => links.map(({ pathId, anchorId }) => {
    const dest = paths.get(pathId);
    const target = anchorId ? dest?.anchors?.get(anchorId) : pathId;
    if (!dest || !target) return { state: 'missing' as const, target: null };
    inbound.set(pathId, (inbound.get(pathId) ?? 0) + 1);
    return { state: 'resolved' as const, target };
  }));
  return files.map((entry, i) => ({ edges: edges[i]!, inbound: inbound.get(sha256Hex(entry.file.path)) ?? 0 }));
}
