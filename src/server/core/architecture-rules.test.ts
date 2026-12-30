import { execFileSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { marked } from 'marked';
import Type from 'typebox';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { walkTokens } from '../../shared/core/markdown.js';
import { scanArchitectureViolations } from './architecture-rules.js';
import { openMigratedTestDb } from './persistence/test-db.test-helper.js';

function lines(count: number, line = 'export const value = 1;'): string {
  return `${Array.from({ length: count }, (_, idx) => `${line} // ${idx}`).join('\n')}\n`;
}

describe('scanArchitectureViolations', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const tempDirs: string[] = [];

  /** Writes a source tree. A slice gets the smallest valid fence unless the tree brings its own. */
  function makeTree(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'factory-arch-rules-'));
    tempDirs.push(root);
    const fences: Record<string, string> = {};
    for (const file of Object.keys(files)) {
      const [folder, tier, slice] = /^src\/(\w+)\/slices\/([\w-]+)\//.exec(file) ?? [];
      if (folder) fences[`${folder}fence.json`] = JSON.stringify({ tags: [`${tier}/${slice}`] });
    }
    for (const [path, content] of Object.entries({ ...fences, ...files })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content, 'utf8');
    }
    return root;
  }

  const scan = (files: Record<string, string>) => scanArchitectureViolations({ rootDir: makeTree(files) });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('flags non-test non-SQL files exceeding 1,000 lines while allowing 1,000-line files, tests, SQL, and portal.css', () => {
    expect(scan({
      'src/server/oversized.ts': lines(1001),
      'src/server/at-limit.ts': lines(1000),
      'src/server/empty.ts': '',
      'src/server/huge.test.ts': lines(2500),
      'src/server/huge.e2e.test.ts': lines(1800),
      'src/server/core/persistence/test-db.test-helper.ts': lines(1200),
      'src/server/core/persistence/migrations/001-init.sql': lines(2000, 'SELECT 1;'),
      'src/web/portal.css': lines(2200, ':root { --token: 1px; }'),
    })).toMatchObject([{ rule: 'max-file-lines', file: 'src/server/oversized.ts', lineCount: 1001 }]);
  });

  it('applies the most specific limit and reports one that no file needs', () => {
    const rootDir = makeTree({ 'src/a/one.ts': lines(4), 'src/a/two.ts': lines(4).trimEnd(), 'src/c.ts': lines(1001) });
    const limits = { 'src/a/': 3, 'src/a/two.ts': 4, 'src/b/': 5 };
    expect(scanArchitectureViolations({ rootDir, limits })).toEqual([
      {
        rule: 'max-file-lines',
        file: 'src/a/one.ts',
        lineCount: 4,
        message: 'src/a/one.ts has 4 lines, but src/a/ allows 3. Split it.',
      },
      { rule: 'unused-limit', file: 'src/b/', message: 'No file is at src/b/. Remove its limit. A folder ends in "/".' },
      expect.objectContaining({ rule: 'max-file-lines', file: 'src/c.ts' }),
    ]);
  });

  it('forbids files that only pass code on', () => {
    expect(scan({ 'src/shared/core/index.ts': "export * from './constants.js';\n" })).toEqual([{
      rule: 'no-barrel-index',
      file: 'src/shared/core/index.ts',
      message: 'src/shared/core/index.ts only passes code on. Import from the files themselves.',
    }]);
  });

  it('keeps the server out of the portal, except in E2E tests and their helper', () => {
    expect(scan({
      'src/server/core/app.ts': 'export const app = true;\n',
      'src/web/shell/Page.svelte': '<script lang="ts">\n  import { app } from "../../server/core/app.js";\n</script>\n{app}\n',
      'src/web/shell/page.test.ts': "import type { app } from '../../server/core/app.js';\n",
      'src/web/shell/page.test-helper.ts': "import { app } from '../../server/core/app.js';\n",
      'src/web/shell/AppShell.e2e.test.ts': "import { app } from '../../server/core/app.js';\n",
      'src/web/shell/e2e.test-helper.ts': "import { app } from '../../server/core/app.js';\n",
      'src/web/shell/clean.ts': 'export const snippet = `import { app } from "../../server/core/app.js"`;\n',
    })).toEqual([
      {
        rule: 'wrong-tier',
        file: 'src/web/shell/Page.svelte',
        message: "src/web/shell/Page.svelte uses src/server/core/app.ts. The portal can't use the server. Share code through src/shared/.",
      },
      expect.objectContaining({ rule: 'wrong-tier', file: 'src/web/shell/page.test-helper.ts' }),
      expect.objectContaining({ rule: 'wrong-tier', file: 'src/web/shell/page.test.ts' }),
    ]);
  });

  it('lets the server and the portal use shared code, but nothing else outside their tier', () => {
    expect(scan({
      'src/shared/slices/runs/constants.ts': 'export const LIMIT = 1;\n',
      'src/server/slices/jobs/crud.ts': "import { LIMIT } from '../../../shared/slices/runs/constants.js';\nexport const limit = LIMIT;\n",
      'src/web/slices/jobs/api.ts': "import { LIMIT } from '../../../shared/slices/runs/constants.js';\nexport const limit = LIMIT;\n",
      'src/shared/core/leak.ts': "import { limit } from '../../server/slices/jobs/crud.js';\nexport const x = limit;\n",
      'src/shared/slices/runs/leak.ts': "import type { limit } from '../../../web/slices/jobs/api.js';\nexport type X = typeof limit;\n",
      'src/shared/slices/runs/leak.test.ts': "import { limit } from '../../../server/slices/jobs/crud.js';\nexport const x = limit;\n",
      'src/server/core/leak.ts': "import { limit } from '../../web/slices/jobs/api.js';\nexport const x = limit;\n",
      'src/tools/report.ts': "import { limit } from '../server/slices/jobs/crud.js';\nexport const x = limit;\n",
      'src/server/slices/jobs/leak.test.ts': "import { limit } from '../../../web/slices/jobs/api.js';\nexport const x = limit;\n",
    })).toEqual([
      {
        rule: 'wrong-tier',
        file: 'src/server/core/leak.ts',
        message: "src/server/core/leak.ts uses src/web/slices/jobs/api.ts. The server can't use the portal. Share code through src/shared/.",
      },
      {
        rule: 'wrong-tier',
        file: 'src/shared/core/leak.ts',
        message: "src/shared/core/leak.ts uses src/server/slices/jobs/crud.ts. Shared code can't use the server or the portal. Move it to the one that needs it.",
      },
      expect.objectContaining({ rule: 'wrong-tier', file: 'src/shared/slices/runs/leak.ts' }),
      {
        rule: 'wrong-tier',
        file: 'src/tools/report.ts',
        message: 'src/tools/report.ts uses src/server/slices/jobs/crud.ts. Only shared, server and web belong in src/. Move it into one of them.',
      },
    ]);
  });

  it('keeps slices out of the code around them, except types in the shell and the code that assembles the app', () => {
    expect(scan({
      'src/shared/slices/runs/schemas.ts': 'export const RunSchema = {};\nexport interface RunDto { readonly id: string }\n',
      'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "exports": [{ "modules": "module", "accessibleTo": "server/composition" }] }',
      'src/server/slices/runs/module.ts': 'export const createRuns = () => ({});\n',
      'src/web/slices/runs/fence.json': '{ "tags": ["web/runs"], "exports": [{ "modules": "RunsPage.svelte", "accessibleTo": "web/composition" }] }',
      'src/web/slices/runs/RunsPage.svelte': '<p>runs</p>\n',
      'src/shared/core/bad.ts': "export * from '../slices/runs/schemas.js';\n",
      'src/shared/core/bad-type.ts': "import type { RunDto } from '../slices/runs/schemas.js';\nexport type T = RunDto;\n",
      'src/server/core/http/bad-guard.ts': "import { createRuns } from '../../slices/runs/module.js';\nexport const ref = createRuns;\n",
      'src/web/hooks.client.ts': "import './slices/runs/RunsPage.svelte';\n",
      'src/web/shell/layout/BadRail.svelte': "<script lang=\"ts\">\n  const load = () => import('../../slices/runs/RunsPage.svelte');\n</script>\n",
      'src/web/shell/http/bad-value.ts': "import { RunSchema } from '../../../shared/slices/runs/schemas.js';\nexport const s = RunSchema;\n",
      'src/web/shell/http/loads-the-file.ts': "import { type RunDto } from '../../../shared/slices/runs/schemas.js';\nexport type Dto = RunDto;\n",
      'src/web/shell/http/portal-type.ts': "import type RunsPage from '../../slices/runs/RunsPage.svelte';\nexport type P = RunsPage;\n",
      'src/web/shell/http/shared-type.ts': "import type { RunDto } from '../../../shared/slices/runs/schemas.js';\nexport type Dto = RunDto;\n",
      'src/server/core/http/guard.test.ts': "import '../../slices/runs/module.js';\n",
      'src/server/core/composition/portal.ts': "import { createRuns } from '../../slices/runs/module.js';\nexport const p = createRuns;\n",
      'src/web/routes/runs/+page.svelte': '<script lang="ts">\n  import RunsPage from "../../slices/runs/RunsPage.svelte";\n</script>\n<RunsPage />\n',
      'src/web/shell/AppShell.svelte': '<script lang="ts">\n  const page = () => import("../slices/runs/RunsPage.svelte");\n</script>\n',
      'src/web/shell/AppShell.test.ts': "import RunsPage from '../slices/runs/RunsPage.svelte';\nexport const t = RunsPage;\n",
      'src/web/shell/AppShell.e2e.test.ts': "import { createRuns } from '../../server/slices/runs/module.js';\nexport const e = createRuns;\n",
    })).toEqual([
      {
        rule: 'no-core-or-shell-to-slices-import',
        file: 'src/server/core/http/bad-guard.ts',
        message: 'src/server/core/http/bad-guard.ts uses runs/module. Only the code that assembles the app may use slices from outside. Let it pass in what this file needs.',
      },
      {
        rule: 'no-core-or-shell-to-slices-import',
        file: 'src/server/core/http/guard.test.ts',
        message: 'src/server/core/http/guard.test.ts uses runs/module. Only the code that assembles the app may use slices from outside. Move this test there or into the slice.',
      },
      expect.objectContaining({ rule: 'no-core-or-shell-to-slices-import', file: 'src/shared/core/bad-type.ts' }),
      expect.objectContaining({ rule: 'no-core-or-shell-to-slices-import', file: 'src/shared/core/bad.ts' }),
      expect.objectContaining({ rule: 'no-core-or-shell-to-slices-import', file: 'src/web/hooks.client.ts' }),
      expect.objectContaining({ rule: 'no-core-or-shell-to-slices-import', file: 'src/web/shell/http/bad-value.ts' }),
      {
        rule: 'no-core-or-shell-to-slices-import',
        file: 'src/web/shell/http/loads-the-file.ts',
        message: 'src/web/shell/http/loads-the-file.ts uses runs/schemas. The shell may only take types from a shared slice, with "import type".',
      },
      expect.objectContaining({ rule: 'no-core-or-shell-to-slices-import', file: 'src/web/shell/http/portal-type.ts' }),
      expect.objectContaining({ rule: 'no-core-or-shell-to-slices-import', file: 'src/web/shell/layout/BadRail.svelte' }),
    ]);
  });

  it('keeps other code from the code that assembles the app, and production code from tests', () => {
    expect(scan({
      'src/server/main.ts': 'export const start = 1;\n',
      'src/server/core/composition/portal.ts': '',
      'src/server/core/app.ts': "import './composition/portal.js';\n",
      'src/server/core/telemetry/routes.ts': "import '../composition/portal.js';\n",
      'src/server/slices/jobs/warm.ts': "import '../../core/app.js';\n",
      'src/server/slices/jobs/run.ts': "import { start } from '../../main.js';\nexport const x = start;\n",
      'src/server/slices/jobs/run.test.ts': "import { start } from '../../main.js';\nexport const x = start;\n",
      'src/web/routes/Portal.test-helper.svelte': "<script lang=\"ts\">\n  import '../slices/jobs/JobsPage.svelte';\n</script>\n",
      'src/web/slices/jobs/JobsPage.svelte': "<script lang=\"ts\">\n  import '../../routes/+page.svelte';\n</script>\n",
      'src/web/routes/+page.svelte': "<script lang=\"ts\">\n  import Portal from './Portal.test-helper.svelte';\n</script>\n<Portal />\n",
      'src/web/shell/data.test-helper.ts': '',
      'src/web/shell/data.ts': "import './data.test-helper';\n",
    })).toEqual([
      {
        rule: 'uses-assembler',
        file: 'src/server/core/telemetry/routes.ts',
        message: 'src/server/core/telemetry/routes.ts uses src/server/core/composition/portal.ts, which assembles the app. Let it pass in what this file needs.',
      },
      expect.objectContaining({ rule: 'uses-assembler', file: 'src/server/slices/jobs/run.ts' }),
      expect.objectContaining({ rule: 'uses-assembler', file: 'src/server/slices/jobs/warm.ts' }),
      {
        rule: 'uses-test-code',
        file: 'src/web/routes/+page.svelte',
        message: 'src/web/routes/+page.svelte uses src/web/routes/Portal.test-helper.svelte, which is only for tests. Move what it needs out of there.',
      },
      expect.objectContaining({ rule: 'uses-test-code', file: 'src/web/shell/data.ts' }),
      expect.objectContaining({ rule: 'uses-assembler', file: 'src/web/slices/jobs/JobsPage.svelte' }),
    ]);
  });

  describe('fences', () => {
    it('asks for one in every slice, where a tag is enough', () => {
      const rootDir = makeTree({ 'src/web/slices/x/Page.svelte': '<p>x</p>\n', 'src/shared/slices/y/schemas.ts': '' });
      rmSync(join(rootDir, 'src/web/slices/x/fence.json'));
      expect(scanArchitectureViolations({ rootDir })).toEqual([{
        rule: 'missing-fence',
        file: 'src/web/slices/x',
        message: 'src/web/slices/x has no fence.json. Add one with "tags": ["web/x"].',
      }]);
    });

    it.each([
      ['{ "tags": ["web/x"], "export": ["model"] }', "/export isn't allowed"],
      ['{ "tags": ["web/x"], "imports": "web/y" }', '/imports must be array'],
      ['{ "tags": ["web/y"] }', 'its tag has to be "web/x"'],
      ['{ "tags": ["web/x"], "tables": ["runs"] }', 'only a server slice owns tables'],
      ['{ "tags": ["web/x"], }', 'Expected double-quoted property name in JSON at position 21 (line 1 column 22)'],
      ['{ "tags": ["web/x"], "exports": [{ "modules": "model", "accessibelTo": "web/y" }] }', '/exports/0 has to be a file name, or an object with "modules" and "accessibleTo"'],
    ])('says only what is wrong with %s', (fence, problem) => {
      expect(scan({
        'src/web/slices/x/fence.json': fence,
        'src/web/slices/x/model.ts': '',
        'src/web/slices/y/fence.json': '{ "tags": ["web/y"], "imports": ["web/x"] }',
        'src/web/slices/y/api.ts': "import '../x/model.js';\n",
      })).toEqual([{
        rule: 'invalid-fence',
        file: 'src/web/slices/x/fence.json',
        message: `src/web/slices/x/fence.json isn't valid: ${problem}.`,
      }]);
    });

    it('finds a fence that nothing reads', () => {
      expect(scan({ 'src/server/core/fence.json': '{ "tags": ["server/core"] }' })).toEqual([{
        rule: 'invalid-fence',
        file: 'src/server/core/fence.json',
        message: "src/server/core/fence.json isn't valid: it has to be in a slice.",
      }]);
    });

    it('lets a slice use only the public files of the slices it lists', () => {
      expect(scan({
        'src/web/slices/runs/fence.json': '{ "tags": ["web/runs"], "exports": ["types", "stable.svelte", "Bar.svelte"] }',
        'src/web/slices/runs/types.ts': 'export interface Run { id: string }\n',
        'src/web/slices/runs/stable.svelte.ts': 'export const stable = 1;\n',
        'src/web/slices/runs/Bar.svelte': '<p>bar</p>\n',
        'src/web/slices/runs/model.ts': 'export interface Model { id: string }\n',
        'src/web/slices/jobs/fence.json': '{ "tags": ["web/jobs"], "imports": ["web/runs"] }',
        'src/web/slices/jobs/allowed.ts': "import { stable } from '../runs/stable.svelte.js';\nimport type { Run } from '../runs/types.js';\nexport type X = [typeof stable, Run];\n",
        'src/web/slices/jobs/JobsPage.svelte': "<script lang=\"ts\">\n  import Bar from '../runs/Bar.svelte';\n  import type { Model } from '../runs/model.js';\n  const { model }: { model: Model } = $props();\n</script>\n<Bar />{model.id}\n",
        'src/web/slices/jobs/private.test.ts': "import type { Model } from '../runs/model.js';\nexport type X = Model;\n",
        'src/web/slices/skills/page.ts': "import type { Run } from '../runs/types.js';\nexport type X = Run;\n",
      })).toEqual([
        {
          rule: 'private-file',
          file: 'src/web/slices/jobs/JobsPage.svelte',
          message: 'src/web/slices/jobs/JobsPage.svelte uses runs/model, which the runs slice keeps private.\n' +
            'Use one of its public files, or add "model" to "exports" in src/web/slices/runs/fence.json.',
        },
        {
          rule: 'undeclared-slice',
          file: 'src/web/slices/skills/page.ts',
          message: 'src/web/slices/skills/page.ts uses runs/types, but the skills slice doesn\'t list "web/runs".\n' +
            'If it should use it, add it to "imports" in src/web/slices/skills/fence.json.',
        },
      ]);
    });

    it('lets a server slice offer only its module and types to other slices', () => {
      expect(scan({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "exports": ["module", { "modules": "store", "accessibleTo": "server/jobs" }] }',
        'src/server/slices/runs/module.ts': '',
        'src/server/slices/runs/store.ts': '',
        'src/server/slices/runs/engine/ports.ts': '',
        'src/server/slices/jobs/fence.json': '{ "tags": ["server/jobs"], "imports": ["server/runs"] }',
        'src/server/slices/jobs/crud.ts': "import '../runs/module.js';\nimport '../runs/store.js';\nimport '../runs/engine/ports.js';\n",
      })).toEqual([
        {
          rule: 'private-file',
          file: 'src/server/slices/jobs/crud.ts',
          message: 'src/server/slices/jobs/crud.ts uses runs/engine/ports, which the runs slice keeps private.\nAsk it through runs/module or runs/types.',
        },
        {
          rule: 'server-public-file',
          file: 'src/server/slices/runs/fence.json',
          message: 'src/server/slices/runs/fence.json offers "store" to other slices. A server slice offers only "module" and "types".',
        },
      ]);
    });

    it('keeps some files for the code that assembles the app', () => {
      expect(scan({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "exports": [{ "modules": ["module", "routes"], "accessibleTo": "server/composition" }] }',
        'src/server/slices/runs/module.ts': '',
        'src/server/slices/runs/routes.ts': '',
        'src/server/slices/runs/store.ts': '',
        'src/server/main.ts': "import './slices/runs/module.js';\n",
        'src/server/core/composition/routes.ts': "import '../../slices/runs/routes.js';\nimport '../../slices/runs/store.js';\n",
        'src/server/slices/jobs/fence.json': '{ "tags": ["server/jobs"], "imports": ["server/runs"] }',
        'src/server/slices/jobs/crud.ts': "import '../runs/routes.js';\nimport '../runs/module.js';\n",
      })).toEqual([
        {
          rule: 'private-file',
          file: 'src/server/core/composition/routes.ts',
          message: 'src/server/core/composition/routes.ts uses runs/store, which the runs slice keeps private.\n' +
            'Use one of its public files, or add { "modules": "store", "accessibleTo": "server/composition" } to "exports" in src/server/slices/runs/fence.json.',
        },
        {
          rule: 'assembly-only',
          file: 'src/server/slices/jobs/crud.ts',
          message: 'src/server/slices/jobs/crud.ts uses runs/routes, which is only for the code that assembles the app.\nAsk it through runs/module or runs/types.',
        },
        {
          rule: 'assembly-only',
          file: 'src/server/slices/jobs/crud.ts',
          message: 'src/server/slices/jobs/crud.ts uses runs/module, which is only for the code that assembles the app.\n' +
            'Use one of its public files, or add "module" to "exports" in src/server/slices/runs/fence.json.',
        },
      ]);
    });

    it('lets a folder with its own fence use the slice around it, but not the other way round', () => {
      expect(scan({
        'src/server/slices/identity/fence.json': '{ "tags": ["server/identity"], "exports": [{ "modules": "device-flow", "accessibleTo": "server/runs/proofs" }] }',
        'src/server/slices/identity/device-flow.ts': '',
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"] }',
        'src/server/slices/runs/store.ts': '',
        'src/server/slices/runs/proofs/fence.json': '{ "tags": ["server/runs/proofs"], "imports": ["server/identity"] }',
        'src/server/slices/runs/proofs/prove.ts': "import '../store.js';\nimport '../../identity/device-flow.js';\n",
        'src/server/slices/runs/module.ts': "import './proofs/prove.js';\n",
      })).toMatchObject([
        { rule: 'slice-cycle', message: expect.stringContaining('runs → runs/proofs → runs.') },
        { rule: 'private-file', file: 'src/server/slices/runs/module.ts' },
        { rule: 'undeclared-slice', file: 'src/server/slices/runs/module.ts' },
      ]);
    });

    it('holds such a folder to the rules of a slice', () => {
      expect(scan({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"] }',
        'src/server/slices/runs/store/fence.json': '{ "tags": ["server/runs/store"], "exports": ["queries"] }',
        'src/server/slices/runs/store/queries.ts': '',
        'src/server/slices/jobs/fence.json': '{ "tags": ["server/jobs"], "imports": ["server/runs/store"] }',
        'src/server/slices/jobs/crud.ts': "import '../runs/store/queries.js';\n",
      })).toMatchObject([{ rule: 'server-public-file', file: 'src/server/slices/runs/store/fence.json' }]);
    });

    it('finds slices that use each other in a circle', () => {
      expect(scan({
        'src/web/slices/overview/fence.json': '{ "tags": ["web/overview"], "exports": ["bar"], "imports": ["web/insights"] }',
        'src/web/slices/overview/bar.ts': "import '../insights/tip.js';\n",
        'src/web/slices/insights/fence.json': '{ "tags": ["web/insights"], "exports": ["tip"], "imports": ["web/runs"] }',
        'src/web/slices/insights/tip.ts': "import '../runs/types.js';\n",
        'src/web/slices/runs/fence.json': '{ "tags": ["web/runs"], "exports": ["types"], "imports": ["web/overview"] }',
        'src/web/slices/runs/types.ts': "import '../overview/bar.js';\n",
      })).toEqual([{
        rule: 'slice-cycle',
        file: 'src/web/slices/insights/fence.json',
        message: 'Slices use each other in a circle: insights → runs → overview → insights.\nMove what they share into one of them, or into core.',
      }]);
    });

    it('reports entries that are no longer needed', () => {
      expect(scan({
        'src/web/slices/runs/fence.json': '{ "tags": ["web/runs"], "exports": ["Page.svelte", { "modules": "api", "accessibleTo": "web/composition" }], "imports": ["web/jobs", "shared/runs"] }',
        'src/web/slices/runs/Page.svelte': '',
        'src/web/slices/runs/api.ts': '',
        'src/web/slices/jobs/api.ts': '',
        'src/web/slices/jobs/api.test.ts': "import '../runs/api.js';\n",
        'src/web/routes/+page.svelte': '<script lang="ts">\n  import "../slices/runs/Page.svelte";\n</script>\n',
        'src/shared/slices/runs/fence.json': '{ "tags": ["shared/runs"], "exports": ["schemas"] }',
        'src/shared/slices/runs/schemas.ts': '',
        'src/server/main.ts': "import '../shared/slices/runs/schemas.js';\n",
      }).map(({ message }) => message)).toEqual([
        'src/shared/slices/runs/fence.json opens "schemas" to other shared slices, but none uses it. Remove it.',
        'src/web/slices/runs/fence.json opens "Page.svelte" to other web slices, but none uses it. Remove it, or limit it with "accessibleTo".',
        'src/web/slices/runs/fence.json offers "api" to web/composition, which doesn\'t use it. Remove that.',
        'src/web/slices/runs/fence.json lists "web/jobs" in "imports", but doesn\'t use it. Remove it.',
        'src/web/slices/runs/fence.json lists "shared/runs" in "imports", but only slices of its own tier belong there. Remove it.',
      ]);
    });

    it('accepts a file that is open to slices and named for the code that assembles the app', () => {
      expect(scan({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "exports": ["module", { "modules": "module", "accessibleTo": "server/composition" }] }',
        'src/server/slices/runs/module.ts': '',
        'src/server/main.ts': "import './slices/runs/module.js';\n",
        'src/server/slices/jobs/fence.json': '{ "tags": ["server/jobs"], "imports": ["server/runs"] }',
        'src/server/slices/jobs/crud.ts': "import '../runs/module.js';\n",
      })).toEqual([]);
    });
  });

  describe('tables', () => {
    const scanTables = (files: Record<string, string>, names: string[], sharedReads: Record<string, string[]> = {}) =>
      scanArchitectureViolations({ rootDir: makeTree(files), tables: { names, sharedReads } });

    it('gives every table exactly one owner', () => {
      expect(scanTables({
        'src/server/slices/jobs/fence.json': '{ "tags": ["server/jobs"], "tables": ["runs"] }',
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "tables": ["runs", "gone"] }',
      }, ['runs', 'users'])).toEqual([
        {
          rule: 'unowned-table',
          file: 'src/server/core/persistence/migrations.ts',
          message: 'No slice owns the table "users". Add it to "tables" in the fence of the slice that writes it.',
        },
        {
          rule: 'shared-table',
          file: 'src/server/slices/runs/fence.json',
          message: 'The table "runs" is in two fences: server/jobs and server/runs. Keep it in one.',
        },
        {
          rule: 'unused-entry',
          file: 'src/server/slices/runs/fence.json',
          message: 'src/server/slices/runs/fence.json lists the table "gone", which doesn\'t exist. Remove it.',
        },
      ]);
    });

    it('keeps the tables of a slice from other code', () => {
      expect(scanTables({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "tables": ["runs"] }',
        'src/server/slices/runs/store.ts': "export const sql = 'UPDATE runs SET state=?';\n",
        'src/server/core/persistence/migrations.ts': "export const sql = 'UPDATE runs SET state=?';\n",
        'src/server/core/telemetry/routes.ts': "export const sql = 'INSERT INTO runs VALUES (?)';\n",
        'src/server/slices/jobs/labels.ts': "export const hint = 'Pick one from runs';\n",
        'src/server/slices/jobs/store.ts': 'export const sql = `SELECT 1\n  FROM job_records j JOIN runs r ON r.id=j.run_id`;\n',
        'src/server/slices/jobs/store.test.ts': "export const sql = 'DELETE FROM runs';\n",
      }, ['runs'])).toEqual([
        {
          rule: 'foreign-table',
          file: 'src/server/core/telemetry/routes.ts',
          message: 'src/server/core/telemetry/routes.ts changes the table "runs", which belongs to server/runs.\nLet the code that assembles the app pass in what this file needs.',
        },
        {
          rule: 'foreign-table',
          file: 'src/server/slices/jobs/store.ts',
          message: 'src/server/slices/jobs/store.ts reads the table "runs", which belongs to server/runs.\nAsk that slice through its module.',
        },
      ]);
    });

    it.each([
      'UPDATE OR IGNORE runs SET state=?', 'INSERT OR REPLACE INTO runs VALUES (?)', 'DELETE FROM "runs"', 'INSERT INTO main.runs VALUES (?)',
      'DROP TABLE IF EXISTS runs', 'ALTER TABLE runs ADD COLUMN note TEXT',
    ])('sees that %s changes the table', (sql) => {
      expect(scanTables({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "tables": ["runs"] }',
        'src/server/slices/jobs/store.ts': `export const sql = ${JSON.stringify(sql)};\n`,
      }, ['runs'], { runs: ['server/jobs'] })).toContainEqual(expect.objectContaining({ rule: 'foreign-table', file: 'src/server/slices/jobs/store.ts' }));
    });

    it('counts the tables a file names when its SQL fills one in', () => {
      expect(scanTables({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "tables": ["run_pieces", "runs"] }',
        'src/server/slices/jobs/clear.ts': "for (const table of ['run_pieces', 'job_runs']) db.exec(`DELETE FROM ${table} WHERE id=1`);\n",
        'src/server/slices/jobs/labels.ts': "export const kind = 'runs';\n",
      }, ['run_pieces', 'runs'])).toEqual([{
        rule: 'foreign-table',
        file: 'src/server/slices/jobs/clear.ts',
        message: 'src/server/slices/jobs/clear.ts changes the table "run_pieces", which belongs to server/runs.\nAsk that slice through its module.',
      }]);
    });

    it('counts every table that fits when SQL fills in a part of its name', () => {
      expect(scanTables({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "tables": ["run_pieces", "run_sessions", "runs"] }',
        'src/server/slices/runs/store.ts': 'export const clear = (kind: string) => `DELETE FROM run_${kind} WHERE run_id=?`;\n',
        'src/server/slices/jobs/clear.ts': "for (const kind of ['pieces', 'sessions']) db.exec(`DELETE FROM run_${kind} WHERE run_id=1`);\n",
        'src/server/slices/jobs/old.ts': "export const sql = (old: boolean) => `DELETE FROM runs${old ? '_old' : ''}`;\n",
      }, ['run_pieces', 'run_sessions', 'runs'])).toMatchObject([
        { rule: 'foreign-table', message: expect.stringContaining('changes the table "run_pieces"') },
        { rule: 'foreign-table', message: expect.stringContaining('changes the table "run_sessions"') },
        { rule: 'foreign-table', message: expect.stringContaining('changes the table "runs"') },
      ]);
    });

    it('reports SQL whose table the file never names', () => {
      expect(scanTables({
        'src/server/slices/jobs/changed.ts': "export const sql = (state: string) => `SELECT 1 FROM job_runs WHERE state IS DISTINCT FROM ${state}`;\n",
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "tables": ["runs"] }',
        'src/server/slices/jobs/clear.ts': "import { TABLES } from './constants.js';\nfor (const table of TABLES) db.exec(`DELETE FROM ${table}`);\n",
      }, ['runs'])).toEqual([{
        rule: 'unknown-table',
        file: 'src/server/slices/jobs/clear.ts',
        message: 'src/server/slices/jobs/clear.ts fills in the table of its SQL, but names no table, so nobody can check who owns it. Name the tables in this file.',
      }]);
    });

    it('wants a shared read gone once the reader owns the table', () => {
      expect(scanTables({
        'src/server/slices/jobs/fence.json': '{ "tags": ["server/jobs"], "tables": ["runs"] }',
        'src/server/slices/jobs/store.ts': "export const sql = 'SELECT 1 FROM runs';\n",
      }, ['runs'], { runs: ['server/jobs'] })).toMatchObject([{ rule: 'unused-shared-read', file: 'server/jobs' }]);
    });

    it('lets listed code read a table but not change it, until it no longer reads it', () => {
      expect(scanTables({
        'src/server/slices/runs/fence.json': '{ "tags": ["server/runs"], "tables": ["runs"] }',
        'src/server/slices/jobs/store.ts': "export const sql = 'SELECT 1 FROM runs';\n",
        'src/server/core/telemetry/routes.ts': "export const sql = 'DELETE FROM runs';\n",
        'src/server/slices/insights/reads.ts': "export const sql = ['SELECT 1 FROM runs', 'UPDATE runs SET state=?'];\n",
      }, ['runs'], { runs: ['server/insights', 'server/jobs', 'src/server/core/telemetry/routes.ts'] })).toEqual([
        {
          rule: 'foreign-table',
          file: 'src/server/core/telemetry/routes.ts',
          message: 'src/server/core/telemetry/routes.ts changes the table "runs", which belongs to server/runs.\nLet the code that assembles the app pass in what this file needs.',
        },
        {
          rule: 'unused-shared-read',
          file: 'src/server/core/telemetry/routes.ts',
          message: 'src/server/core/telemetry/routes.ts no longer reads the table "runs". Remove it from the list of shared reads.',
        },
        expect.objectContaining({ rule: 'foreign-table', file: 'src/server/slices/insights/reads.ts' }),
      ]);
    });
  });

  it('keeps the portal template and route entries in the web build and generated files outside src', () => {
    const web = resolve(import.meta.dirname, '../../web');
    expect(readdirSync(web).sort(), 'A new part of the portal belongs in routes/, shell/ or a slice').toEqual([
      'app.d.ts', 'app.html', 'hooks.client.test.ts', 'hooks.client.ts', 'hooks.ts', 'params.ts',
      'portal.css', 'routes', 'shell', 'slices', 'theme.test.ts', 'type-floor.test.ts',
    ]);
    expect(existsSync(join(web, 'routes', '+layout.svelte'))).toBe(true);
  });

  // The smaller limits keep these files from growing back into the large ones they were split from.
  const limits = {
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

  // Code that still reads a table of another slice. A new reader fails, so this list can only get shorter.
  const [workers, telemetry] = ['src/server/core/composition/workers.ts', 'src/server/core/telemetry/routes.ts'];
  const sharedReads = {
    artifact_branches: ['server/repo-connectors', 'server/repositories'],
    current_connections: ['server/artifacts', 'server/repo-connectors'],
    delegated_grants: ['server/settings', workers, telemetry],
    identities: ['server/repo-connectors', 'server/settings', workers, telemetry],
    management_flows: ['server/identity'],
    management_owner: ['server/identity', 'server/repo-connectors', workers, telemetry],
    mcp_server_secrets: ['server/identity'],
    portal_sessions: ['server/artifacts'],
    repo_connections: ['server/jobs'],
    repositories: ['server/repo-connectors', 'server/runs'],
    repository_rows: ['server/artifacts'],
    users: ['server/settings', workers],
  };

  it('finds no violations in this repository', () => {
    const db = openMigratedTestDb();
    const names = db.prepare<[], string>("SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'").pluck().all();
    db.close();
    expect(scanArchitectureViolations({ rootDir: repoRoot, limits, tables: { names, sharedReads } })).toEqual([]);
  });

  it('keeps shared and server code in core and slices', () => {
    const advice = 'New code belongs in core/ or in a slice';
    expect(readdirSync(resolve(repoRoot, 'src/shared')).sort(), advice).toEqual(['core', 'slices']);
    expect(readdirSync(resolve(repoRoot, 'src/server')).sort(), advice).toEqual([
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
      '.impeccable/design-full.md',
      '.impeccable/surfaces/*.md',
      'agents/**/*.md',
    ], { cwd: repoRoot })
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => trackedFiles === null || trackedFiles.has(file)),
  ];

  /** The Markdown, source and agent files that a document links to with a relative path. */
  const linkedFiles = (file: string): string[] => {
    const path = resolve(repoRoot, file);
    const linked: string[] = [];
    walkTokens(marked.lexer(readFileSync(path, 'utf8')), (token) => {
      if (token.type !== 'link' && token.type !== 'image') return;
      const [href] = token.href.split('#');
      if (!href || /^(?:[a-z]+:|\/\/)/i.test(href)) return;
      const local = relative(repoRoot, resolve(dirname(path), decodeURIComponent(href))).replaceAll('\\', '/');
      if (local.endsWith('.md') || /^(?:src|agents)(?:\/|$)/.test(local)) linked.push(local);
    });
    return linked;
  };

  it('resolves links between documents and to source files in the build context', () => {
    const brokenLinks = documents.flatMap((file) =>
      linkedFiles(file).filter((local) => !existsSync(resolve(repoRoot, local))).map((local) => `${file} -> ${local}`));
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
      '.github/workflows/release.yml',
      '.npmrc',
      '.oxlintrc.json',
      'scripts/bundle-desktop-server.mjs',
      'scripts/prepare-model.mjs',
      'scripts/prune-inference.mjs',
      'scripts/stage-model.mjs',
      'scripts/smoke-embedding.mjs',
      'scripts/verify-language-packs.mjs',
      'scripts/verify-parser-runtime.mjs',
      'scripts/seed-language-packs.mjs',
      'catalog/languages/typescript.json',
      'scripts/desktop-targets.json',
      'scripts/licenses/MIT.txt',
      'scripts/licenses/webview2-com-sys.txt',
      'scripts/package-desktop-sidecar.sh',
      'scripts/unpack-desktop-package.sh',
      'scripts/prove-update.sh',
      'scripts/release-assets.sh',
      'scripts/rust-licenses.mjs',
      'scripts/set-version.sh',
      'scripts/update.sh',
      'src-tauri/Cargo.lock',
      'src-tauri/app/Cargo.toml',
      'src-tauri/app/tauri.conf.json',
      'src-tauri/protocol/Cargo.toml',
      'src-tauri/supervisor/Cargo.toml',
      'src-tauri/vault-key/Cargo.toml',
      'src/server/main.ts',
      'src/web/routes/runs/[runId=opaque]/+page.ts',
      ...documents,
      ...documents.flatMap(linkedFiles),
    ];
    expect(needed.filter((path) => !reachesTheImage(path))).toEqual([]);
    expect(['tools/csharp/bin/Factory.Binding', 'tools/csharp/private.json', '.csharp/release',
      '.models/fixture/onnx/model.onnx', '.models/granite/assets.json'].filter(reachesTheImage)).toEqual([]);
    expect(['catalog/private.json', 'catalog/languages/unknown.wasm'].filter(reachesTheImage)).toEqual([]);

    const secrets = ['.env.local', '.npmrc', 'factory.sqlite-wal', 'tls.key', 'tls.pem', 'tls.p12', 'tls.pfx', 'tls.crt', 'tls.cer'];
    expect(secrets.map((name) => `src/server/${name}`).filter(reachesTheImage)).toEqual([]);
  });
});
