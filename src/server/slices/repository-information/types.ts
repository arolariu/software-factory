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
