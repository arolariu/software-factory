import { informationLimits as limits } from '../../../shared/slices/repository-information/configuration.js';
import { canonicalJson } from '../../core/security/digest.js';
import { classify, nameGaps, queryWords } from './admission.js';
import type { EvidenceCandidate, EvidenceQuery, PassageEncoder, RankingAdapter, RankingPolicy, RetrievalPolicy } from './types.js';

type Observation = EvidenceCandidate['observations'][number];
type Floors = Pick<RankingPolicy, 'threshold' | 'corroboration'>;

interface RankedEvidence {
  hits: readonly (EvidenceCandidate & { support: 'direct' | 'related' })[];
  support: 'direct' | 'related' | 'none';
  warning: 'PARTIAL_EVIDENCE' | null;
  gaps: readonly { start: number; end: number }[];
  rejected: number;
  queryPolicyVersion: number;
}

export const queryPolicyVersion = 4;
const strength = { literal: 3, folded: 2, suffix: 1 };
const fusionDefaults = { constant: 60, weights: { exact: 1, lexical: 1, semantic: 1 } };

// Lower scores require independent lexical agreement. Policy changes can
// tighten these floors, not turn "nearest" into evidence for every query.
const calibration = new Map<string, Floors>([
  ['granite', { threshold: 0.79, corroboration: 0.74 }],
  ['granite311', { threshold: 0.84, corroboration: 0.79 }],
  ['bekko8', { threshold: 0.38, corroboration: 0.25 }],
  ['bekko25', { threshold: 0.39, corroboration: 0.27 }],
]);

function fields(value: object, names: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === names.length && keys.every(key => names.includes(key));
}

function bounded(value: number, minimum: number, maximum: number) {
  return Number.isFinite(value) && value >= minimum && value <= maximum;
}

function checkedWeights(input: RankingPolicy['weights'], channels?: RetrievalPolicy) {
  const names = ['exact', 'lexical', 'semantic'] as const;
  if (!fields(input, names)) throw new RangeError('INVALID_REQUEST');
  const { exact, lexical, semantic } = input;
  const weights = { exact, lexical, semantic };
  if (!(exact || lexical || semantic)) throw new RangeError('INVALID_REQUEST');
  for (const channel of names) {
    const weight = weights[channel];
    if ((weight !== 0 && !bounded(weight, limits.weight.minimum, limits.weight.maximum)) ||
      (channels && channels[channel] !== (weight > 0))) {
      throw new RangeError('INVALID_REQUEST');
    }
  }
  return Object.freeze(weights);
}

function checked(input: RankingPolicy, channels: RetrievalPolicy | undefined, profiles: ReadonlyMap<string, Floors>): RankingPolicy {
  if (!fields(input, ['version', 'model', 'weights', 'constant', 'limit', 'threshold', 'corroboration', 'corroborationRank'])) {
    throw new RangeError('INVALID_REQUEST');
  }
  const { version, model, constant, limit, threshold, corroboration, corroborationRank } = input;
  const floor = profiles.get(model);
  if (version !== queryPolicyVersion || !floor || !bounded(threshold, floor.threshold, limits.scoreMaximum) ||
    !bounded(corroboration, floor.corroboration, threshold) ||
    !Number.isInteger(constant) || !bounded(constant, limits.constant.minimum, limits.constant.maximum) ||
    !Number.isInteger(limit) || !bounded(limit, limits.limit.minimum, limits.limit.maximum) ||
    !Number.isInteger(corroborationRank) || !bounded(corroborationRank, limits.corroborationRank.minimum,
      limits.corroborationRank.maximum)) throw new RangeError('INVALID_REQUEST');
  const weights = checkedWeights(input.weights, channels);
  return Object.freeze({ version, model, weights, constant, limit, threshold, corroboration, corroborationRank });
}

function defaults(model: string, channels: RetrievalPolicy | undefined, profiles: ReadonlyMap<string, Floors>): RankingPolicy {
  const floors = profiles.get(model);
  if (!floors) throw new RangeError('INVALID_REQUEST');
  const weights = channels ? { exact: +channels.exact, lexical: +channels.lexical, semantic: +channels.semantic } :
    fusionDefaults.weights;
  return checked({
    version: queryPolicyVersion, model, weights, constant: fusionDefaults.constant, limit: 8, ...floors, corroborationRank: 2,
  }, channels, profiles);
}

export function checkedRankingPolicy(input: RankingPolicy, channels?: RetrievalPolicy) {
  return checked(input, channels, calibration);
}

export function defaultRankingPolicy(model: string, channels?: RetrievalPolicy) {
  return defaults(model, channels, calibration);
}

// A server-supplied encoder may bind its own immutable profile, never extend the release catalog.
export function rankingAdapter(descriptor: PassageEncoder['descriptor'], { model, threshold, corroboration }: Floors & Pick<RankingPolicy, 'model'>) {
  if (!model || calibration.has(model) || !bounded(threshold, 0, 1) ||
    !bounded(corroboration, 0, threshold) || !corroboration) throw new RangeError('INVALID_REQUEST');
  const pin = canonicalJson(descriptor);
  const profiles = new Map([[model, { threshold, corroboration }]]);
  return Object.freeze({
    model,
    matches: (candidate: string) => candidate === pin,
    defaults: (channels?: RetrievalPolicy) => defaults(model, channels, profiles),
    checked: (input: RankingPolicy, channels?: RetrievalPolicy) => checked(input, channels, profiles),
  });
}

function namePriority({ nameMatch, expandedNameMatch }: EvidenceCandidate) {
  if (nameMatch) return 3 + strength[nameMatch];
  return expandedNameMatch ? strength[expandedNameMatch] : 0;
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function groupById(candidates: readonly EvidenceCandidate[]) {
  const groups = new Map<string, { hit: EvidenceCandidate; best: Map<string, Observation> }>();
  for (const hit of candidates) {
    const group = groups.get(hit.id) ?? { hit, best: new Map<string, Observation>() };
    groups.set(hit.id, group);
    for (const item of hit.observations) {
      // Preserve distinct link origins for resolution, not as extra votes.
      const key = item.channel === 'graph' ? `graph:${item.originId}` : item.channel;
      const previous = group.best.get(key);
      if (!previous || item.rank < previous.rank || (item.rank === previous.rank && item.score > previous.score)) {
        group.best.set(key, item);
      }
    }
  }
  return groups.values();
}

function score(hit: EvidenceCandidate, best: ReadonlyMap<string, Observation>, policy: Pick<RankingPolicy, 'weights' | 'constant'>) {
  const observations = [...best]
    .sort(([keyA, a], [keyB, b]) => a.rank - b.rank || compare(keyA, keyB))
    .map(([, item]) => item);
  let numerator = 0n, denominator = 1n;
  let graph = Number.MAX_SAFE_INTEGER;
  for (const { channel, rank } of observations) {
    // A link derives from a direct seed. Use it for navigation after direct RRF.
    if (channel === 'graph') graph = Math.min(graph, rank);
    else {
      const weight = policy.weights[channel];
      if (!weight) throw new RangeError('INVALID_REQUEST');
      // The validated decimal weights (0.01–100) never use exponent notation.
      // Sum at most three fractions exactly so roundoff cannot decide a tie.
      const [whole, decimals = ''] = String(weight).split('.');
      const divisor = BigInt(policy.constant + rank) * 10n ** BigInt(decimals.length);
      numerator = numerator * divisor + BigInt(whole + decimals) * denominator;
      denominator *= divisor;
    }
  }
  return { hit: { ...hit, observations }, name: namePriority(hit), numerator, denominator, graph };
}

function select<T extends ReturnType<typeof score>>(ranked: T[]) {
  ranked.sort((a, b) => b.name - a.name || Number(b.numerator * a.denominator - a.numerator * b.denominator) ||
    a.graph - b.graph || compare(a.hit.id, b.hit.id));

  const selected: T['hit'][] = [];
  const copies = new Set<string>();
  for (const { hit } of ranked) {
    if (copies.has(hit.duplicateKey)) continue;
    if (selected.some(other => other.path === hit.path && other.start < hit.end && hit.start < other.end)) continue;
    copies.add(hit.duplicateKey);
    selected.push(hit);
  }
  return selected;
}

export function selectCandidates(_query: EvidenceQuery, candidates: readonly EvidenceCandidate[],
  input?: RankingPolicy, adapter?: RankingAdapter): readonly EvidenceCandidate[] {
  // Pre-admission ordering needs no model, threshold or result limit.
  const policy = input === undefined ? fusionDefaults : (adapter ? adapter.checked : checkedRankingPolicy)(input);
  return select(Array.from(groupById(candidates), ({ hit, best }) => score(hit, best, policy)));
}

export function rank(query: EvidenceQuery, candidates: readonly EvidenceCandidate[], input: RankingPolicy, adapter?: RankingAdapter): RankedEvidence {
  const policy = (adapter ? adapter.checked : checkedRankingPolicy)(input);
  const { limit = policy.limit } = query;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('INVALID_REQUEST');
  const eligible = [];
  const words = queryWords(query.text);
  let rejected = 0;
  // Channel fragments of one ID can corroborate each other. A rejected ID
  // must not suppress an eligible copy or overlapping span.
  for (const { hit, best } of groupById(candidates)) {
    const item = score(hit, best, policy);
    const support = classify(query, item.hit, policy, words);
    if (support) eligible.push({ ...item, hit: { ...item.hit, support } });
    else rejected++;
  }
  const hits = select(eligible).slice(0, Math.min(policy.limit, limit));
  const support = hits.some(hit => hit.support === 'direct') ? 'direct' : hits.length ? 'related' : 'none';
  return {
    hits, support, rejected, queryPolicyVersion: policy.version,
    warning: support === 'related' ? 'PARTIAL_EVIDENCE' : null,
    gaps: support === 'related' ? nameGaps(query.text, hits) : [],
  };
}
