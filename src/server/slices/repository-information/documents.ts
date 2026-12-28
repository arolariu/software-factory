import { posix } from 'node:path';
import { marked } from 'marked';
import { sha256Hex } from '../../core/security/digest.js';
import { evidenceIds, terms } from './lexical.js';
import type { EvidenceRecord, ExtractedFile, SourceFile } from './types.js';

function destinationEnd(text: string, start: number) {
  let depth = 1;
  let angle = text[start] === '<';
  let end = start;
  while (end < text.length && depth) {
    const char = text[end++];
    if (char === '\n' || char === '\r') break;
    if (char === '\\') end++;
    else if (angle) angle = char !== '>';
    else if (char === '(') depth++;
    else if (char === ')') depth--;
  }
  return end;
}

// Destinations belong to the filtered graph, not to searchable headings or terms.
// Keep original byte positions even for non-ASCII links and long sections.
function maskDestinations(text: string) {
  const syntax = /(?<=\])\(\s*|^ {0,3}\[[^\]\r\n]+\]:\s*[^\r\n]*/gmu;
  let masked = '';
  let cursor = 0;
  for (let match = syntax.exec(text); match; match = syntax.exec(text)) {
    if (match[0].startsWith('(')) syntax.lastIndex = destinationEnd(text, syntax.lastIndex);
    masked += text.slice(cursor, match.index) + ' '.repeat(Buffer.byteLength(text.slice(match.index, syntax.lastIndex)));
    cursor = syntax.lastIndex;
  }
  return masked + text.slice(cursor);
}

function sectionStarts(text: string, path: string) {
  const tokens = marked.lexer(text);
  const starts = [{ offset: 0, title: path, key: '' }];
  const chain: string[] = [];
  const occurrences = new Map<string, number>();
  let cursor = 0;
  let offset = 0;
  for (const token of tokens) {
    if (token.type === 'heading') {
      chain.length = token.depth - 1;
      chain.push(maskDestinations(token.text).trim().slice(0, 256));
      const key = JSON.stringify(chain);
      const count = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, count);
      starts.push({ offset, title: chain.at(-1) || path, key: `${key}:${count}` });
    }
    // Marked converts CRLF to LF; evidence offsets belong to the original UTF-8 blob.
    const from = cursor;
    for (let i = 0; i < token.raw.length; i++) {
      if (text.startsWith('\r\n', cursor)) cursor++;
      cursor++;
    }
    offset += Buffer.byteLength(text.slice(from, cursor));
  }
  const links: string[] = [];
  void marked.walkTokens(tokens, token => {
    if (token.type === 'link' && token.href.length <= 1024 && !/^(?:[a-z]+:|\/)|[\\?]/iu.test(token.href)) {
      links.push(token.href);
    }
  });
  return { starts, links };
}

export function extractDocument(file: SourceFile, text: string): ExtractedFile {
  const { starts, links } = sectionStarts(text, file.path);
  const bytes = Buffer.from(text);
  const searchable = Buffer.from(maskDestinations(text));
  const result: ExtractedFile = { file, records: [], links };
  for (const [index, section] of starts.entries()) {
    const stop = starts[index + 1]?.offset ?? bytes.length;
    let start = section.offset;
    while (start < stop) {
      let end = Math.min(stop, start + 4096);
      while (end < stop && (bytes[end]! & 0xc0) === 0x80) end--;
      const input = searchable.subarray(start, end).toString();
      const ids = evidenceIds(file.path, section.key, file.blob, start, end);
      result.records.push({ ...ids, title: section.title, kind: 'section', start, end, terms: terms(input) });
      start = end;
    }
  }
  return result;
}

export function referenceKeys({ file, links }: ExtractedFile, allowed: (path: string) => boolean) {
  return links.flatMap(link => {
    const [relative, anchor] = link.split('#');
    const path = relative ? posix.join(posix.dirname(file.path), relative) : file.path;
    return allowed(path) ? [{ pathId: sha256Hex(path), anchorId: anchor ? sha256Hex(anchor.toLowerCase()) : null }] : [];
  });
}

export function resolveReferences(files: readonly {
  file: SourceFile; records: EvidenceRecord[]; links: ReturnType<typeof referenceKeys>;
}[]) {
  const paths = new Map(files.map(entry => [sha256Hex(entry.file.path), entry]));
  const inbound = new Map<string, number>();
  const edges = files.map(({ links }) => links.map(({ pathId, anchorId }) => {
    const dest = paths.get(pathId);
    if (!dest) return { state: 'missing' as const, target: null };
    const hits = anchorId ? dest.records.filter((record, i) => {
      if (record.kind === 'section' && record.sourceId === dest.records[i - 1]?.sourceId) return false;
      return sha256Hex(terms(record.title).join('-')) === anchorId;
    }) : [];
    if (anchorId && hits.length !== 1) {
      return { state: hits.length ? 'ambiguous' as const : 'missing' as const, target: null };
    }
    inbound.set(pathId, (inbound.get(pathId) ?? 0) + 1);
    return { state: 'resolved' as const, target: hits[0]?.id ?? pathId };
  }));
  return files.map((entry, i) => ({ edges: edges[i]!, inbound: inbound.get(sha256Hex(entry.file.path)) ?? 0 }));
}
