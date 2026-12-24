import { execFileSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { marked } from 'marked';
import Type from 'typebox';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { scanArchitectureViolations } from './architecture-rules.js';

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(root, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
  }
}

function lines(count: number, line = 'export const value = 1;'): string {
  return `${Array.from({ length: count }, (_, idx) => `${line} // ${idx}`).join('\n')}\n`;
}

describe('scanArchitectureViolations', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const tempDirs: string[] = [];

  function makeTempRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-arch-rules-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags non-test non-SQL files exceeding 1,000 lines while allowing 1,000-line files, tests, SQL, and portal.css', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/server/oversized.ts': lines(1001),
      'src/server/at-limit.ts': lines(1000),
      'src/server/empty.ts': '',
      'src/server/huge.test.ts': lines(2500),
      'src/server/huge.e2e.test.ts': lines(1800),
      'src/server/core/persistence/migrations/001-init.sql': lines(2000, 'SELECT 1;'),
      'src/web/portal.css': lines(2200, ':root { --token: 1px; }'),
    });

    const violations = scanArchitectureViolations({ rootDir: root });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      rule: 'max-file-lines',
      file: 'src/server/oversized.ts',
      lineCount: 1001,
    });
  });

  it('applies the most specific limit and reports one that no file needs', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/a/one.ts': lines(4),
      'src/a/two.ts': lines(4).trimEnd(),
    });

    const limits = { 'src/': 1000, 'src/a/': 3, 'src/a/two.ts': 4, 'src/b/': 5 };
    expect(scanArchitectureViolations({ rootDir: root, limits })).toEqual([
      {
        rule: 'max-file-lines',
        file: 'src/a/one.ts',
        lineCount: 4,
        message: 'src/a/one.ts has 4 lines, but src/a/ allows 3. Split it.',
      },
      { rule: 'unused-limit', file: 'src/b/', message: 'No file is at src/b/. Remove its limit. A folder ends in "/".' },
    ]);
  });

  it('forbids pass-through index.ts barrel files while allowing index.html and ignoring node_modules', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/shared/core/index.ts': "export * from './constants.js';\n",
      'src/node_modules/pkg/index.ts': 'export const ignored = 1;\n',
      'src/web/index.html': '<!doctype html><html></html>\n',
    });

    const violations = scanArchitectureViolations({ rootDir: root });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      rule: 'no-barrel-index',
      file: 'src/shared/core/index.ts',
    });
  });

  it('forbids src/web non-e2e files from importing src/server while allowing *.e2e.test.ts and ignoring comments and templates', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/server/core/app.ts': 'export const app = true;\n',
      'src/web/slices/runs/RunsPage.svelte': [
        '<!-- <script>import "../../../server/core/app.js";</script> -->',
        '<script lang="ts">',
        '  // import { app } from "../../../server/core/app.js";',
        '  import { app } from "../../../server/core/app.js";',
        '</script>',
        '<p>{app}</p>',
      ].join('\n'),
      'src/web/slices/runs/RunsPage.test.ts': "import type { app } from '../../../server/core/app.js';\n",
      'src/web/shell/AppShell.e2e.test.ts': "import { app } from '../../server/core/app.js';\n",
      'src/web/slices/runs/clean.ts': [
        '/* import { app } from "../../../server/core/app.js"; */',
        'export const snippet = `import { app } from "../../../server/core/app.js"`;',
        'export const url = "https://example.com/server/core";',
      ].join('\n'),
    });

    const violations = scanArchitectureViolations({ rootDir: root });
    expect(violations.map((v) => ({ rule: v.rule, file: v.file }))).toEqual([
      { rule: 'no-web-to-server-import', file: 'src/web/slices/runs/RunsPage.svelte' },
      { rule: 'no-web-to-server-import', file: 'src/web/slices/runs/RunsPage.test.ts' },
    ]);
  });

  it('forbids core/ and shell/ from importing slices/ outside composition roots while allowing web/shell type-only DTO imports from shared/slices', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/shared/slices/runs/schemas.ts': 'export const RunSchema = {};\nexport interface RunDto { readonly id: string }\n',
      'src/server/slices/runs/module.ts': 'export const createRuns = () => ({});\n',
      'src/web/slices/runs/RunsPage.svelte': '<p>runs</p>\n',
      'src/shared/core/bad.ts': "export * from '../slices/runs/schemas.js';\n",
      'src/shared/core/bad-type.ts': "import type { RunDto } from '../slices/runs/schemas.js';\nexport type T = RunDto;\n",
      'src/server/core/http/bad-guard.ts': [
        'const ratio = 10 / 2;',
        'function check() { return /[\\/\'"`]/gi; }',
        'const unterminated = 1 /',
        '  2;',
        'import {',
        '  createRuns,',
        "} from '../../slices/runs/module.js';",
        'export const ref = [ratio, check, unterminated, createRuns];',
      ].join('\n'),
      'src/web/shell/layout/BadRail.svelte': [
        '<script lang="ts">',
        "  const load = () => import('../../slices/runs/RunsPage.svelte');",
        '</script>',
      ].join('\n'),
      'src/web/shell/http/bad-value.ts': "import { RunSchema } from '../../../shared/slices/runs/schemas.js';\nexport const s = RunSchema;\n",
      'src/web/shell/http/good-dto-type.ts': [
        "import type { RunDto } from '../../../shared/slices/runs/schemas.js';",
        "import { type RunDto as InlineRunDto } from '../../../shared/slices/runs/schemas.js';",
        'export type Pair = [RunDto, InlineRunDto];',
      ].join('\n'),
      'src/server/core/composition/portal.ts': "import { createRuns } from '../../slices/runs/module.js';\nexport const p = createRuns;\n",
      'src/web/shell/AppShell.svelte': '<script lang="ts">\n  const page = () => import("../slices/runs/RunsPage.svelte");\n</script>\n',
      'src/web/shell/AppShell.test.ts': "import { RunSchema } from '../slices/runs/schemas.js';\nexport const t = RunSchema;\n",
      'src/web/shell/AppShell.e2e.test.ts': "import { createRuns } from '../../server/slices/runs/module.js';\nexport const e = createRuns;\n",
    });

    const violations = scanArchitectureViolations({ rootDir: root });
    expect(violations.map((v) => ({ rule: v.rule, file: v.file }))).toEqual([
      { rule: 'no-core-or-shell-to-slices-import', file: 'src/server/core/http/bad-guard.ts' },
      { rule: 'no-core-or-shell-to-slices-import', file: 'src/shared/core/bad-type.ts' },
      { rule: 'no-core-or-shell-to-slices-import', file: 'src/shared/core/bad.ts' },
      { rule: 'no-core-or-shell-to-slices-import', file: 'src/web/shell/http/bad-value.ts' },
      { rule: 'no-core-or-shell-to-slices-import', file: 'src/web/shell/layout/BadRail.svelte' },
    ]);
  });

  it('handles nested ${...} template literals containing apostrophes, braces, and escapes before an illegal import', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/server/slices/runs/module.ts': 'export const createRuns = () => ({});\n',
      'src/server/core/http/nested-template.ts': [
        'const label = `outer \\` $literal ${{ ok: true, msg: `inner didn\'t fail` }.msg} end`;',
        "import { createRuns } from '../../slices/runs/module.js';",
        'export const ref = [label, createRuns];',
      ].join('\n'),
      'src/server/core/http/unterminated-template.ts': 'export const raw = `unterminated',
    });

    const violations = scanArchitectureViolations({ rootDir: root });
    expect(violations).toEqual([
      expect.objectContaining({
        rule: 'no-core-or-shell-to-slices-import',
        file: 'src/server/core/http/nested-template.ts',
        importSpecifier: '../../slices/runs/module.js',
      }),
    ]);
  });

  it('forbids server/slices/<A> from importing server/slices/<B> outside <B>/module.js and <B>/types.js while allowing tests and standalone entrypoints', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/server/slices/beta/types.ts': 'export interface BetaStore { readonly ok: boolean }\n',
      'src/server/slices/beta/store.ts': "import type { BetaStore } from './types.js';\nexport const createBetaStore = (): BetaStore => ({ ok: true });\n",
      'src/server/slices/beta/store/queries.ts': 'export const selectBeta = () => [];\n',
      'src/server/slices/beta/helper.ts': 'export const formatBeta = () => "beta";\n',
      'src/server/slices/beta/routes.ts': 'export const registerBetaRoutes = () => {};\n',
      'src/server/slices/beta/module.ts': "import { createBetaStore } from './store.js';\nexport const beta = createBetaStore;\n",
      'src/server/slices/alpha/bad-store.ts': "import { createBetaStore } from '../beta/store.js';\nexport const x = createBetaStore;\n",
      'src/server/slices/alpha/bad-type-store.ts': "import type { BetaStore } from '../beta/store.js';\nexport type T = BetaStore;\n",
      'src/server/slices/alpha/bad-nested-store.ts': "import { selectBeta } from '../beta/store/queries.js';\nexport const x = selectBeta;\n",
      'src/server/slices/alpha/bad-helper.ts': "import { formatBeta } from '../beta/helper.js';\nexport const x = formatBeta;\n",
      'src/server/slices/alpha/bad-routes.ts': "import '../beta/routes.js';\n",
      'src/server/slices/alpha/good-module.ts': [
        "import { beta } from '../beta/module.js';",
        "import { type BetaStore } from '../beta/types.js';",
        'export type Port = BetaStore;',
        'export const m = beta;',
      ].join('\n'),
      'src/server/slices/alpha/integration.test.ts': "import { createBetaStore } from '../beta/store.js';\nexport const t = createBetaStore;\n",
      'src/server/slices/runs/proofs/prove-team-runs.ts': "import { createBetaStore } from '../../beta/store.js';\nexport const p = createBetaStore;\n",
      'src/server/slices/alpha/proofs/prove-alpha.ts': "import { createBetaStore } from '../../beta/store.js';\nexport const p = createBetaStore;\n",
      'src/server/slices/identity/copilot-access.ts': "import { createBetaStore } from '../beta/store.js';\nexport const p = createBetaStore;\n",
      'src/server/slices/settings/desktop-sidecar.ts': "import { registerBetaRoutes } from '../beta/routes.js';\nexport const p = registerBetaRoutes;\n",
    });

    const violations = scanArchitectureViolations({ rootDir: root });
    expect(violations.map((v) => ({ rule: v.rule, file: v.file }))).toEqual([
      { rule: 'no-cross-slice-internal-import', file: 'src/server/slices/alpha/bad-helper.ts' },
      { rule: 'no-cross-slice-internal-import', file: 'src/server/slices/alpha/bad-nested-store.ts' },
      { rule: 'no-cross-slice-internal-import', file: 'src/server/slices/alpha/bad-routes.ts' },
      { rule: 'no-cross-slice-internal-import', file: 'src/server/slices/alpha/bad-store.ts' },
      { rule: 'no-cross-slice-internal-import', file: 'src/server/slices/alpha/bad-type-store.ts' },
    ]);
  });

  it('treats *.test-helper.ts files as test files for line limits and cross-slice test setup', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/server/core/persistence/test-db.test-helper.ts': lines(1200),
    });
    expect(scanArchitectureViolations({ rootDir: root })).toEqual([]);
  });

  it('keeps the portal template and route entries in the web build and generated files outside src', () => {
    const web = resolve(import.meta.dirname, '../../web');
    expect(readdirSync(web).sort()).toEqual([
      'app.d.ts', 'app.html', 'hooks.client.test.ts', 'hooks.client.ts', 'hooks.ts', 'params.ts',
      'portal.css', 'routes', 'shell', 'slices', 'theme.test.ts', 'type-floor.test.ts',
    ]);
    expect(existsSync(join(web, 'routes', '+layout.svelte'))).toBe(true);
  });

  // The smaller limits keep these files from growing back into the large ones they were split from.
  const limits = {
    'src/': 1000,
    'src/server/core/composition/': 650,
    'src/server/core/composition/management-runtime.ts': 600,
    'src/server/core/composition/workers.ts': 400,
    'src/server/slices/artifacts/': 750,
    'src/server/slices/jobs/scheduler/': 750,
    'src/server/slices/jobs/store/': 750,
    'src/server/slices/runs/activity/normalize.ts': 450,
    'src/server/slices/runs/module.ts': 500,
    'src/server/slices/runs/store/': 550,
    'src/shared/slices/artifacts/': 750,
    'src/web/slices/issues/IssuesPage.svelte': 500,
    'src/web/slices/jobs/JobsPage.svelte': 500,
    'src/web/slices/mcp-servers/McpServerDetail.svelte': 650,
    'src/web/slices/runs/RunDetailPage.svelte': 500,
    'src/web/slices/runs/components/RunActivityTab.svelte': 550,
    'src/web/slices/settings/SettingsPage.svelte': 500,
    'src/web/slices/skills/SkillDetail.svelte': 600,
  };

  it('finds no violations in this repository', () => {
    expect(scanArchitectureViolations({ rootDir: repoRoot, limits })).toEqual([]);
  });

  it('keeps shared and server code in core and slices', () => {
    expect(readdirSync(resolve(repoRoot, 'src/shared')).sort()).toEqual(['core', 'slices']);
    expect(readdirSync(resolve(repoRoot, 'src/server')).sort()).toEqual([
      'core', 'main-telemetry.test.ts', 'main.test.ts', 'main.ts', 'slices',
    ]);
  });

  const trackedFiles = existsSync(resolve(repoRoot, '.git'))
    ? new Set(
      execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
        .split('\0')
        .filter((entry) => entry.length > 0),
    )
    : null;

  const documents = [
    'AGENTS.md',
    'CODE_OF_CONDUCT.md',
    'CONTRIBUTING.md',
    'DESIGN.md',
    'GLOSSARY.md',
    'PRODUCT.md',
    'README.md',
    'SECURITY.md',
    'SUPPORT.md',
    '.github/PULL_REQUEST_TEMPLATE.md',
    ...globSync([
      'docs/*.md',
      'docs/adr/**/*.md',
      'docs/architecture/**/*.md',
      'docs/superpowers/{plans,specs}/*.md',
      '.impeccable/design-full.md',
      '.impeccable/surfaces/*.md',
      'agents/**/*.md',
    ], { cwd: repoRoot })
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => trackedFiles === null || trackedFiles.has(file)),
  ];

  it('resolves links between documents and to source files in the build context', () => {
    const brokenLinks: string[] = [];
    for (const file of documents) {
      const path = resolve(repoRoot, file);
      const tokens = marked.lexer(readFileSync(path, 'utf8'));
      marked.walkTokens(tokens, (token) => {
        if (token.type !== 'link' && token.type !== 'image') return;
        const [href] = token.href.split('#');
        if (!href || /^(?:[a-z]+:|\/\/)/i.test(href)) return;
        const target = resolve(dirname(path), decodeURIComponent(href));
        const local = relative(repoRoot, target).replaceAll('\\', '/');
        if ((local.endsWith('.md') || /^(?:src|agents)(?:\/|$)/.test(local)) && !existsSync(target)) {
          brokenLinks.push(`${file} -> ${local}`);
        }
      });
    }
    expect(brokenLinks).toEqual([]);
  });

  it('keeps design briefs attached to the components they describe', () => {
    const targets = Type.Object({
      primary_target: Type.String({ minLength: 1 }),
      related_targets: Type.Array(Type.String({ minLength: 1 })),
    });
    for (const file of documents.filter((name) => name.startsWith('.impeccable/surfaces/'))) {
      const content = readFileSync(resolve(repoRoot, file), 'utf8');
      const metadata: unknown = parse(content.split(/^---\r?$/m)[1]!);
      if (!Value.Check(targets, metadata)) throw new Error(`Invalid design targets in ${file}`);
      for (const target of [metadata.primary_target, ...metadata.related_targets]) {
        expect(existsSync(resolve(repoRoot, target)), `${file} -> ${target}`).toBe(true);
      }
    }
  });

  it('gives the image build every file it needs and no secrets', () => {
    const globs: Record<string, string> = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
    const rules = readFileSync(resolve(repoRoot, '.containerignore'), 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.length > 0 && !line.startsWith('#'))
      .map((line) => {
        const pattern = line.replace(/^!/, '').replace(/\/$/, '').replace(/[\\^$+.()|[\]{}]/g, '\\$&');
        return {
          allows: line.startsWith('!'),
          pattern: new RegExp(`^${pattern.replace(/\*\*\/|\*\*|\*|\?/g, (glob) => globs[glob]!)}$`),
        };
      });
    // As in Podman, the last rule that matches a path or a folder around it decides, and a folder left out is never opened.
    const withFolders = (path: string) => path.split('/').map((_, depth, parts) => parts.slice(0, depth + 1).join('/'));
    const isAllowed = (path: string) =>
      rules.findLast(({ pattern }) => withFolders(path).some((part) => pattern.test(part)))?.allows ?? true;
    const reachesTheImage = (path: string) => withFolders(path).every(isAllowed);

    const needed = [
      '.containerignore',
      '.npmrc',
      'scripts/desktop-targets.json',
      'scripts/package-desktop-sidecar.sh',
      'src/server/main.ts',
      'src/web/routes/runs/[runId=opaque]/+page.ts',
      ...documents,
    ];
    expect(needed.filter((path) => !reachesTheImage(path))).toEqual([]);

    const secrets = ['.env.local', '.npmrc', 'factory.sqlite-wal', 'tls.key', 'tls.pem', 'tls.p12', 'tls.pfx', 'tls.crt', 'tls.cer'];
    expect(secrets.map((name) => `src/server/${name}`).filter(reachesTheImage)).toEqual([]);
  });
});
