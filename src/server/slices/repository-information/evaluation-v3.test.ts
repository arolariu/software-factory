import { expect, it } from 'vitest';
import { extractDeclarations } from './declarations.js';
import { extractDocument } from './documents.js';
import legacy from './evaluation.test-data/v3.test.json' with { type: 'json' };

// The factory cases from a28a7d436 are regressions, not independent scores or support policy.
it('locates a unique extracted section or declaration for each original v3 answer anchor', async () => {
  const spans = [];
  for (const [path, source] of Object.entries(legacy.files)) {
    const bytes = Buffer.from(source);
    const file = { path, size: bytes.length, blob: 'a'.repeat(40) };
    const { records } = path.endsWith('.md') ? extractDocument(file, source) : await extractDeclarations(file, source);
    for (const record of records) {
      const text = record.kind === 'section' ? bytes.toString('utf8', record.start, record.end) : record.signature;
      spans.push({ path, text });
    }
  }
  const { development, prose, code } = legacy.answers;
  expect([development.length, prose.length, code.length]).toEqual([5, 6, 6]);
  for (const { path, answer } of [...development, ...prose, ...code]) {
    expect(spans.filter(span => span.path === path && span.text.includes(answer)).length).toBe(1);
  }
});

it('extracts both v3 overload targets as separately addressable declarations', async () => {
  const { path, source, signatures } = legacy.controls.overloads;
  const { records } = await extractDeclarations({ path, size: Buffer.byteLength(source), blob: 'b'.repeat(40) }, source);
  const ids = new Set<string>();
  for (const signature of signatures) {
    const matches = records.filter(record => record.kind === 'declaration' && record.signature === signature);
    expect(matches.length).toBe(1);
    ids.add(matches[0]!.id);
  }
  expect(ids.size).toBe(2);
});
