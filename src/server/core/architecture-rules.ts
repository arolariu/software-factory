import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

/** Default maximum allowed line count for non-test, non-SQL implementation files under `src/`. */
export const DEFAULT_MAX_IMPLEMENTATION_LINES = 1000;

/** Directory names skipped during source-tree traversal. */
const IGNORED_DIRECTORY_NAMES = new Set([
  '.git',
  '.superpowers',
  'coverage',
  'dist',
  'node_modules',
  'target',
]);

/** Tier-relative files exempt from the implementation line-count ceiling. */
const LINE_LIMIT_EXEMPT_TIER_PATHS = new Set(['web/portal.css']);

/** Characters after which a `/` token begins a regular-expression literal rather than division. */
const REGEX_PRECEDING_CHARS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '^', '~',
]);

/** Keywords after which a `/` token begins a regular-expression literal rather than division. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return', 'throw', 'typeof', 'void', 'yield',
]);

/** Matches HTML comments or `<script>` blocks inside `.svelte` component files. */
const SVELTE_COMMENT_OR_SCRIPT_PATTERN = /<!--[\s\S]*?-->|<script\b[^>]*>([\s\S]*?)<\/script>/gi;

/** Matches static ESM `import ... from __STR_n__` and `export ... from __STR_n__` clauses after literal masking. */
const STATIC_FROM_CLAUSE_PATTERN =
  /(?:^|[^.$\w])(?:import|export)\s+(type\s+)?(\*(?:\s+as\s+[A-Za-z0-9_$]+)?|[A-Za-z0-9_$]+(?:\s*,\s*(?:\*\s+as\s+[A-Za-z0-9_$]+|\{[^;{}]*\}))?|\{[^;{}]*\})\s*from\s*__STR_(\d+)__/g;

/** Matches bare side-effect imports (`import __STR_n__`) and dynamic `import(__STR_n__)` expressions after literal masking. */
const DIRECT_IMPORT_PATTERN = /(?:^|[^.$\w])import\s*(?:\(\s*__STR_(\d+)__\s*\)|__STR_(\d+)__)/g;

/** Machine-readable rule identifiers emitted by {@link scanArchitectureViolations}. */
export type ArchitectureRuleId =
  | 'missing-scoped-dir'
  | 'max-file-lines'
  | 'no-barrel-index'
  | 'no-web-to-server-import'
  | 'no-core-or-shell-to-slices-import'
  | 'no-cross-slice-internal-import';

/** Single architectural invariant violation discovered while scanning source files. */
export interface ArchitectureViolation {
  /** Machine-readable identifier of the violated rule. */
  readonly rule: ArchitectureRuleId;
  /** POSIX-normalized path of the offending file or missing directory relative to `rootDir`. */
  readonly file: string;
  /** Actionable description of the violation. */
  readonly message: string;
  /** Offending module specifier when the violation originates from an import or re-export. */
  readonly importSpecifier?: string;
  /** Measured line count when `rule` is `'max-file-lines'`. */
  readonly lineCount?: number;
}

/** Configuration options for {@link scanArchitectureViolations}. */
export interface ScanArchitectureOptions {
  /** Root directory to inspect (either the repository root containing `src/` or `src/` itself). */
  readonly rootDir: string;
  /** Optional directory subset (relative to `rootDir`) enforced during incremental migration waves. */
  readonly scopedDirs?: readonly string[];
  /** Maximum permitted line count for non-test, non-SQL implementation files (defaults to `1000`). */
  readonly maxImplementationLines?: number;
}

interface ExtractedImport {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

function toPosix(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  return parts.at(-1) === '' ? parts.length - 1 : parts.length;
}

function isTestFile(fileName: string): boolean {
  return /\.(?:test|test-helper)\.[cm]?[jt]sx?$/.test(fileName);
}

function isCodeFile(fileName: string): boolean {
  return /\.(?:[cm]?[jt]sx?|svelte)$/.test(fileName);
}

function canStartRegexLiteral(maskedPrefix: string): boolean {
  const trimmed = maskedPrefix.trimEnd();
  if (trimmed.length === 0) return true;
  const lastChar = trimmed.at(-1)!;
  if (REGEX_PRECEDING_CHARS.has(lastChar)) return true;
  const wordMatch = /(?:^|[^.$\w])([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
  return wordMatch !== null && REGEX_PRECEDING_KEYWORDS.has(wordMatch[1]!);
}

function consumeRegexLiteral(scriptText: string, start: number): number | null {
  let idx = start + 1;
  let inCharClass = false;
  while (idx < scriptText.length) {
    const ch = scriptText[idx]!;
    if (ch === '\r' || ch === '\n') return null;
    if (ch === '\\') {
      idx += 2;
      continue;
    }
    if (ch === '[') inCharClass = true;
    else if (ch === ']') inCharClass = false;
    else if (ch === '/' && !inCharClass) {
      idx += 1;
      while (idx < scriptText.length && /[A-Za-z]/.test(scriptText[idx]!)) idx += 1;
      return idx;
    }
    idx += 1;
  }
  return null;
}

function maskCommentsAndStrings(scriptText: string): { masked: string; strings: readonly string[] } {
  const strings: string[] = [];
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let out = '';
  let idx = 0;

  function consumeTemplateSpan(start: number): void {
    let pos = start;
    while (pos < scriptText.length) {
      const ch = scriptText[pos]!;
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === '`') {
        out += ' __TPL__ ';
        idx = pos + 1;
        return;
      }
      if (ch === '$' && scriptText[pos + 1] === '{') {
        out += ' __TPL__ (';
        templateBraceDepths.push(braceDepth);
        idx = pos + 2;
        return;
      }
      pos += 1;
    }
    out += ' __TPL__ ';
    idx = scriptText.length;
  }

  while (idx < scriptText.length) {
    const ch = scriptText[idx]!;
    const next = scriptText[idx + 1];

    if (ch === '/' && next === '/') {
      idx += 2;
      while (idx < scriptText.length && scriptText[idx] !== '\n') idx += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = scriptText.indexOf('*/', idx + 2);
      idx = end === -1 ? scriptText.length : end + 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      let end = idx + 1;
      while (end < scriptText.length && scriptText[end] !== ch && scriptText[end] !== '\r' && scriptText[end] !== '\n') {
        end += scriptText[end] === '\\' ? 2 : 1;
      }
      const literal = scriptText.slice(idx + 1, end);
      const strIdx = strings.length;
      strings.push(literal);
      out += ` __STR_${strIdx}__ `;
      idx = end < scriptText.length && scriptText[end] === ch ? end + 1 : end;
      continue;
    }
    if (ch === '`') {
      consumeTemplateSpan(idx + 1);
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      out += ch;
      idx += 1;
      continue;
    }
    if (ch === '}') {
      if (templateBraceDepths.length > 0 && braceDepth === templateBraceDepths.at(-1)) {
        templateBraceDepths.pop();
        out += ')';
        consumeTemplateSpan(idx + 1);
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      out += ch;
      idx += 1;
      continue;
    }
    if (ch === '/' && canStartRegexLiteral(out)) {
      const regexEnd = consumeRegexLiteral(scriptText, idx);
      if (regexEnd !== null) {
        out += ' __RGX__ ';
        idx = regexEnd;
        continue;
      }
    }

    out += ch;
    idx += 1;
  }

  return { masked: out, strings };
}

function extractExecutableScripts(content: string, isSvelte: boolean): readonly string[] {
  if (!isSvelte) return [content];
  const blocks: string[] = [];
  for (const match of content.matchAll(SVELTE_COMMENT_OR_SCRIPT_PATTERN)) {
    if (match[1] !== undefined) blocks.push(match[1]);
  }
  return blocks;
}

function isNamedBraceListTypeOnly(clauseBody: string): boolean {
  if (!clauseBody.startsWith('{') || !clauseBody.endsWith('}')) return false;
  const specifiers = clauseBody
    .slice(1, -1)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return specifiers.length > 0 && specifiers.every((part) => /^type\s+[A-Za-z0-9_$]/.test(part));
}

function extractImports(content: string, isSvelte: boolean): ExtractedImport[] {
  const results: ExtractedImport[] = [];

  for (const scriptBlock of extractExecutableScripts(content, isSvelte)) {
    const { masked, strings } = maskCommentsAndStrings(scriptBlock);

    for (const match of masked.matchAll(STATIC_FROM_CLAUSE_PATTERN)) {
      const typeKeyword = match[1];
      const clause = match[2]!.trim();
      const specifier = strings[Number(match[3]!)]!;
      const typeOnly = Boolean(typeKeyword) || isNamedBraceListTypeOnly(clause);
      results.push({ specifier, typeOnly });
    }

    for (const match of masked.matchAll(DIRECT_IMPORT_PATTERN)) {
      const idx = Number(match[1] ?? match[2]!);
      results.push({ specifier: strings[idx]!, typeOnly: false });
    }
  }

  return results;
}

function collectFiles(dir: string, files: Set<string>): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORY_NAMES.has(entry.name)) collectFiles(join(dir, entry.name), files);
    } else if (entry.isFile()) {
      files.add(join(dir, entry.name));
    }
  }
}

function isAllowedCrossSliceTarget(subpath: string): boolean {
  return subpath === 'module.js' || subpath === 'types.js';
}

function isStandaloneSliceEntrypoint(sliceName: string, subpath: string): boolean {
  if (sliceName === 'settings' && subpath === 'desktop-sidecar.ts') return true;
  if (sliceName === 'identity' && subpath === 'copilot-access.ts') return true;
  return subpath.startsWith('trials/') || subpath.startsWith('proofs/');
}

function isAllowedCoreOrShellImporter(tierPath: string, fileName: string): boolean {
  return (
    tierPath.startsWith('server/core/composition/') ||
    tierPath === 'web/shell/AppShell.svelte' ||
    tierPath === 'web/shell/AppShell.test.ts' ||
    fileName.endsWith('.e2e.test.ts')
  );
}

/**
 * Scans `rootDir` (or `scopedDirs`) and returns all Vertical Slice Architecture violations:
 * 1. Non-test, non-SQL implementation files must not exceed `maxImplementationLines` (excluding `src/web/portal.css`).
 * 2. Pass-through `index.ts` barrel files are forbidden.
 * 3. `src/web/**` (excluding `*.e2e.test.ts`) must never import `src/server/**`.
 * 4. `core/` and `shell/` (excluding `server/core/composition/**`, `web/shell/AppShell.*`, and `web/shell/** -> import type ... from shared/slices/**`) must never import `slices/`.
 * 5. `server/slices/<A>/**` (excluding tests and standalone CLI/proof/trial entrypoints) importing from `server/slices/<B>/**` may only target `<B>/module.js` or `<B>/types.js`.
 */
export function scanArchitectureViolations(options: ScanArchitectureOptions): ArchitectureViolation[] {
  const absRoot = resolve(options.rootDir);
  const maxLines = options.maxImplementationLines ?? DEFAULT_MAX_IMPLEMENTATION_LINES;
  const candidateSrc = join(absRoot, 'src');
  const srcBaseDir = existsSync(candidateSrc) && statSync(candidateSrc).isDirectory() ? candidateSrc : absRoot;

  const violations: ArchitectureViolation[] = [];
  const scanDirs: string[] = [];

  if (options.scopedDirs === undefined) {
    scanDirs.push(srcBaseDir);
  } else {
    for (const rawDir of options.scopedDirs) {
      const normalizedScoped = toPosix(rawDir);
      const directCandidate = resolve(absRoot, rawDir);
      if (existsSync(directCandidate) && statSync(directCandidate).isDirectory()) {
        scanDirs.push(directCandidate);
        continue;
      }
      if (normalizedScoped.startsWith('src/')) {
        const strippedCandidate = resolve(srcBaseDir, normalizedScoped.slice(4));
        if (existsSync(strippedCandidate) && statSync(strippedCandidate).isDirectory()) {
          scanDirs.push(strippedCandidate);
          continue;
        }
      }
      violations.push({
        rule: 'missing-scoped-dir',
        file: normalizedScoped,
        message: `Scoped architecture directory "${normalizedScoped}" does not exist.`,
      });
    }
  }

  const collected = new Set<string>();
  for (const dir of scanDirs) collectFiles(dir, collected);

  const sortedFiles = [...collected].sort((a, b) =>
    toPosix(relative(absRoot, a)).localeCompare(toPosix(relative(absRoot, b))),
  );

  for (const filePath of sortedFiles) {
    const displayPath = toPosix(relative(absRoot, filePath));
    const tierPath = toPosix(relative(srcBaseDir, filePath));
    const fileName = basename(filePath);

    if (fileName === 'index.ts') {
      violations.push({
        rule: 'no-barrel-index',
        file: displayPath,
        message: `Barrel file "${displayPath}" is forbidden; import concrete modules directly.`,
      });
    }

    const content = readFileSync(filePath, 'utf8');
    const testFile = isTestFile(fileName);

    if (!testFile && !fileName.endsWith('.sql') && !LINE_LIMIT_EXEMPT_TIER_PATHS.has(tierPath)) {
      const lineCount = countLines(content);
      if (lineCount > maxLines) {
        violations.push({
          rule: 'max-file-lines',
          file: displayPath,
          lineCount,
          message: `Implementation file "${displayPath}" has ${lineCount} lines (maximum allowed is ${maxLines}).`,
        });
      }
    }

    if (!isCodeFile(fileName)) continue;

    const imports = extractImports(content, fileName.endsWith('.svelte'));
    for (const imp of imports) {
      if (!imp.specifier.startsWith('.')) continue;

      const resolvedAbs = resolve(dirname(filePath), imp.specifier);
      const targetTierPath = toPosix(relative(srcBaseDir, resolvedAbs));

      if (
        tierPath.startsWith('web/') &&
        !fileName.endsWith('.e2e.test.ts') &&
        (targetTierPath === 'server' || targetTierPath.startsWith('server/'))
      ) {
        violations.push({
          rule: 'no-web-to-server-import',
          file: displayPath,
          importSpecifier: imp.specifier,
          message: `Browser module "${displayPath}" must not import server module "${imp.specifier}".`,
        });
      }

      const isCoreOrShell = /^(?:(?:shared|server|web)\/)?(?:core|shell)\//.test(tierPath);
      const targetsSlices = /^(?:(?:shared|server|web)\/)?slices(?:\/|$)/.test(targetTierPath);
      const isAllowedShellSharedTypeImport =
        tierPath.startsWith('web/shell/') && imp.typeOnly && targetTierPath.startsWith('shared/slices/');
      if (
        isCoreOrShell &&
        !isAllowedCoreOrShellImporter(tierPath, fileName) &&
        targetsSlices &&
        !isAllowedShellSharedTypeImport
      ) {
        violations.push({
          rule: 'no-core-or-shell-to-slices-import',
          file: displayPath,
          importSpecifier: imp.specifier,
          message: `Kernel module "${displayPath}" must remain acyclic and never import slice module "${imp.specifier}".`,
        });
      }

      if (!testFile) {
        const sourceSliceMatch = /^server\/slices\/([^/]+)\/(.+)$/.exec(tierPath);
        const targetSliceMatch = /^server\/slices\/([^/]+)\/(.+)$/.exec(targetTierPath);
        if (sourceSliceMatch && targetSliceMatch) {
          const sourceSlice = sourceSliceMatch[1]!;
          const sourceSubpath = sourceSliceMatch[2]!;
          const targetSlice = targetSliceMatch[1]!;
          const targetSubpath = targetSliceMatch[2]!;
          if (
            sourceSlice !== targetSlice &&
            !isStandaloneSliceEntrypoint(sourceSlice, sourceSubpath) &&
            !isAllowedCrossSliceTarget(targetSubpath)
          ) {
            violations.push({
              rule: 'no-cross-slice-internal-import',
              file: displayPath,
              importSpecifier: imp.specifier,
              message: `Server slice "${sourceSlice}" ("${displayPath}") must only import sibling slice "${targetSlice}" via "${targetSlice}/module.js" or "${targetSlice}/types.js" (found "${imp.specifier}").`,
            });
          }
        }
      }
    }
  }

  return violations;
}
