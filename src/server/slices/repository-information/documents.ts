import { posix } from 'node:path';
import { marked } from 'marked';
import { sha256Hex } from '../../core/security/digest.js';
import { evidenceIds, terms } from './lexical.js';
import type { ExtractedFile, SourceFile } from './types.js';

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
      chain.push(token.text.slice(0, 256));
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
  const result: ExtractedFile = { file, records: [], inputs: [], links };
  for (const [index, section] of starts.entries()) {
    const stop = starts[index + 1]?.offset ?? bytes.length;
    let start = section.offset;
    let part = 0;
    while (start < stop) {
      let end = Math.min(stop, start + 4096);
      while (end < stop && (bytes[end]! & 0xc0) === 0x80) end--;
      const input = bytes.subarray(start, end).toString();
      const ids = evidenceIds(file.path, `${section.key}:${part++}`, file.blob, start, end);
      result.records.push({ ...ids, title: section.title, kind: 'section', start, end, terms: terms(input) });
      result.inputs.push(input);
      start = end;
    }
  }
  return result;
}

interface ReferenceEdge {
  from: string;
  state: 'resolved' | 'ambiguous' | 'missing';
  target: string | null;
}

export function resolveReferences(files: readonly Pick<ExtractedFile, 'file' | 'records' | 'links'>[]): ReferenceEdge[] {
  const paths = new Map(files.map(entry => [entry.file.path, entry.records]));
  const edges: ReferenceEdge[] = [];
  for (const { file, links } of files) {
    for (const link of links) {
      const [relative, anchor] = link.split('#');
      const path = relative ? posix.join(posix.dirname(file.path), relative) : file.path;
      const records = paths.get(path);
      const from = sha256Hex(file.path);
      if (!anchor || !records) {
        edges.push({ from, state: records ? 'resolved' : 'missing', target: records ? sha256Hex(path) : null });
        continue;
      }
      const hits = records.filter(record => terms(record.title).join('-') === anchor.toLowerCase());
      const state = hits.length === 1 ? 'resolved' : hits.length ? 'ambiguous' : 'missing';
      edges.push({ from, state, target: state === 'resolved' ? hits[0]!.id : null });
    }
  }
  return edges;
}
