import { RUN_FILES_LINES_PER_PAGE } from './constants.js';
import type { ParsedDiffLine } from './diff-lines.js';
import type { LivePull, Piece } from './model.js';

type Finding = NonNullable<Piece['review']>['findings'][number];
export type FileJump = { path: string; head: string; base: string; fileId: string; line?: number };

export function pageFor(index: number) {
  return Math.floor(index / RUN_FILES_LINES_PER_PAGE);
}

export function correspondingIndex(lines: readonly ParsedDiffLine[], newLine: number | null): number | null {
  if (newLine === null) return null;
  const index = lines.findIndex((line) => line.newLine === newLine);
  return index < 0 ? null : index;
}

export function hunks(lines: readonly ParsedDiffLine[]) {
  return lines.flatMap((line, index) => line.kind === 'hunk' ? [index] : []);
}

export function matchesInFile(lines: readonly ParsedDiffLine[], query: string) {
  const matches: { index: number; offset: number }[] = [];
  if (query) lines.forEach(({ text }, index) => {
    for (let offset = text.indexOf(query); offset !== -1; offset = text.indexOf(query, offset + query.length)) {
      matches.push({ index, offset });
    }
  });
  return matches;
}

export function findingJump(piece: Piece, finding: Finding, pull: LivePull): FileJump | null {
  const pr = piece.pr;
  if (!pr || pr.number !== pull.number || pr.url !== pull.url || !pr.headSha || pr.headSha !== pull.headSha) return null;
  const file = pull.files.find((entry) => entry.path === finding.path);
  if (!file?.fileId || !file.fileProof || !pull.baseSnapshot) return null;
  return { path: file.path, head: pull.headSha, base: pull.baseSnapshot, fileId: file.fileId,
    ...(finding.line && finding.line > 0 && { line: finding.line }) };
}
