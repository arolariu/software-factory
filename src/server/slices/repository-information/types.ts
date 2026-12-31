import type { InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import type { InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import type SQLite from 'better-sqlite3';
import type { githubPublication } from './github-publication.js';
import type { queryPolicyVersion, rank, rankingAdapter } from './ranking.js';
import type { packStore } from './packs.js';
import type { IndexedFile } from './shards.js';

export interface EmbeddingBatch {
  input_ids: number[][];
  attention_mask: number[][];
}

export interface PassageBudget {
  maxTokens: number;
  countTokens(text: string): number;
}

export interface PassageEncoder {
  descriptor: Readonly<InformationManifestDto['indexMetadata']['embedding']>;
  budget: PassageBudget;
  /** One file per call: dynamic quantization makes the batch part of the recipe. */
  encode(texts: readonly string[], signal: AbortSignal): Promise<readonly Float32Array[]>;
}

export interface EmbeddingLease extends PassageEncoder {
  query(text: string, signal: AbortSignal): Promise<Float32Array>;
  similarity(a: Float32Array, b: Float32Array): number;
  release(): Promise<void>;
}

export interface SourceObservation {
  writable?: boolean | undefined;
  ref?: string;
}

export interface InformationDeps {
  db: SQLite.Database;
  embedding: {
    descriptor: PassageEncoder['descriptor'];
    pack?: EmbeddingRecipe;
    readonly ranking?: RankingAdapter;
    forConnection?(id: string, model?: string): InformationDeps['embedding'];
    // An indexing-only adapter can supply passages, never semantic observations.
    open(signal: AbortSignal): Promise<PassageEncoder & Partial<EmbeddingLease>>;
    close?(): Promise<void>;
  };
  packs?: ReturnType<typeof packStore>;
  bindings?(owner: Requester): readonly { id: string; generation: number; host: string; repositoryId: string }[];
  sessionOwner?(session: string): Requester | null;
  localGeneration?(owner: Requester, id: string): number | undefined;
  access(owner: Requester, id: string, observed?: (fields: SourceObservation) => void): Promise<{
    reader: SourceReader;
    git: ReturnType<typeof githubPublication>;
    author: string;
    // Missing permission never authorizes a write, but is not a confirmed revocation.
    writable: boolean | undefined;
    generation: number;
    host?: string;
  }>;
}

export interface SourcePin {
  repositoryId: string;
  ref: string;
  commit: string;
}

export interface SourceFile {
  path: string;
  blob: string;
  size: number;
}

export interface PackFile {
  readonly kind?: 'model';
  readonly name: string;
  readonly source: string;
  readonly revision: string;
  readonly license: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface EmbeddingRecipe extends Pack {
  readonly descriptor: PassageEncoder['descriptor'];
  readonly graph: string;
  readonly hidden: number;
  readonly pooling: 'cls' | 'mean';
  readonly pad: number;
  readonly queryPrefix: string;
  readonly passagePrefix: string;
  readonly maxTokens: number;
  readonly batch: number;
  readonly notice: { bytes: number; sha256: string; copyright: string };
}

export interface Pack {
  readonly id: string;
  readonly label: string;
  readonly version: number;
  readonly files: readonly PackFile[];
}

export type LanguagePack = Pack & {
  readonly suffixes: readonly string[];
  readonly ignoreCase: boolean;
} & (
  | { readonly adapter: 'markdown'; readonly imports: false; readonly files: readonly [] }
  | { readonly adapter: 'tree-sitter'; readonly imports: boolean; readonly abi: number;
      readonly files: readonly [grammar: PackFile, rules: PackFile] }
);

export interface SourceReader {
  pin(signal: AbortSignal, observed?: (fields: SourceObservation) => void): Promise<SourcePin>;
  list(pin: SourcePin, signal: AbortSignal): Promise<readonly SourceFile[]>;
  read(pin: SourcePin, file: SourceFile, signal: AbortSignal): Promise<Uint8Array>;
  preload?(files: readonly SourceFile[], signal: AbortSignal): Promise<void>;
}

export type EvidenceRecord = IndexedFile['records'][number];

export interface EvidenceQuery {
  text: string;
  expanded?: readonly string[];
  excluded?: readonly string[];
  limit?: number;
}

export interface RetrievalPolicy {
  readonly exact: boolean;
  readonly lexical: boolean;
  readonly semantic: boolean;
  readonly graph: boolean;
  readonly perChannel: number;
  readonly graphSeeds: number;
  readonly graphFanOut: number;
}

export type RankingAdapter = ReturnType<typeof rankingAdapter>;

export interface RankingPolicy {
  readonly version: typeof queryPolicyVersion;
  readonly model: string;
  readonly weights: Readonly<Record<'exact' | 'lexical' | 'semantic', number>>;
  readonly constant: number;
  readonly limit: number;
  readonly threshold: number;
  readonly corroboration: number;
  readonly corroborationRank: number;
}

type NameMatch = 'literal' | 'folded' | 'suffix' | null;

export interface EvidenceCandidate extends Pick<EvidenceRecord, 'id' | 'sourceId' | 'start' | 'end' | 'kind' | 'title'> {
  path: string;
  duplicateKey: string;
  signature?: string;
  nameMatch: NameMatch;
  expandedNameMatch: NameMatch;
  lexical: {
    documents: number;
    length: number;
    terms: readonly { term: string; frequency: number; documents: number; original: boolean; expanded: boolean }[];
  };
  observations: readonly {
    channel: 'exact' | 'lexical' | 'semantic' | 'graph';
    rank: number;
    score: number;
    originId?: string;
  }[];
}

export interface CandidateResult {
  snapshot: string | null;
  reason: InformationStatusDto['reason'] | 'NOT_INDEXED' | 'BUILDING' | 'STALE' | 'EMPTY' | 'NO_MATCH';
  candidates: readonly EvidenceCandidate[];
}

export interface EvidenceResult extends ReturnType<typeof rank> {
  snapshot: string | null;
  reason: CandidateResult['reason'] | 'BELOW_THRESHOLD';
}

export interface EvidenceSelection {
  snapshot: string;
  id: string;
  excluded?: readonly string[];
}

export interface ResolvedEvidence extends Pick<EvidenceCandidate, 'id' | 'path' | 'start' | 'end' | 'kind'> {
  snapshot: string;
  commit: string;
  blob: string;
  text: string;
}

export class SourceFailure extends Error {
  readonly code: 'STALE' | 'UNVERIFIED';
  constructor(code: 'STALE' | 'UNVERIFIED', message: string) {
    super(message);
    this.code = code;
  }
}

// One identity per live binding, including its cold and queued readers.
export interface SnapshotKey {
  id: string;
  owner: string;
  digest: string;
  model: string;
  binding: {
    principal: string;
    generation: number;
    key: string;
    refDigest: string;
    pinDigest: string;
    head: string | null;
  };
}

export interface Corpus {
  readonly entries: readonly {
    readonly file: Readonly<SourceFile>;
    readonly record: Readonly<EvidenceRecord>;
    readonly duplicateKey: string;
    readonly exclusionKey: number;
  }[];
  readonly bytes: number;
  lookup(id: string): Corpus['entries'][number] | undefined;
  targets(entry: Corpus['entries'][number]): readonly Corpus['entries'][number][];
  named(leaf: string): Iterable<readonly { idx: number }[]>;
  documents(term: string): number;
  lexical(terms: readonly string[]): Iterable<readonly { idx: number; score: number }[]>;
  score(index: number, query: Float32Array, similarity: EmbeddingLease['similarity'] | { queryNorm: number }): number;
  close(): void;
}

export interface ExtractedFile {
  file: SourceFile;
  records: EvidenceRecord[];
  links: { kind: 'link' | 'import'; url: string; start: number; end: number;
    definition?: { start: number; end: number } }[];
  parseFailed?: boolean;
}

export type AnalyzedFile = Pick<IndexedFile, 'file' | 'records' | 'links'>;
export type FileFacts = Pick<AnalyzedFile, 'file' | 'links'> & {
  records: (Extract<EvidenceRecord, { kind: 'declaration' }> | Omit<Extract<EvidenceRecord, { kind: 'section' }>, 'digest'>)[];
};
export interface ResolvedGraph {
  entries: Pick<IndexedFile, 'edges' | 'inbound'>[];
  coverage: Omit<InformationManifestDto['indexMetadata']['counts']['coverage'], 'malformed'>;
}

export type SnapshotTree = ReadonlyMap<string, string>;

export interface BuildResult {
  kind: 'prepared' | 'unchanged';
  tree: SnapshotTree;
  manifest: InformationManifestDto;
  files: readonly IndexedFile[];
}
