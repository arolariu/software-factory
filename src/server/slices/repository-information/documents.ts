import { posix } from 'node:path';
import { marked } from 'marked';
import { parse, postprocess, preprocess } from 'micromark';
import { sha256Hex } from '../../core/security/digest.js';
import { evidenceIds, terms } from './lexical.js';
import type { EvidenceRecord, ExtractedFile, SourceFile } from './types.js';

function maskDestinations(text: string, heading = false) {
  const tokenizer = heading ? parse().text() : parse().document();
  const events = postprocess(tokenizer.write(preprocess()(text, undefined, true)));
  // Micromark counts UTF-16 offsets after removing the BOM. Evidence spans count original UTF-8 bytes.
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  let masked = '';
  let cursor = 0;
  for (const [event, token] of events) {
    if (event !== 'enter' || !['definition', 'resource', 'autolink'].includes(token.type)) continue;
    const start = token.start.offset + bom;
    const end = token.end.offset + bom;
    masked += text.slice(cursor, start);
    if (!heading) masked += ' '.repeat(Buffer.byteLength(text.slice(start, end)));
    cursor = end;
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
      chain.push(maskDestinations(token.text, true).trim().slice(0, 256));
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
