import type { EvidenceCandidate, EvidenceQuery, RankingPolicy } from './types.js';

const identifier = /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{M}\p{N}_$]*)*$/u;
type Admission = Pick<RankingPolicy, 'threshold' | 'corroboration' | 'corroborationRank'> & { version: number };

function quotedNames(text: string) {
  // Only backticks can touch surrounding words. Check both edges while matching
  // so an apostrophe cannot consume the opening quote of a later name.
  const pairs = /(?<![`"'])(?:`[^`"'\r\n]+`|(?<![\p{L}\p{M}\p{N}_$])(["'])[^`"'\r\n]+\1(?![\p{L}\p{M}\p{N}_$]))(?![`"'])/gu;
  const names = [];
  for (const match of text.matchAll(pairs)) {
    // Discard escaped pairs together; their closing mark is not a new opener.
    if (text[match.index - 1] === '\\' || match[0].includes('\\')) continue;
    names.push({ name: match[0].slice(1, -1), start: match.index + 1 });
  }
  return names;
}

function lookup(text: string) {
  const trimmed = text.trim();
  const name = /^([`"'])(.+)\1$/u.exec(trimmed)?.[2] ?? trimmed;
  return identifier.test(name) ? name : null;
}

function named(query: EvidenceQuery, candidate: EvidenceCandidate) {
  const { title, nameMatch, expandedNameMatch } = candidate;
  const name = lookup(query.text);
  if (nameMatch === 'literal' && name === title) return 'direct';
  if (nameMatch && name) return 'related';
  if (nameMatch && quotedNames(query.text).some(match => match.name === title)) return 'related';
  if (expandedNameMatch && query.expanded?.some(term => lookup(term) === title)) return 'related';
  return null;
}

function fold(term: string) {
  return term.normalize('NFKC').toLowerCase();
}

function originalOverlap(text: string, lexical: EvidenceCandidate['lexical']) {
  // Count distinct original words, not repetitions, generated aliases or expansions.
  const words = new Set(fold(text).match(/[\p{L}\p{M}\p{N}_$]+/gu));
  const matched = new Set<string>();
  const rare = new Set<string>();
  let specific = false;
  for (const item of lexical.terms) {
    const term = fold(item.term);
    if (!item.original || !words.has(term)) continue;
    matched.add(term);
    if (item.documents <= lexical.documents / 4) rare.add(term);
    if (item.documents <= lexical.documents / 8) specific = true;
  }
  return { words, matched, rare, specific };
}

function lexicalSupport(text: string, { lexical, observations }: EvidenceCandidate, policy: Admission) {
  if (!observations.some(o => o.channel === 'lexical' && o.rank <= policy.corroborationRank)) return false;
  const { words, matched, rare, specific } = originalOverlap(text, lexical);
  if (!rare.size) return false;
  if (rare.size >= 2 && matched.size === words.size) return true;
  // For partial overlap, require a substantial share and independent agreement.
  if (policy.version !== 2 && rare.size === 1 && (!specific || words.size > 3)) return false;
  if (words.size > 3 && matched.size < words.size * 0.4) return false;
  return observations.some(o => o.channel === 'semantic' && o.rank <= policy.corroborationRank &&
    Number.isFinite(o.score) && o.score >= policy.corroboration);
}

export function classify(query: EvidenceQuery, candidate: EvidenceCandidate, policy: Admission): 'direct' | 'related' | null {
  if (!query.text.trim() || candidate.observations.every(o => o.channel === 'graph')) return null;
  if (candidate.kind === 'declaration') {
    const support = named(query, candidate);
    if (support) return support;
  }
  if (policy.version !== 2 && !/[\p{L}\p{N}]/u.test(query.text)) return null;
  // Strong meaning can cross scripts without a single shared word. Rank alone
  // is insufficient: even an entirely unrelated corpus has a first neighbour.
  if (candidate.observations.some(o => o.channel === 'semantic' && Number.isFinite(o.score) && o.score >= policy.threshold)) {
    return 'related';
  }
  return lexicalSupport(query.text, candidate, policy) ? 'related' : null;
}

export function nameGaps(text: string, hits: readonly EvidenceCandidate[]) {
  const names = [];
  for (const hit of hits) {
    // Passage text is not in a candidate. Its title and matched term projection
    // cannot prove that a name is absent from the returned evidence.
    if (hit.kind !== 'declaration' || !hit.signature) return [];
    // A visible member such as A.B in X.A.B is not an exact identity, but
    // neither is it absent. Dots bound complete components, not substrings.
    for (const [name] of hit.signature.matchAll(/[\p{L}\p{M}\p{N}_$.]+/gu)) names.push(`.${fold(name)}.`);
  }
  const gaps = [];
  for (const { name, start } of quotedNames(text)) {
    const component = `.${fold(name)}.`;
    if (!identifier.test(name) || names.some(material => material.includes(component))) continue;
    gaps.push({ start, end: start + name.length });
  }
  return gaps;
}
