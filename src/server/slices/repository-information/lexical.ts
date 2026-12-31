import { sha256Hex } from '../../core/security/digest.js';
import { bound } from '../../../shared/slices/repository-information/limits.js';

// `und` can resolve to a different host locale on each installation.
const words = new Intl.Segmenter('en', { granularity: 'word' });
const maxTermLength = 64;
const identifier = /[\p{L}\p{M}\p{N}_$]+/gu;
const original = /^[\p{L}_$][\p{L}\p{M}\p{N}_$]{0,255}$/u;

export function wordBoundary(text: string, offset: number) {
  const word = words.segment(text).containing(offset);
  return word?.isWordLike && word.segment.length <= maxTermLength ? word.index : offset;
}

function validTerm(term: string) {
  return term.length <= maxTermLength && /^[\p{L}\p{M}\p{N}_$]+$/u.test(term) && /[\p{L}\p{N}]/u.test(term);
}

export function validTerms(terms: string[], signature?: string) {
  if (terms.every(validTerm)) return true;
  if (!signature) return false;
  const exact = new Set(signature.match(identifier));
  return terms.every(term => validTerm(term) || (original.test(term) && exact.has(term)));
}

function pieces(word: string) {
  const split = word.normalize('NFKC')
    .replace(/(\p{Ll})(\p{Lu})|(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1$3 $2$4')
    .replace(/(\p{L})(\p{N})|(\p{N})(\p{L})/gu, '$1$3 $2$4');
  return split.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
}

export function* originalWords(text: string) {
  for (const { segment, isWordLike } of words.segment(text)) {
    if (isWordLike) yield segment;
  }
}

// ICU leaves some runs (notably Hangul) intact. Bound the fallback to one bigram per adjacent pair.
function segmented(text: string) {
  const terms: string[] = [];
  for (const segment of originalWords(text)) {
    for (const word of pieces(segment)) {
      if (word.length <= maxTermLength) terms.push(word);
      else {
        const chars = Array.from(word);
        for (let i = 1; i < chars.length; i++) {
          const pair = chars[i - 1]! + chars[i]!;
          if (validTerm(pair)) terms.push(pair);
        }
      }
    }
  }
  return terms;
}

export function tokens(text: string): string[] {
  return (text.match(identifier) ?? []).flatMap(word => {
    const aliases = new Set([word, word.normalize('NFKC').toLowerCase(), ...segmented(word)]);
    for (const part of pieces(word)) aliases.add(part);
    return [...aliases].filter(term => validTerm(term) || (term === word && original.test(word)));
  });
}

export function proseTerms(text: string): string[] {
  const terms: string[] = [];
  for (const segment of originalWords(text)) {
    if (/[_$]|\p{Ll}\p{Lu}/u.test(segment) && segment.length <= maxTermLength) terms.push(...tokens(segment).filter(validTerm));
    else for (const part of pieces(segment)) {
      if (part.length <= maxTermLength) terms.push(part);
      else terms.push(...segmented(part));
    }
  }
  return terms;
}

export function lexical(terms: string[]) {
  const frequencies = new Map<string, number>();
  for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  bound('Lexical terms', 'items', frequencies.size, 512);
  return { terms: [...frequencies.keys()], frequencies: [...frequencies.values()], length: terms.length };
}

// Both parsers return UTF-16 indices. Convert a file once rather than re-encoding every prefix.
export function byteOffsets(text: string) {
  const offsets = new Uint32Array(text.length + 1);
  let index = 0, bytes = 0;
  for (const char of text) {
    index += char.length;
    bytes += Buffer.byteLength(char);
    offsets[index] = bytes;
  }
  return (index: number) => offsets[index]!;
}

export function evidenceIds(path: string, key: string, blob: string, start: number, end: number) {
  const sourceId = sha256Hex(JSON.stringify([path, key]));
  return { sourceId, id: evidenceId(sourceId, blob, start, end) };
}

export function evidenceId(sourceId: string, blob: string, start: number, end: number) {
  return sha256Hex(JSON.stringify([sourceId, blob, start, end]));
}
