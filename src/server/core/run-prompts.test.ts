import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';

const root = resolve(import.meta.dirname, '../../..');
const generator = resolve(root, 'scripts/generate-run-prompts.mjs');

async function fixture() {
  expect(existsSync(generator)).toBe(true);
  const { generateRunPrompts } = await import(pathToFileURL(generator).href) as {
    generateRunPrompts(root: string, mode: 'check' | 'write', report?: (message: string) => void): Promise<readonly string[]>;
  };
  const dir = mkdtempSync(join(tmpdir(), 'run prompts '));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['agents', 'prompts']) cpSync(join(root, name), join(dir, name), { recursive: true });
  return { dir, generate: (mode: 'check' | 'write', report?: (message: string) => void) => generateRunPrompts(dir, mode, report) };
}

const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function probe(source: string, env = process.env) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: root, env, encoding: 'utf8', timeout: 10_000,
  });
}

describe('run instruction generation', () => {
  it('published renderer works offline and rejects a partial render', () => {
    const result = probe(`
      delete process.env.POML_TRACE;
      const { poml } = await import('pomljs');
      const text = await poml('<poml><task>Probe</task></poml>');
      const rejected = await poml('<poml><p>Probe</p><unknown /></poml>').then(() => false, () => true);
      process.stdout.write(JSON.stringify([text === '# Task\\n\\nProbe', rejected]));
    `);
    expect(result.status).toBe(0);
    // pdfjs prints optional canvas availability on import, before the probe runs.
    expect(result.stdout.trimEnd().split('\n').at(-1)).toBe('[true,true]');
  });

  it('static POML rejects active or malformed input before rendering', () => {
    const result = probe(`
      import { registerHooks } from 'node:module';
      let attempted = false;
      registerHooks({
        resolve(name, context, next) {
          if (name === 'pomljs') {
            attempted = true;
            throw new Error('Unexpected renderer import');
          }
          return next(name, context);
        },
      });
      const { renderSection } = await import('./scripts/poml-render.mjs');
      const invalid = [
        '<task><include src="missing"/></task>', '<p src="x">a</p>', '<p if="true">a</p>',
        '<role typo="1">a</role>', '<task>x</p>', '<task> </task>', '<p>{{1+1}}</p>',
        '<p>#lbrace;#lbrace;x}}</p>', '<p>&#123;&#123;x</p>', '<list><p>x</p></list>',
        '<p>#hash;lbrace;#hash;lbrace;name#hash;rbrace;#hash;rbrace;</p>',
        '<p>#hash;hash;lbrace;</p>',
        '<!DOCTYPE poml>', '<item>unlisted</item>', '<p>x</p></poml><poml><task>y</task>'
      ];
      let rejected = 0;
      for (const body of invalid) {
        try {
          await renderSection('probe', '<poml>' + body + '</poml>');
        } catch (error) {
          if (error.code === 'INVALID_POML' && error.message.includes('probe')) rejected++;
        }
      }
      process.stdout.write(String(rejected === invalid.length && !attempted));
    `);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('true');
  });

  it.each([
    ['import failure', 'throw new Error("private detail");'],
    ['import diagnostic', 'console.warn("private detail"); export function poml() { process.exitCode = 2; }'],
    ['missing export', 'export default {};'],
  ])('reports renderer %s without blaming a valid section or printing library details', (_, module) => {
    const result = probe(`
      import { registerHooks } from 'node:module';
      const url = 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(module)});
      registerHooks({
        resolve(name, context, next) {
          return name === 'pomljs' ? { url, shortCircuit: true } : next(name, context);
        },
      });
      const { renderSection } = await import('./scripts/poml-render.mjs');
      try {
        await renderSection('valid-section', '<poml><p>sentinel</p></poml>');
      } catch (error) {
        console.log(error.code === 'POML_RENDERER_UNAVAILABLE' &&
          /renderer initialization failed/i.test(error.message) &&
          !/valid-section|sentinel|private detail/.test(error.message));
      }
    `);
    expect(result.status).toBe(0);
    expect(result.stdout.trim() === 'true' && result.stderr === '').toBe(true);
  });

  it('static POML keeps tracing off and reports no source material', ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'poml-test-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const trace = join(dir, 'trace');
    const result = probe(`
      const { renderSection } = await import('./scripts/poml-render.mjs');
      const task = await renderSection('probe', '<poml>\\r\\n<task>sentinel</task>\\r\\n</poml>');
      const list = await renderSection('probe', '<poml><list><item>A</item><item>B</item></list></poml>');
      process.stdout.write(String(task === '# Task\\n\\nsentinel' && list === '- A\\n- B'));
    `, { ...process.env, POML_TRACE: trace });
    expect(result.status).toBe(0);
    expect(existsSync(trace)).toBe(false);
    expect(result.stdout === 'true' && result.stderr === '').toBe(true);
  });

  it('renders all native documents without touching helpers and accepts CRLF sources', async () => {
    const { dir, generate } = await fixture();
    const native = join(dir, 'agents');
    const files = readdirSync(native, { recursive: true, encoding: 'utf8' });
    for (const file of files.filter((path) => path.endsWith('.md'))) rmSync(join(native, file));
    const input = join(dir, 'prompts/runs/shared/trust.poml');
    writeFileSync(input, readFileSync(input, 'utf8').replace(/\r?\n/g, '\r\n'));
    const changed = await generate('write');
    expect(changed.filter((path) => path.startsWith('agents/'))).toHaveLength(13);
    for (const file of files.filter((path) => /\.(md|mjs)$/.test(path))) {
      expect(digest(join(native, file)), file).toBe(digest(join(root, 'agents', file)));
    }
    expect(await generate('check')).toEqual([]);
    expect(await generate('write')).toEqual([]);
  });

  it('checks without writes and refuses to update a subset when another input is bad', async () => {
    const { dir, generate } = await fixture();
    await generate('write');
    expect(existsSync(join(dir, 'src/server/slices/loadouts/byoc-skills.generated.ts'))).toBe(true);
    const path = 'agents/factory-planner/skills/factory-planner/SKILL.md';
    const target = join(dir, path);
    writeFileSync(target, 'changed');
    const before = digest(target);
    expect(await generate('check')).toEqual([path]);
    expect(digest(target)).toBe(before);
    const extra = join(dir, 'agents/factory-merger/skills/factory-merger/obsolete.md');
    writeFileSync(extra, 'obsolete');
    await expect(generate('write')).rejects.toThrow(/Unexpected/);
    rmSync(extra);
    const input = join(dir, 'prompts/runs/shared/trust.poml');
    writeFileSync(input, '<poml><p if="false">oops</p></poml>');
    await expect(generate('write')).rejects.toMatchObject({ code: 'INVALID_POML' });
    expect(digest(target)).toBe(before);
  });

  it('rejects undeclared, missing, case-aliased and linked source trees', async () => {
    const { dir, generate } = await fixture();
    const shared = join(dir, 'prompts/runs/shared');
    const extra = join(shared, 'extra.poml');
    writeFileSync(extra, 'unexpected');
    await expect(generate('check')).rejects.toThrow(/Unexpected/);
    rmSync(extra);
    renameSync(join(shared, 'trust.poml'), join(shared, 'TRUST.poml'));
    await expect(generate('check')).rejects.toThrow(/Unexpected/);
    rmSync(join(shared, 'TRUST.poml'));
    await expect(generate('check')).rejects.toThrow(/Missing/);
    renameSync(shared, join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), shared, 'junction');
    await expect(generate('write')).rejects.toThrow(/link/i);
  });

  it('keeps absolute paths out of missing-input diagnostics', async () => {
    const { dir, generate } = await fixture();
    renameSync(join(dir, 'prompts'), join(dir, 'missing'));
    const message = await generate('check').then(() => '', (error: Error) => error.message);
    expect(message.includes('ENOENT') && message.includes('prompts')).toBe(true);
    expect(message.includes(dir)).toBe(false);
  });

  it.each([
    ['delivery/assignment', '@ops'],
    ['shared/retry', '#amp;commat;ops'],
    ['delivery/github/conflict_checks_failed', '#amp;#64'],
    ['delivery/keep-draft', '#amp;#x40'],
    ['delivery/pr-review', '#lt;!-- marker --#gt;'],
  ] as const)('rejects unsafe GitHub delivery in %s before writing any output', async (id, content) => {
    const { dir, generate } = await fixture();
    writeFileSync(join(dir, `prompts/runs/${id}.poml`), `<poml><p>${content}</p></poml>`);
    await expect(generate('check')).rejects.toThrow(id);
    await expect(generate('write')).rejects.toThrow(id);
    expect(existsSync(join(dir, 'src'))).toBe(false);
  });

  it('allows literal mentions in workspace-only instructions', async () => {
    const { dir, generate } = await fixture();
    writeFileSync(join(dir, 'prompts/runs/delivery/local-paths.poml'), '<poml><p>Run @scope/check.</p></poml>');
    await generate('write');
    expect(await generate('check')).toEqual([]);
  });

  it.each([
    ['shared/retry', 500],
    ['shared/owner', 500],
    ['shared/previous-failure', 500],
    ['delivery/github/conflict_checks_failed', 500],
    ['delivery/local-paths', 2_000],
    ['delivery/native-question', 2_000],
  ] as const)('bounds optional %s at %i rendered characters before writing', async (id, limit) => {
    const { dir, generate } = await fixture();
    const input = join(dir, `prompts/runs/${id}.poml`);
    const catalogue = join(dir, 'src/server/slices/runs/instructions/pass-sections.generated.ts');
    const atLimit = `\u{1F680}${'x'.repeat(limit - 1)}`;
    writeFileSync(input, `<poml><p>${atLimit}</p></poml>`);
    await generate('write');
    const before = digest(catalogue);

    writeFileSync(input, `<poml><p>${atLimit}x</p></poml>`);
    await expect(generate('check')).rejects.toThrow(id);
    await expect(generate('write')).rejects.toThrow(id);
    expect(digest(catalogue)).toBe(before);
  });

  it('reports all conflict handoffs affected by owner retry guidance', async () => {
    const { dir, generate } = await fixture();
    await generate('write');
    const retry = join(dir, 'prompts/runs/shared/retry.poml');
    writeFileSync(retry, '<poml><p>Changed retry policy.</p></poml>');
    const diagnostics: string[] = [];
    await generate('check', (message) => diagnostics.push(message));
    const affected = diagnostics.find((line) => line.includes('shared/retry -> '));
    for (const profile of ['github', 'local', 'runner']) {
      expect(affected?.includes(`${profile}:resolve_conflicts`), profile).toBe(true);
    }
  });

  it('changing shared/verdict affects only the review passes and their package consumers', async () => {
    const { dir, generate } = await fixture();
    const catalogue = 'src/server/slices/runs/instructions/pass-sections.generated.ts';
    const path = join(dir, catalogue);
    const passHashes = async (version: string) => {
      const data: Record<string, Record<string, unknown>> = await import(`${pathToFileURL(path).href}?${version}`);
      const hashes = new Map<string, string>();
      for (const profile of ['github', 'local', 'runner']) {
        for (const [pass, value] of Object.entries(data[`${profile}Sections`]!)) {
          hashes.set(`${profile}:${pass}`, createHash('sha256').update(JSON.stringify(value)).digest('hex'));
        }
      }
      return hashes;
    };
    await generate('write');
    expect(existsSync(path)).toBe(true);
    const previous = await passHashes('before');
    const verdict = join(dir, 'prompts/runs/shared/verdict.poml');
    writeFileSync(verdict, readFileSync(verdict, 'utf8').replace('</p>', ' Probe.</p>'));
    const diagnostics: string[] = [];
    const original = digest(path);
    await generate('check', (message) => diagnostics.push(message));
    expect(digest(path)).toBe(original);
    expect(diagnostics.some((message) => message.includes('Probe.'))).toBe(false);
    expect(diagnostics.includes(`${catalogue}: shared/verdict -> github:review_piece, local:review_piece, runner:review_piece`)).toBe(true);
    const changed = await generate('write');
    expect(changed).toEqual([
      'agents/factory-reviewer/com.github.copilot/agents/reviewer.agent.md',
      'agents/factory-reviewer/skills/factory-reviewer/SKILL.md',
      'src/server/slices/loadouts/byoc-skills.generated.ts',
      catalogue,
    ]);
    const current = await passHashes('after');
    expect([...previous.keys()].filter((key) => previous.get(key) !== current.get(key)).sort())
      .toEqual(['github:review_piece', 'local:review_piece', 'runner:review_piece']);
  });
});
