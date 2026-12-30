import type { InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import type { InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import type SQLite from 'better-sqlite3';
import type { githubPublication } from './github-publication.js';
import type { rank } from './ranking.js';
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
  descriptor: EmbeddingModel['descriptor'];
  budget: PassageBudget;
  encode: EmbeddingModel['embed'];
}

export interface EmbeddingModel {
  readonly descriptor: Readonly<InformationManifestDto['indexMetadata']['embedding']>;
  readonly maxPassageTokens: number;
  countPassageTokens(text: string): number;
  /** One file per call: dynamic quantization makes the batch part of the recipe. */
  embed(texts: readonly string[], signal: AbortSignal): Promise<readonly Float32Array[]>;
  query(text: string, signal: AbortSignal): Promise<Float32Array>;
  similarity(a: Float32Array, b: Float32Array): number;
}

export interface InformationDeps {
  db: SQLite.Database;
  embedding: {
    descriptor: PassageEncoder['descriptor'];
    open(signal: AbortSignal): Promise<PassageEncoder & Pick<EmbeddingModel, 'query' | 'similarity'>>;
    close?(): Promise<void>;
  };
  localGeneration?(owner: Requester, id: string): number | undefined;
  access(owner: Requester, id: string, observedRef?: (ref: string) => void): Promise<{
    reader: SourceReader;
    git: ReturnType<typeof githubPublication>;
    author: string;
    writable: boolean;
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

export interface SourceReader {
  pin(signal: AbortSignal, observedRef?: (ref: string) => void): Promise<SourcePin>;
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
    readonly exclusionKey: string;
  }[];
  readonly bytes: number;
  lookup(id: string): Corpus['entries'][number] | undefined;
  targets(entry: Corpus['entries'][number]): readonly Corpus['entries'][number][];
  named(leaf: string): Iterable<readonly { idx: number }[]>;
  documents(term: string): number;
  lexical(terms: readonly string[]): Iterable<readonly { idx: number; score: number }[]>;
  score(index: number, query: Float32Array, similarity: EmbeddingModel['similarity'] | { queryNorm: number }): number;
  close(): void;
}

export interface ExtractedFile {
  file: SourceFile;
  records: EvidenceRecord[];
  links: { kind: 'link' | 'import'; url: string; start: number; end: number }[];
  parseFailed?: boolean;
  calls?: number;
}

export type AnalyzedFile = Pick<IndexedFile, 'file' | 'records' | 'links' | 'bindings'>;
export interface ApprovedUnit {
  path: string;
  text: string;
  targets: readonly Pick<EvidenceRecord, 'id' | 'start' | 'end'>[];
}
export type VerifiedReference = NonNullable<IndexedFile['bindings']>[number] & { source: string };
export interface ResolvedGraph {
  entries: Pick<IndexedFile, 'edges' | 'inbound'>[];
  coverage: Omit<InformationManifestDto['indexMetadata']['counts']['coverage'], 'malformed'>;
}

export type SnapshotTree = ReadonlyMap<string, string>;

export interface BuildResult {
  kind: 'prepared' | 'unchanged';
  tree: SnapshotTree;
  manifest: InformationManifestDto;
}
