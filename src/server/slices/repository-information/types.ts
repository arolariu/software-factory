import type { InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import type { Requester } from '../../../shared/core/types.js';
import type SQLite from 'better-sqlite3';
import type { githubPublication } from './github-publication.js';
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
    open(signal: AbortSignal): Promise<PassageEncoder>;
    close?(): Promise<void>;
  };
  localGeneration?(owner: Requester, id: string): number | undefined;
  access(owner: Requester, id: string): Promise<{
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
  pin(signal: AbortSignal): Promise<SourcePin>;
  list(pin: SourcePin, signal: AbortSignal): Promise<readonly SourceFile[]>;
  read(pin: SourcePin, file: SourceFile, signal: AbortSignal): Promise<Uint8Array>;
  preload?(files: readonly SourceFile[], signal: AbortSignal): Promise<void>;
}

export type EvidenceRecord = IndexedFile['records'][number];

export interface Corpus {
  readonly entries: readonly {
    readonly file: Readonly<SourceFile>;
    readonly record: Readonly<EvidenceRecord>;
    readonly duplicateKey: string;
  }[];
  readonly bytes: number;
  score(index: number, query: Float32Array, similarity: EmbeddingModel['similarity']): number;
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
