import { terms } from './lexical.js';
import type { EvidenceQuery, EvidenceRecord } from './types.js';

const filler = new Set(('a an and are can do does for from how i in is it my of or the to what where which with not ' +
  'on this that why was will be after at should when many much as if we by has have under').split(' '));
const generic = new Set('issue issues job jobs repository repositories file files'.split(' '));
const workflow = new Set('add create get import open queue send sync synchronize use'.split(' '));

export function cancellationTerm(word: string) {
  return word === 'cancel' || word === 'stop' || word === 'cancellation';
}

export function matchesObject(words: string[], objects: string[]) {
  return objects.some(word => words.includes(word) || words.includes(`${word}s`));
}

// Preserve offsets in the original string. Only report unambiguous arguments,
// not a list of every word missing from a passage.
function namedSpans(text: string) {
  const pattern = /`([^`\r\n]+)`|\b(?:add|enable)\s+([\p{L}\p{N}_]+)(?=\s+(?:sync|integration)\b)|\b(?:sync|synchronize|integrate)\s+(?:issues?\s+)?with\s+([\p{L}\p{N}_]+)(?=\s*$|[?.!,]$)/giu;
  const spans = [];
  for (const match of text.matchAll(pattern)) {
    const name = match[1] ?? match[2] ?? match[3]!;
    const start = match.index + (match[1] ? 1 : match[0].lastIndexOf(name));
    spans.push({ start, end: start + name.length, term: name.normalize('NFKC').toLowerCase() });
  }
  return spans;
}

export function analyzeQuery(query: EvidenceQuery) {
  const text = query.text.trim().normalize('NFKC');
  const names = namedSpans(query.text);
  const original = text.match(/[\p{L}\p{N}_$]+(?:\.[\p{L}\p{N}_$]+)*/gu) ?? [];
  const sequence = original.map(word => word.toLowerCase());
  const normalized = sequence.filter(word => !filler.has(word));
  const required = [...new Set([...normalized, ...names.map(name => name.term)])];
  const specific = required.filter(word => !generic.has(word) && !workflow.has(word));
  const words = terms([text, ...(query.expanded ?? [])].join(' ')).filter(word => !filler.has(word)).slice(0, 64);
  const expanded = query.expanded?.map(name => name.normalize('NFKC').toLowerCase()) ?? [];
  const constrained = names.length > 0 || original.some(word => /[_.$]|\p{Ll}\p{Lu}/u.test(word));
  const literals = new Set(names.map(name => name.term));
  const directional = sequence.includes('from') && sequence.includes('to');
  const direction = directional ? sequence.slice(Math.min(sequence.indexOf('from'), sequence.indexOf('to'))) : [];
  const objects = required.some(cancellationTerm) ? required.filter(word => !cancellationTerm(word) && word !== 'running') : [];
  return { text, names, required, specific, words, expanded, constrained, literals, direction, objects };
}

type Analysis = ReturnType<typeof analyzeQuery>;

function preservesDirection(record: EvidenceRecord, direction: string[]) {
  if (!direction.length) return true;
  const start = record.terms.indexOf(direction[0]!);
  return start >= 0 && direction.every((word, i) => record.terms[start + i] === word);
}

function containsName(record: EvidenceRecord, name: string) {
  if (record.signature) {
    const identifiers = record.signature.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_$.]+/gu);
    return identifiers?.some(id => id === name || id.endsWith(`.${name}`)) ?? false;
  }
  // A stored prose term can also be an alias of a longer identifier. Without
  // the source text, don't claim the shorter name in this ambiguous case.
  return record.terms.includes(name) && !record.terms.some(term => term !== name && term.includes(name));
}

function actionContext(record: EvidenceRecord, query: Analysis, semantic: number) {
  const action = record.terms.some(cancellationTerm);
  const object = matchesObject(record.terms, query.objects);
  if (record.kind === 'declaration') return action && object;
  return object || (action && !query.constrained && semantic >= 0.65);
}

export function classify(record: EvidenceRecord, query: Analysis, semantic: number) {
  const { required, specific, expanded, constrained } = query;
  if (!required.length || required.every(word => generic.has(word))) return null;
  const matches = (word: string) => query.literals.has(word) ? containsName(record, word) : record.terms.includes(word);
  if (required.every(matches) && preservesDirection(record, query.direction)) return 'direct';
  if (required.length === 1) {
    if (record.kind === 'declaration' && expanded.includes(record.title.toLowerCase())) return 'related';
    return null;
  }
  if (query.objects.length) return actionContext(record, query, semantic) ? 'related' : null;
  if (specific.some(matches)) return 'related';
  if (!constrained && specific.length >= 2 && semantic >= 0.65) return 'related';
  return null;
}

export function supportFor(selected: { record: EvidenceRecord; hit: { support: 'direct' | 'related' } }[],
  names: Analysis['names'] = []) {
  const direct = selected.some(item => item.hit.support === 'direct');
  const support = direct ? 'direct' as const : selected.length ? 'related' as const : 'none' as const;
  const warning = support === 'related' ? 'PARTIAL_EVIDENCE' as const : null;
  const gaps = warning ? names.filter(({ term }) => !selected.some(item => containsName(item.record, term)))
    .map(({ start, end }) => ({ start, end })) : [];
  return { queryPolicyVersion: 1, support, warning, gaps };
}
