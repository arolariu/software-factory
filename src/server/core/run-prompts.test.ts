import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../..');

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
      const { renderSection } = await import('./scripts/poml-render.mjs');
      const invalid = [
        '<task><include src="missing"/></task>', '<p src="x">a</p>', '<p if="true">a</p>',
        '<role typo="1">a</role>', '<task>x</p>', '<task> </task>', '<p>{{1+1}}</p>',
        '<p>#lbrace;#lbrace;x}}</p>', '<p>&#123;&#123;x</p>', '<list><p>x</p></list>',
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
      process.stdout.write(String(rejected === invalid.length));
    `);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('true');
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
});
