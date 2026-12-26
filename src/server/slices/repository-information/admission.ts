import { terms } from './lexical.js';
import type { EvidenceQuery, EvidenceRecord } from './types.js';

const filler = new Set(('a an and are can do does for from how i in is it my of or the to what where which with not ' +
  'on this that why was will be after at should when many much as if we by has have under').split(' '));
const generic = new Set('issue issues job jobs repository repositories file files'.split(' '));
const workflow = new Set('add create get import open queue send sync synchronize use'.split(' '));

// Preserve offsets in the original string. Only report unambiguous arguments,
// not a list of every word missing from a passage.
function namedSpans(text: string) {
  const pattern = /`([\p{L}\p{N}_]+)`|\b(?:add|enable)\s+([\p{L}\p{N}_]+)(?=\s+(?:sync|integration)\b)|\b(?:sync|synchronize|integrate)\s+(?:issues?\s+)?with\s+([\p{L}\p{N}_]+)(?=\s*$|[?.!,]$)/giu;
  const spans = [];
  for (const match of text.matchAll(pattern)) {
    const name = match[1] ?? match[2] ?? match[3]!;
    const start = match.index + match[0].lastIndexOf(name);
    spans.push({ start, end: start + name.length, term: name.normalize('NFKC').toLowerCase() });
  }
  return spans;
}

export function analyzeQuery(query: EvidenceQuery) {
  const text = query.text.trim().normalize('NFKC');
  const names = namedSpans(query.text);
  const original = text.match(/[\p{L}\p{N}_]+(?:\.[\p{L}\p{N}_]+)*/gu) ?? [];
  const normalized = original.map(word => word.toLowerCase()).filter(word => !filler.has(word));
  const required = [...new Set([...normalized, ...names.map(name => name.term)])];
  const specific = required.filter(word => !generic.has(word) && !workflow.has(word));
  const words = terms([text, ...(query.expanded ?? [])].join(' ')).filter(word => !filler.has(word)).slice(0, 64);
  const expanded = query.expanded?.map(name => name.normalize('NFKC').toLowerCase()) ?? [];
  const constrained = names.length > 0 || original.some(word => /[_.]|\p{Ll}\p{Lu}/u.test(word));
  return { text, names, required, specific, words, expanded, constrained };
}

type Analysis = ReturnType<typeof analyzeQuery>;

export function classify(record: EvidenceRecord, query: Analysis, semantic: number) {
  const { required, specific, expanded, constrained } = query;
  if (!required.length || required.every(word => generic.has(word))) return null;
  const matches = (word: string) => record.terms.includes(word);
  if (required.every(matches)) return 'direct';
  if (required.length === 1) {
    if (record.kind === 'declaration' && expanded.includes(record.title.toLowerCase())) return 'related';
    return null;
  }
  if (specific.some(matches)) return 'related';
  if (!constrained && specific.length >= 2 && semantic >= 0.65) return 'related';
  return null;
}

export function supportFor(selected: { record: EvidenceRecord; hit: { support: 'direct' | 'related' } }[],
  names: Analysis['names'] = []) {
  const direct = selected.some(item => item.hit.support === 'direct');
  const support = direct ? 'direct' as const : selected.length ? 'related' as const : 'none' as const;
  const warning = support === 'related' ? 'PARTIAL_EVIDENCE' as const : null;
  const gaps = warning ? names.filter(({ term }) => !selected.some(item => item.record.terms.includes(term)))
    .map(({ start, end }) => ({ start, end })) : [];
  return { queryPolicyVersion: 1, support, warning, gaps };
}
