import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('respects custom maxImplementationLines and files without trailing newline', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/shared/core/compact.ts': 'const a = 1;\nconst b = 2;\nconst c = 3;',
    });

    expect(scanArchitectureViolations({ rootDir: root, maxImplementationLines: 3 })).toEqual([]);
    const violations = scanArchitectureViolations({ rootDir: root, maxImplementationLines: 2 });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      rule: 'max-file-lines',
      file: 'src/shared/core/compact.ts',
      lineCount: 3,
    });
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
      'src/server/slices/tasks/trials/copilot-cloud-trial.ts': "import { createBetaStore } from '../../beta/store.js';\nexport const p = createBetaStore;\n",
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

  it('reports missing scopedDirs and supports scanning directly from src/ rootDir', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/shared/core/constants.ts': 'export const LIMIT = 10;\n',
    });

    expect(scanArchitectureViolations({
      rootDir: join(root, 'src'),
      scopedDirs: ['src/shared/core'],
    })).toEqual([]);

    const missing = scanArchitectureViolations({
      rootDir: root,
      scopedDirs: ['src/shared/core', 'src/server/slices/missing', 'unscoped-missing'],
    });
    expect(missing).toEqual([
      expect.objectContaining({
        rule: 'missing-scoped-dir',
        file: 'src/server/slices/missing',
      }),
      expect.objectContaining({
        rule: 'missing-scoped-dir',
        file: 'unscoped-missing',
      }),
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

  it('enforces zero violations across the entire src/ tree, exact top-level tier directories, and composition budgets', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    expect(existsSync(resolve(repoRoot, 'src/web/shell/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/shell/http/client.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/shell/AppShell.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/shell/telemetry/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/shell/telemetry/bootstrap/instrumentation.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/shell/telemetry/bootstrap/transport.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/shell/telemetry/bootstrap/bootstrap.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/shell/ui/ReportFrame.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/identity/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/identity/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/identity/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/identity/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/identity/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/settings/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/settings/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/settings/audit-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/settings/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/settings/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/settings/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/settings/desktop-sidecar.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/settings/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/settings/SettingsPage.svelte'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/web/slices/settings/SettingsPage.svelte'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(500);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/overview/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/overview/OverviewPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/information/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/information/InformationPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/agents/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/agents/format.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/agents/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/agents/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/agents/builtins.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/agents/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/agents/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/agents/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/agents/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/agents/AgentsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/skills/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/skills/skill-name.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/skills/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/skills/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/skills/builtins.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/skills/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/skills/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/skills/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/skills/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/skills/SkillsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/skills/SkillDetail.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/skills/components/SkillFileBrowser.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/skills/components/SkillInfographicPanel.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/skills/components/SkillVersionDiff.svelte'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/web/slices/skills/SkillDetail.svelte'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(600);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/plugins/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/plugins/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/plugins/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/plugins/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/plugins/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/plugins/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/plugins/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/plugins/PluginsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/mcp-servers/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/mcp-servers/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-servers/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-servers/builtins.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-servers/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-servers/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/mcp-servers/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/mcp-servers/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/mcp-servers/McpServersPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/mcp-servers/McpServerDetail.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/mcp-servers/components/McpToolCatalogPanel.svelte'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/web/slices/mcp-servers/McpServerDetail.svelte'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(650);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/loadouts/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/loadouts/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/loadouts/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/loadouts/default-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/loadouts/run-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/loadouts/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/loadouts/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/loadouts/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/loadouts/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/loadouts/DefaultLoadouts.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/runners/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/runners/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/store/runners-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/store/leases-questions-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/store/audit-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/store/store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/protocol/frames.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/protocol/validators.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/protocol/protocol.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/pairing-ops.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/gateway-bridge.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/lease-coordinator.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runners/routes.ts'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/server/slices/runners/module.ts'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(400);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runners/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runners/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runners/RunnersPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runners/RelaySettings.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-gateway/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-gateway/audit.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-gateway/remote-client.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/mcp-gateway/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/artifacts/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/artifacts/manifest.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/artifacts/branch-metadata.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/artifacts/attachments.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/artifacts/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/branch-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/effect-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/metadata-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/attachments/image-validation.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/attachments/publication.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/attachments/service.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/git-data-client.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/manifest-ops.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/branch-lifecycle.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/drift-inspector.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/commit-writer.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/github/service.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/metadata-sync/hydrator.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/metadata-sync/outbox-worker.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/metadata-sync/service.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/artifacts/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/repositories/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/repositories/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/provider.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/cursors.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/client.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/github.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/azure-devops.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/adapters.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/access-checks.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/sync.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/documentation/github-documentation.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/documentation/selection.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/repositories/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/pull-requests/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/pull-requests/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/pull-requests/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/pull-requests/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/pull-requests/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/pull-requests/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/pull-requests/PullRequestsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/workbench/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/workbench/scope-sync.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/workbench/WorkbenchPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/issues/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/issues/draft.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/issues/draft.test.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/issues/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/issues/schemas.test.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/updates-store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/options.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/mutations.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/drafting/drafter.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/drafting/drafter.test.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/drafting/coordinator.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/issues/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/model.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/IssuesPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/components/IssueComposerPanel.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/components/AttachmentStrip.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/components/IssuesQueueList.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/components/IssueDetailPane.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/IssueEditDialog.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/AiAssistance.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/ChoicePicker.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/IssuesComposer.test.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/IssuesQueue.test.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/issues/IssuesSyncAndLaunch.test.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/pull-requests/PullRequestsQueue.test.ts'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/web/slices/issues/IssuesPage.svelte'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(500);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/jobs/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/jobs/cron.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/jobs/yaml-schema.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/jobs/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/crud.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/sync.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/draft-publisher.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/runtimes/factory-managed.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/runtimes/github-managed.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/store/jobs-queries.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/store/executions-effects-queries.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/store/store.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/scheduler/slot-claims.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/scheduler/execution-runner.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/scheduler/recovery.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/scheduler/scheduler.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/jobs/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/model.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/JobsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/components/JobsRailPane.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/components/JobInstructionStudio.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/components/JobContractPane.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/components/JobOutputDrawer.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/components/BranchDriftDialog.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/jobs/components/JobRunEvidence.svelte'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/web/slices/jobs/JobsPage.svelte'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(500);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/tasks/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/tasks/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/store/reads.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/store/start.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/store/usage.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/store/outcomes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/supervised-launch.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/cloud-launch.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/cloud-session-link.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/cloud-task-status.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/github-cloud-admission.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/launch-preferences.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/trials/copilot-cloud-trial.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/trials/copilot-portal-trial.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/tasks/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/tasks/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/tasks/report-read.svelte.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/tasks/ActiveSessionsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/tasks/IssueTaskLaunch.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/runs/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/runs/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/instructions/primitives.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/instructions/blueprint.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/instructions/plan-v2.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/instructions/verdict-v2.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/instructions/visual-evidence-policy.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/instructions/shared-instructions.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/row-mappers.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/defaults-queries.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/lifecycle-queries.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/pieces-reviews-queries.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/conflicts-takeover-queries.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/telemetry-costs-queries.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/run-effects.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/store/store.ts'))).toBe(true);
    for (const storeFile of [
      'constants.ts',
      'row-mappers.ts',
      'defaults-queries.ts',
      'lifecycle-queries.ts',
      'pieces-reviews-queries.ts',
      'conflicts-takeover-queries.ts',
      'telemetry-costs-queries.ts',
      'run-effects.ts',
      'store.ts',
    ]) {
      expect(
        readFileSync(resolve(repoRoot, `src/server/slices/runs/store/${storeFile}`), 'utf8').split(/\r?\n/).length,
      ).toBeLessThan(550);
    }
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/activity/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/activity/sdk-catalog.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/activity/payload-extractors.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/activity/normalize.ts'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/server/slices/runs/activity/normalize.ts'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(450);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/github/agent-tasks.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/github/github-port.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/github/mergeability.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/github-managed/pieces.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/byoc/pieces.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/factory-managed/sessions/supervisor.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/factory-managed/instructions/builders.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/factory-managed/conflicts/resolver.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/factory-managed/pieces/pieces.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/factory-managed/workspace/workspace.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/runtimes/factory-managed/permission-guard/guard.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/engine/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/engine/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/engine/dispatch.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/engine/reconcile.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/engine/completion.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/engine/engine.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/proofs/proof-steps.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/proofs/prove-team-runs.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/reads.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/commands/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/commands/start.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/commands/decisions-and-actions.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/commands/merge-and-takeover.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/commands/commands.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/byoc-bridge.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/pull-reads.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/activity-stream-route.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/runs/routes.ts'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/server/slices/runs/module.ts'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(500);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/types.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/api.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/activity-client.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/activity-model.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/control-room-client.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/labels.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/model.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/detail-actions.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/page-loader.svelte.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/RunsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/RunDetailPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunHeader.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunPendingStack.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunMergeDialog.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunOverviewCards.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunPlanTab.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunPiecesTab.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunSessionsTab.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunCostTab.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/RunActivityTab.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/ActivityFilterBar.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/ActivityEventTree.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/ActivityPayloadInspector.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/runs/components/CustomRunDialog.svelte'))).toBe(true);
    expect(
      readFileSync(resolve(repoRoot, 'src/web/slices/runs/RunDetailPage.svelte'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(500);
    expect(
      readFileSync(resolve(repoRoot, 'src/web/slices/runs/components/RunActivityTab.svelte'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(550);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/insights/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/insights/analytics.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/shared/slices/insights/schemas.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/insights/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/insights/attribution.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/insights/reads.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/insights/module.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/slices/insights/routes.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/constants.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/model.ts'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/InsightsPage.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/components/InsightsSummaryCards.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/components/InsightsAnalytics.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/components/InsightsDistribution.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/components/InsightsRunsDrawer.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/components/InsightsSankey.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/web/slices/insights/components/InsightsTimeline.svelte'))).toBe(true);
    expect(existsSync(resolve(repoRoot, 'src/server/instructions'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/identity/visual-evidence-policy.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/persistence/run-store.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/persistence/run-effects.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/runs'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/runs'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/insights'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/analytics.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/jobs'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/http/job-routes.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/tasks'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/persistence/task-reads.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/persistence/task-start.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/persistence/task-usage.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/persistence/task-outcomes.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/jobs-cron.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/jobs-schema.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/api/job-schemas.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/jobs'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/ActiveSessions.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/IssueTaskLaunch.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/report-read.svelte.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/issue-updates.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/identity/work-item-draft.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/work-item-draft.test.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/Workbench.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/PullRequestsPage.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/scope-sync.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/IssuesPage.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/IssueEditDialog.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/AiAssistance.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/ChoicePicker.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/WorkPages.test.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/work/CustomRunDialog.svelte'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/artifact-attachments.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/artifact-branch-store.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/artifact-effects.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/artifact-github.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/attachment-image-validation.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/attachment-publication.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/metadata-store.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/repositories/metadata-sync.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/identity/module.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/identity/credentials.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/api/management-schemas.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/api/capability-schemas.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/api/plugin-schemas.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/api/skill-name.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/api/byoc-schemas.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/agent-format.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/loadout-limits.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/management/setup.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/management/desktop-sidecar.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/capabilities'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/http/capability-routes.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/byoc'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/mcp-gateway'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/http/byoc-routes.ts'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/settings'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/overview'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/information'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/format'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/status'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/web/telemetry'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/http'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/persistence'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/identity'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/management'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/server/telemetry'))).toBe(false);
    expect(existsSync(resolve(repoRoot, 'src/shared/api'))).toBe(false);

    expect(readdirSync(resolve(repoRoot, 'src/shared')).sort()).toEqual(['core', 'slices']);
    expect(readdirSync(resolve(repoRoot, 'src/server')).sort()).toEqual([
      'core',
      'main-telemetry.test.ts',
      'main.test.ts',
      'main.ts',
      'slices',
    ]);

    for (const compFile of [
      'constants.ts',
      'types.ts',
      'portal.ts',
      'workers.ts',
      'portal-routes.ts',
      'management-runtime.ts',
      'management-routes.ts',
    ]) {
      const compPath = resolve(repoRoot, `src/server/core/composition/${compFile}`);
      expect(existsSync(compPath), compFile).toBe(true);
      expect(readFileSync(compPath, 'utf8').split(/\r?\n/).length, compFile).toBeLessThan(650);
    }
    expect(
      readFileSync(resolve(repoRoot, 'src/server/core/composition/workers.ts'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(400);
    expect(
      readFileSync(resolve(repoRoot, 'src/server/core/composition/management-runtime.ts'), 'utf8').split(/\r?\n/).length,
    ).toBeLessThan(600);
  });

  it('keeps all source boundaries and literal container inputs aligned, including parameterized routes', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    expect(
      scanArchitectureViolations({
        rootDir: resolve(repoRoot, 'src'),
        maxImplementationLines: 1000,
      }),
    ).toEqual([]);
    expect(
      scanArchitectureViolations({
        rootDir: repoRoot,
        maxImplementationLines: 1000,
      }),
    ).toEqual([]);

    const containerIgnorePath = resolve(repoRoot, '.containerignore');
    if (existsSync(containerIgnorePath)) {
      const ignoreLines = readFileSync(containerIgnorePath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('!src/'));
      const allowedSet = new Set(ignoreLines.map((line) => line.slice(1)));

      const expectedSet = new Set<string>();
      const walkExpected = (relDir: string): void => {
        expectedSet.add(`${relDir}/`);
        for (const entry of readdirSync(resolve(repoRoot, relDir), { withFileTypes: true })) {
          const childRel = `${relDir}/${entry.name}`;
          if (entry.isDirectory()) walkExpected(childRel);
          else if (entry.isFile()) expectedSet.add(childRel);
        }
      };
      walkExpected('src');

      // Podman treats unescaped '+' as a repetition operator, even in a literal Kit filename.
      const literalPaths = [...expectedSet].map((name) => name.replaceAll('[', '[[]').replaceAll('+', '[+]'));
      expect([...allowedSet].sort()).toEqual(literalPaths.sort());
    }
  });

  it('ensures every relative Markdown link targeting src/... in live repository docs resolves on disk', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const collectMarkdownFiles = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) collectMarkdownFiles(full, out);
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
      }
      return out;
    };

    const topLevelDocs = [
      'AGENTS.md',
      'GLOSSARY.md',
      'CONTRIBUTING.md',
      'PRODUCT.md',
      'README.md',
      'DESIGN.md',
    ].map((name) => resolve(repoRoot, name));
    const docsRootFiles = readdirSync(resolve(repoRoot, 'docs'), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => resolve(repoRoot, 'docs', entry.name));
    const adrDocs = collectMarkdownFiles(resolve(repoRoot, 'docs/adr'));
    const architectureDocs = collectMarkdownFiles(resolve(repoRoot, 'docs/architecture'));
    const allCheckedDocs = [...topLevelDocs, ...docsRootFiles, ...adrDocs, ...architectureDocs];

    const brokenLinks: string[] = [];
    const linkPattern = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g;

    for (const mdPath of allCheckedDocs) {
      const content = readFileSync(mdPath, 'utf8');
      for (const match of content.matchAll(linkPattern)) {
        const href = match[1]!;
        if (/^(?:https?:|mailto:)/i.test(href)) continue;
        const targetAbs = resolve(dirname(mdPath), href);
        const relTarget = targetAbs
          .slice(repoRoot.length + 1)
          .replaceAll('\\', '/');
        if ((relTarget === 'src' || relTarget.startsWith('src/')) && !existsSync(targetAbs)) {
          const relDoc = mdPath.slice(repoRoot.length + 1).replaceAll('\\', '/');
          brokenLinks.push(`${relDoc} -> ${href} (${relTarget})`);
        }
      }
    }

    expect(brokenLinks).toEqual([]);
  });

  it('allowlists all non-src test inputs in .containerignore so Containerfile npm test succeeds', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const rawRules = readFileSync(resolve(repoRoot, '.containerignore'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));

    const globToRegExp = (pattern: string): RegExp => {
      const normalized = pattern.replace(/^\//, '').replace(/\/$/, '');
      let regex = '^';
      for (let i = 0; i < normalized.length; i++) {
        const ch = normalized[i]!;
        if (ch === '*' && normalized[i + 1] === '*') {
          regex += '.*';
          i += 1;
        } else if (ch === '*') {
          regex += '[^/]*';
        } else if (ch === '?') {
          regex += '[^/]';
        } else if ('\\^$+?.()|[]{}'.includes(ch)) {
          regex += `\\${ch}`;
        } else {
          regex += ch;
        }
      }
      regex += '$';
      return new RegExp(regex);
    };

    const parsedRules = rawRules.map((raw) => {
      const negated = raw.startsWith('!');
      const body = negated ? raw.slice(1) : raw;
      const dirOnly = body.endsWith('/');
      return { negated, dirOnly, matcher: globToRegExp(body) };
    });

    const isIncludedInContainerContext = (relFilePath: string): boolean => {
      const parts = relFilePath.split('/');
      for (let depth = 1; depth <= parts.length; depth++) {
        const isDir = depth < parts.length;
        const candidate = parts.slice(0, depth).join('/');
        let ignored = false;
        for (const rule of parsedRules) {
          if (rule.dirOnly && !isDir) continue;
          if (rule.matcher.test(candidate)) {
            ignored = !rule.negated;
          }
        }
        if (ignored) return false;
      }
      return true;
    };

    const collectMarkdownRelPaths = (relDir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(resolve(repoRoot, relDir), { withFileTypes: true })) {
        const childRel = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) collectMarkdownRelPaths(childRel, out);
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(childRel);
      }
      return out;
    };

    const requiredNonSrcTestInputs = [
      '.containerignore',
      'scripts/desktop-targets.json',
      'scripts/package-desktop-sidecar.sh',
      'AGENTS.md',
      'GLOSSARY.md',
      'CONTRIBUTING.md',
      'PRODUCT.md',
      'README.md',
      'DESIGN.md',
      ...readdirSync(resolve(repoRoot, 'docs'), { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => `docs/${entry.name}`),
      ...collectMarkdownRelPaths('docs/adr'),
      ...collectMarkdownRelPaths('docs/architecture'),
    ];

    const excludedInputs = requiredNonSrcTestInputs.filter((relPath) => !isIncludedInContainerContext(relPath));
    expect(excludedInputs).toEqual([]);
  });
});
