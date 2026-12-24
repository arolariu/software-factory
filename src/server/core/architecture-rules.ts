import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { readImports } from './architecture-imports.js';

/** The most lines a file may have when a scan sets no limits of its own. */
const DEFAULT_LIMITS: Readonly<Record<string, number>> = { 'src/': 1000 };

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

/** Machine-readable rule identifiers emitted by {@link scanArchitectureViolations}. */
type ArchitectureRuleId =
  | 'max-file-lines'
  | 'unused-limit'
  | 'no-barrel-index'
  | 'no-web-to-server-import'
  | 'no-core-or-shell-to-slices-import'
  | 'no-cross-slice-internal-import';

/** Single architectural invariant violation discovered while scanning source files. */
interface ArchitectureViolation {
  /** Machine-readable identifier of the violated rule. */
  readonly rule: ArchitectureRuleId;
  /** POSIX path of the offending file, or of the limit no file needs, relative to `rootDir`. */
  readonly file: string;
  /** Actionable description of the violation. */
  readonly message: string;
  /** Offending module specifier when the violation originates from an import or re-export. */
  readonly importSpecifier?: string;
  /** Measured line count when `rule` is `'max-file-lines'`. */
  readonly lineCount?: number;
}

/** Configuration options for {@link scanArchitectureViolations}. */
interface ScanArchitectureOptions {
  /** Repository root, which contains `src/`. */
  readonly rootDir: string;
  /** The most lines a file may have. A path ending in `/` covers a folder, and the longest match decides. */
  readonly limits?: Readonly<Record<string, number>>;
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
  if (sliceName === 'identity' && subpath === 'copilot-access.ts') return true;
  return subpath.startsWith('proofs/');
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
 * Scans `src/` and returns all Vertical Slice Architecture violations:
 * 1. Non-test, non-SQL implementation files must not exceed their limit (excluding `src/web/portal.css`), and every limit covers a file.
 * 2. Pass-through `index.ts` barrel files are forbidden.
 * 3. `src/web/**` (excluding `*.e2e.test.ts`) must never import `src/server/**`.
 * 4. `core/` and `shell/` (excluding `server/core/composition/**`, `web/shell/AppShell.*`, and `web/shell/** -> import type ... from shared/slices/**`) must never import `slices/`.
 * 5. `server/slices/<A>/**` (excluding tests and standalone CLI/proof entrypoints) importing from `server/slices/<B>/**` may only target `<B>/module.js` or `<B>/types.js`.
 */
export function scanArchitectureViolations(options: ScanArchitectureOptions): ArchitectureViolation[] {
  const absRoot = resolve(options.rootDir);
  const srcBaseDir = join(absRoot, 'src');
  const limits = Object.entries(options.limits ?? DEFAULT_LIMITS).sort(([a], [b]) => b.length - a.length);
  const unusedLimits = new Set(Object.keys(options.limits ?? {}));
  const violations: ArchitectureViolation[] = [];

  const collected = new Set<string>();
  collectFiles(srcBaseDir, collected);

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
      const matching = limits.filter(([path]) => path.endsWith('/') ? displayPath.startsWith(path) : displayPath === path);
      for (const [path] of matching) unusedLimits.delete(path);
      const [limit] = matching;
      const lineCount = countLines(content);
      if (limit && lineCount > limit[1]) {
        const [path, maxLines] = limit;
        violations.push({
          rule: 'max-file-lines',
          file: displayPath,
          lineCount,
          message: `${displayPath} has ${lineCount} lines, but ${path === displayPath ? 'its limit is' : `${path} allows`} ${maxLines}. Split it.`,
        });
      }
    }

    if (!isCodeFile(fileName)) continue;

    for (const imp of readImports(fileName, content)) {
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

  for (const path of unusedLimits) {
    violations.push({ rule: 'unused-limit', file: path, message: `No file is at ${path}. Remove its limit. A folder ends in "/".` });
  }

  return violations;
}
