import type { InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import type { Requester } from '../../../shared/core/types.js';
import type SQLite from 'better-sqlite3';
import type { githubPublication } from './github-publication.js';

export interface InformationDeps {
  db: SQLite.Database;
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
  preload?(files: readonly SourceFile[], signal: AbortSignal): Promise<void>;
  pin(signal: AbortSignal): Promise<SourcePin>;
  list(pin: SourcePin, signal: AbortSignal): Promise<readonly SourceFile[]>;
  read(pin: SourcePin, file: SourceFile, signal: AbortSignal): Promise<Uint8Array>;
}

export interface EvidenceRecord {
  id: string;
  sourceId: string;
  title: string;
  start: number;
  end: number;
  kind: 'section' | 'declaration';
  terms: string[];
  signature?: string;
  declarationKind?: string;
  language?: 'typescript' | 'csharp';
}

export interface ExtractedFile {
  file: SourceFile;
  records: EvidenceRecord[];
  inputs: string[];
  links: string[];
  parseFailed?: boolean;
}

export interface EmbeddingModel {
  descriptor: InformationManifestDto['indexMetadata']['embedding'];
  embed(texts: readonly string[], signal: AbortSignal): Promise<readonly Float32Array[]>;
  parallel?(): { embed: EmbeddingModel['embed']; close(): Promise<void> };
}

export type SnapshotTree = ReadonlyMap<string, string>;

export interface EvidenceQuery {
  text: string;
  expanded?: readonly string[];
  excluded?: readonly string[];
  limit?: number;
}

export interface EvidenceSelection {
  snapshot: string;
  id: string;
  excluded?: readonly string[];
}
