import { createHash, randomUUID } from 'node:crypto';
import { sha256Hex } from '../../core/security/digest.js';
import { sectionDigest } from './documents.js';
import { readEligible } from './inventory.js';
import { exclusions } from './retrieval.js';
import type {
  CandidateResult, Corpus, EvidenceCandidate, EvidenceSelection, ResolvedEvidence, SourcePin, SourceReader,
} from './types.js';

export class EvidenceFailure extends Error {
  readonly code: NonNullable<CandidateResult['reason']>;
  constructor(code: NonNullable<CandidateResult['reason']>) {
    super(code);
    this.code = code;
  }
}

const capacity = 8;
// Reserve 128 KiB per grant for 256 map slots, 64 origins, 256 required
// exclusion digests and overhead. Member and origin strings are shared.
export const grantBytes = capacity * 128 * 1024;

interface Grant {
  expires: number;
  required: readonly string[];
  members: ReadonlyMap<string, readonly string[] | null>;
}

// Owned by one cache entry. Never retain the corpus, lease, query, caller's
// candidates or the potentially corpus-sized set of equivalent exclusions.
export function queryGrants() {
  const grants = new Map<string, Grant>();
  function issue(matches: readonly EvidenceCandidate[], excluded: readonly string[] = []) {
    const members = new Map<string, readonly string[] | null>();
    for (const { id, observations } of matches) {
      const direct = observations.some(item => item.channel !== 'graph');
      members.set(id, direct ? null : observations.map(item => item.originId!));
    }
    const snapshot = randomUUID();
    if (grants.size === capacity) grants.delete(grants.keys().next().value!);
    grants.set(snapshot, { members, expires: Date.now() + 300_000, required: excluded.map(id => sha256Hex(id)) });
    return snapshot;
  }
  function check(snapshot: string) {
    const grant = grants.get(snapshot);
    if (!grant || Date.now() >= grant.expires) {
      grants.delete(snapshot);
      throw new EvidenceFailure('UNVERIFIED');
    }
    return grant;
  }
  return { issue, check, clear: () => grants.clear() };
}

export async function selected(corpus: Corpus, grant: Grant, selection: EvidenceSelection, signal: AbortSignal) {
  const { id, excluded = [] } = selection;
  const origins = grant.members.get(id);
  const submitted = new Set(excluded.map(value => sha256Hex(value)));
  if (origins === undefined || !grant.required.every(value => submitted.has(value))) throw new EvidenceFailure('ACCESS_DENIED');
  // A checked superset on this very same immutable corpus reconstructs
  // the union of the original and additional blocked keys in a single scan.
  const blocked = await exclusions(corpus, excluded, signal);
  function permitted(key: string) {
    const entry = corpus.lookup(key);
    return entry && !blocked.has(entry.exclusionKey) ? entry : undefined;
  }
  const entry = permitted(id);
  if (!entry || (origins && !origins.some(permitted))) throw new EvidenceFailure('ACCESS_DENIED');
  return entry;
}

export async function readSelection({ reader, pin }: { reader: SourceReader; pin: SourcePin },
  { file, record }: Corpus['entries'][number], snapshot: string, signal: AbortSignal): Promise<ResolvedEvidence> {
  const source = await readEligible(reader, pin, file, signal);
  const { path, blob, size } = file;
  // Verify the Git object ID too: a same-size substitution can still be valid UTF-8.
  if (source === null || createHash('sha1').update(`blob ${size}\0${source}`).digest('hex') !== blob) {
    throw new Error('UNVERIFIED');
  }
  const { id, start, end, kind } = record;
  const text = kind === 'section' ? Buffer.from(source).subarray(start, end).toString() : record.signature;
  if (kind === 'section' && sectionDigest(text) !== record.digest) throw new Error('UNVERIFIED');
  return { snapshot, id, path, commit: pin.commit, blob, start, end, kind, text };
}
