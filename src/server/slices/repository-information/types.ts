import type { InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import type { Requester } from '../../../shared/core/types.js';
import type SQLite from 'better-sqlite3';
import type { githubPublication } from './github-publication.js';
import type { packStore } from './packs.js';
import type { IndexedFile } from './shards.js';

export interface InformationDeps {
  db: SQLite.Database;
  packs?: ReturnType<typeof packStore>;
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

export interface PackFile {
  readonly name: string;
  readonly source: string;
  readonly revision: string;
  readonly license: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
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
  pin(signal: AbortSignal): Promise<SourcePin>;
  list(pin: SourcePin, signal: AbortSignal): Promise<readonly SourceFile[]>;
  read(pin: SourcePin, file: SourceFile, signal: AbortSignal): Promise<Uint8Array>;
  preload?(files: readonly SourceFile[], signal: AbortSignal): Promise<void>;
}

export type EvidenceRecord = IndexedFile['records'][number];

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
