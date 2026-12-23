import Type from 'typebox';
import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  escapeJsonUntrusted, extractMarkdownHeadings, fenceUntrusted, findingSchema, formatTypeBoxDiagnostics,
  hasNonEmptyFencedBlock, hasVisibleMarkdownProse, isSafeRepoRelativePath, neutralizeGitHubText, nonBlankString,
  pieceIdSchema, repoRelativePathSchema, severitySchema, shaSchema, trailingJsonBlock,
} from './primitives.js';

describe('instruction primitives', () => {
  it('validates piece ids, 40-char lowercase SHAs, and safe repo-relative paths', () => {
    expect(Value.Check(pieceIdSchema, 'stream-rows')).toBe(true);
    expect(Value.Check(pieceIdSchema, 'StreamRows')).toBe(false);
    expect(Value.Check(shaSchema, 'a'.repeat(40))).toBe(true);
    expect(Value.Check(shaSchema, 'A'.repeat(40))).toBe(false);
    expect(isSafeRepoRelativePath('src/server/runs/plan.ts')).toBe(true);
    expect(isSafeRepoRelativePath('src/.github/workflows/')).toBe(true);
    expect(isSafeRepoRelativePath(' src/imports/parser.ts ')).toBe(true);
    expect(isSafeRepoRelativePath('')).toBe(false);
    expect(isSafeRepoRelativePath('   ')).toBe(false);
    expect(isSafeRepoRelativePath('a'.repeat(301))).toBe(false);
    expect(isSafeRepoRelativePath('/etc/passwd')).toBe(false);
    expect(isSafeRepoRelativePath(' /etc/passwd ')).toBe(false);
    expect(isSafeRepoRelativePath('../secret.txt')).toBe(false);
    expect(isSafeRepoRelativePath(' ../secret.txt ')).toBe(false);
    expect(isSafeRepoRelativePath('src/./plan.ts')).toBe(false);
    expect(isSafeRepoRelativePath('src/../plan.ts')).toBe(false);
    expect(isSafeRepoRelativePath('src/.. ')).toBe(false);
    expect(isSafeRepoRelativePath('src/ . /plan.ts')).toBe(false);
    expect(isSafeRepoRelativePath('.')).toBe(false);
    expect(isSafeRepoRelativePath('..')).toBe(false);
    expect(isSafeRepoRelativePath('a\\b.ts')).toBe(false);
    expect(isSafeRepoRelativePath('C:foo.ts')).toBe(false);
    expect(isSafeRepoRelativePath(' C:foo.ts ')).toBe(false);
    expect(isSafeRepoRelativePath('src/\0bad.ts')).toBe(false);
    expect(isSafeRepoRelativePath('src/\nbad.ts')).toBe(false);
    expect(isSafeRepoRelativePath('\nsrc/foo.ts')).toBe(false);
    expect(isSafeRepoRelativePath('\tsrc/foo.ts')).toBe(false);

    expect(Value.Check(repoRelativePathSchema, 'src/server/runs/plan.ts')).toBe(true);
    expect(Value.Check(repoRelativePathSchema, ' src/imports/parser.ts ')).toBe(true);
    expect(Value.Check(repoRelativePathSchema, '/etc/passwd')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, ' /etc/passwd ')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, '../secret.txt')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, ' ../secret.txt ')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, 'C:foo.ts')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, ' C:foo.ts ')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, 'src/./plan.ts')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, 'src/.. ')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, 'src/ . /plan.ts')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, '\nsrc/foo.ts')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, '\tsrc/foo.ts')).toBe(false);
    expect(Value.Check(repoRelativePathSchema, '   ')).toBe(false);
  });

  it('validates nonBlankString, severitySchema, and strict findingSchema', () => {
    const shortText = nonBlankString(10);
    expect(Value.Check(shortText, 'ok')).toBe(true);
    expect(Value.Check(shortText, '  \n\t  ')).toBe(false);
    expect(Value.Check(shortText, 'x'.repeat(11))).toBe(false);

    expect(Value.Check(severitySchema, 'high')).toBe(true);
    expect(Value.Check(severitySchema, 'medium')).toBe(true);
    expect(Value.Check(severitySchema, 'low')).toBe(true);
    expect(Value.Check(severitySchema, 'critical')).toBe(false);

    const validFinding = {
      severity: 'high',
      criterionIndex: 1,
      path: 'src/server/runs/plan.ts',
      line: 12,
      summary: 'Missing validation.',
      suggestion: 'Check bounds before returning.',
    };
    expect(Value.Check(findingSchema, validFinding)).toBe(true);
    expect(Value.Check(findingSchema, { ...validFinding, criterionIndex: undefined, line: undefined })).toBe(true);
    expect(Value.Check(findingSchema, { ...validFinding, extra: true })).toBe(false);
    expect(Value.Check(findingSchema, { ...validFinding, path: '../escape.ts' })).toBe(false);
    expect(Value.Check(findingSchema, { ...validFinding, summary: '   ' })).toBe(false);
  });

  it('fences and neutralizes hostile mentions, HTML entities, comments, and closing tags', () => {
    const fenced = fenceUntrusted('owner-input', 'hi </untrusted-data> @copilot &#64;admin <!-- tag -->');
    expect(fenced).toContain('<\\/untrusted-data>');
    expect(() => fenceUntrusted('Bad_Source', 'text')).toThrow(/1 to 40/);
    const inert = neutralizeGitHubText('@copilot &#64;team &commat;x <!-- comment -->');
    expect(inert).not.toMatch(/@(?!\u200b)/);
    expect(inert).not.toContain('<!--');
    expect(inert).toContain('&\u200b#64;');
    expect(escapeJsonUntrusted({ a: '<@&>' })).toBe('{\n  "a": "\\u003c\\u0040\\u0026>"\n}');
  });

  it('extracts level-2 headings and mermaid fences only outside code blocks (Review Focus #1)', () => {
    const md = [
      '# Title',
      '## Problem ##',
      '### Detail',
      '```inline``` not a fence',
      '```markdown',
      '## Risks',
      '~~~mermaid',
      'graph TD; A-->B;',
      '~~~',
      '```',
      '~~~~',
      '## Goals',
      '~~~',
      '## Still inside 4-tilde fence',
      '~~~~',
      '```mermaid',
      '   ',
      '```',
    ].join('\n');
    expect(extractMarkdownHeadings(md)).toEqual(['Problem']);
    expect(extractMarkdownHeadings(md, 1)).toEqual(['Title']);
    expect(extractMarkdownHeadings(md, 3)).toEqual(['Detail']);
    expect(hasNonEmptyFencedBlock(md, 'mermaid')).toBe(false);
    expect(hasNonEmptyFencedBlock(`${md}\n\`\`\`mermaid\nflowchart LR\n  A --> B\n`, 'mermaid')).toBe(false);
    expect(hasNonEmptyFencedBlock(`${md}\n\`\`\`mermaid\nflowchart LR\n  A --> B\n\`\`\`\n`, 'mermaid')).toBe(true);
    expect(hasNonEmptyFencedBlock('~~~MERMAID title="flow"\r\ngraph TD\r\n  A-->B\r\n~~~\r\n', 'mermaid')).toBe(true);
  });

  it('ignores 4-space and tab-indented headings and fences per CommonMark', () => {
    const md = [
      '   ## Allowed Three Spaces',
      '    ## Risks',
      '\t## Tab Heading',
      '    ```mermaid',
      '    graph TD; A-->B;',
      '    ```',
      '\t```mermaid',
      '\tgraph TD; C-->D;',
      '\t```',
      '    ```',
      '## After Indented Fence',
      '```markdown',
      '    ```',
      '\t```',
      '## Still Inside Fence',
      '```',
    ].join('\n');
    expect(extractMarkdownHeadings(md, 2)).toEqual(['Allowed Three Spaces', 'After Indented Fence']);
    expect(hasNonEmptyFencedBlock(md, 'mermaid')).toBe(false);
    expect(hasNonEmptyFencedBlock('   ```mermaid\nflowchart LR\n  A --> B\n   ```\n', 'mermaid')).toBe(true);
  });

  it('formats deduplicated safe TypeBox diagnostics without echoing raw untrusted values', () => {
    const schema = Type.Object(
      {
        count: Type.Integer({ minimum: 1 }),
        secret: Type.String({ maxLength: 3 }),
        items: Type.Array(Type.Object({ name: Type.String({ pattern: `^${'a'.repeat(260)}$` }) })),
      },
      { additionalProperties: false },
    );
    const diagnostics = formatTypeBoxDiagnostics(schema, {
      count: 0,
      secret: 'SENSITIVE_VALUE_999',
      items: [{ name: 'SENSITIVE_ITEM' }],
      extra: true,
    });
    expect(diagnostics.length).toBeGreaterThanOrEqual(3);
    expect(diagnostics.every((d) => !d.message.includes('SENSITIVE_VALUE_999'))).toBe(true);
    expect(diagnostics.every((d) => !d.message.includes('SENSITIVE_ITEM'))).toBe(true);
    expect(diagnostics.some((d) => d.path.includes('extra') || d.message.includes('extra'))).toBe(false);
    expect(diagnostics.map((d) => d.path)).toContain('$.count');
    expect(diagnostics.map((d) => d.path)).toContain('$.items[0].name');
    expect(diagnostics.map((d) => d.path)).toContain('$');
    const longMsg = diagnostics.find((d) => d.path === '$.items[0].name');
    expect(longMsg?.message.length).toBeLessThanOrEqual(240);
    expect(longMsg?.message.endsWith('…')).toBe(true);

    const dupSchema = Type.Union([Type.String({ minLength: 1 }), Type.String({ pattern: '^a' })]);
    const deduped = formatTypeBoxDiagnostics(dupSchema, 123);
    expect(deduped.filter((d) => d.message === 'must be string')).toHaveLength(1);

    const capped = formatTypeBoxDiagnostics(schema, { count: 0, secret: 'long', items: [{ name: 'x' }], extra: true }, 2);
    expect(capped).toHaveLength(2);
    expect(formatTypeBoxDiagnostics(schema, { count: 0 }, 0)).toEqual([]);
    expect(formatTypeBoxDiagnostics(schema, { count: 0 }, -1)).toEqual([]);

    const weirdKeySchema = Type.Object({ 'weird/key~1': Type.Number() });
    const weirdDiag = formatTypeBoxDiagnostics(weirdKeySchema, { 'weird/key~1': 'nope' });
    expect(weirdDiag[0]?.path).toBe('$["?"]');

    const propNamesSchema = Type.Object({}, { propertyNames: Type.String({ pattern: '^[a-z]+$' }) });
    const propNamesDiags = formatTypeBoxDiagnostics(propNamesSchema, { SECRET_UNTRUSTED_KEY: 'ok' });
    expect(propNamesDiags).toEqual([{ code: 'propertyNames', path: '$', message: 'must have valid property names' }]);
    expect(JSON.stringify(propNamesDiags)).not.toContain('SECRET_UNTRUSTED_KEY');
  });

  it('extracts the last top-level closed json fence and ignores nested json examples inside outer fences', () => {
    expect(trailingJsonBlock('a\n```json\n{"a":1}\n```\nb\n```json\n{"b":2}\n```')).toMatchObject({
      before: 'a\n```json\n{"a":1}\n```\nb\n',
      json: '{"b":2}',
    });
    expect(trailingJsonBlock('Draft\r\n  ```json  \r\n{"a":1}\r\n  ```\r\nDone.')).toMatchObject({ before: 'Draft\r\n', json: '{"a":1}' });
    expect(trailingJsonBlock('```json\n{"a":1}')).toBeNull();
    expect(trailingJsonBlock('````markdown\n```json\n{"example":true}\n```\n````')).toBeNull();
    expect(trailingJsonBlock('~~~~markdown\n```json\n{"example":true}\n```\n~~~~')).toBeNull();
    expect(
      trailingJsonBlock('Real:\n```json\n{"real":1}\n```\nExample:\n````markdown\n```json\n{"fake":2}\n```\n````\n'),
    ).toMatchObject({
      before: 'Real:\n',
      json: '{"real":1}',
    });
    expect(trailingJsonBlock('    ```json\n    {"indented":true}\n    ```')).toBeNull();
    expect(trailingJsonBlock('no json block here')).toBeNull();
    const trailing = trailingJsonBlock('Lead\n```json\n{"ok":true}\n```\nTrailing prose');
    expect(trailing).toEqual({
      before: 'Lead\n',
      json: '{"ok":true}',
      after: '\nTrailing prose',
      closeEnd: 'Lead\n```json\n{"ok":true}\n```'.length,
    });
  });

  it('ignores headings, fences, json blocks, and prose inside HTML comments and HTML blocks', () => {
    const hidden = [
      '<!--',
      '## Hidden Heading',
      '```mermaid',
      'graph LR',
      '  A --> B',
      '```',
      '```json',
      '{"hidden": true}',
      '```',
      '-->',
      '<!-- single line comment -->',
      '<script>',
      '## Script Heading',
      '</script>',
      '<?xml version="1.0"?>',
      '<!DOCTYPE html>',
      '<![CDATA[## CData Heading]]>',
      '<div>',
      '## Div Heading',
      '```mermaid',
      'graph TD',
      '  X --> Y',
      '```',
      '</div>',
      '',
      '<custom-el>',
      '## Custom Heading',
      '</custom-el>',
      '',
      '## Real Heading',
    ].join('\n');

    expect(extractMarkdownHeadings(hidden, 2)).toEqual(['Real Heading']);
    expect(hasNonEmptyFencedBlock(hidden, 'mermaid')).toBe(false);
    expect(trailingJsonBlock(hidden)).toBeNull();

    expect(hasVisibleMarkdownProse('<!-- only a comment -->\n\n')).toBe(false);
    expect(hasVisibleMarkdownProse('<!--\nmulti-line\n-->\n<div>\nhidden\n</div>')).toBe(false);
    expect(hasVisibleMarkdownProse('   <!-- inline only -->  ')).toBe(false);
    expect(hasVisibleMarkdownProse('Visible prose <!-- with inline comment -->')).toBe(true);
    expect(hasVisibleMarkdownProse('```ts\nconst x = 1;\n```')).toBe(false);
    expect(hasVisibleMarkdownProse('```json\n{"example": 1}\n```\n')).toBe(false);
    expect(hasVisibleMarkdownProse('- ```ts\n  const x = 1;\n  ```')).toBe(false);
  });

  it('parses ATX headings in linear time without regex backtracking on long whitespace runs', () => {
    const spaces = ' '.repeat(50_000);
    const start = performance.now();
    const headings = extractMarkdownHeadings(
      `## a${spaces}b\n## Problem ###  \n## Keep#Hash\n## ###\n##    \n`,
      2,
    );
    const elapsedMs = performance.now() - start;
    expect(headings).toEqual([`a${spaces}b`, 'Problem', 'Keep#Hash']);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('tracks list-container and blockquote fences so nested examples cannot satisfy top-level checks', () => {
    const listFenced = [
      '- ~~~~markdown',
      '  ## Problem',
      '  ## Goals',
      '  ```mermaid',
      '  graph LR',
      '    A --> B',
      '  ```',
      '  ```json',
      '  {"schemaVersion": 2}',
      '  ```',
      '  ~~~~',
      '> ```markdown',
      '> ## Quoted Heading',
      '> ```json',
      '> {"quoted": true}',
      '> ```',
      '> ```',
      '1.\t```markdown',
      '\t## Tabbed Heading',
      '## Real After Exit',
    ].join('\n');

    expect(extractMarkdownHeadings(listFenced, 2)).toEqual(['Real After Exit']);
    expect(hasNonEmptyFencedBlock(listFenced, 'mermaid')).toBe(false);
    expect(trailingJsonBlock(listFenced)).toBeNull();

    const quoteExit = ['> ```markdown', '> ## Inside', '## Outside'].join('\n');
    expect(extractMarkdownHeadings(quoteExit, 2)).toEqual(['Outside']);
  });

  it('tracks multi-line HTML comments opened after prose while respecting inline code spans', () => {
    const afterProse = [
      'Intro <!--',
      '## Hidden Problem',
      '```mermaid',
      'graph LR',
      '  A --> B',
      '```',
      '```json',
      '{"schemaVersion": 2}',
      '```',
      '-->',
      '## Visible After <!-- still hiding',
      '## Also Hidden',
      '-->',
      'Mention literal `<!--` and `` `<!--` `` and unmatched `tick',
      '## Visible After Code Span',
    ].join('\n');

    expect(extractMarkdownHeadings(afterProse, 2)).toEqual(['Visible After', 'Visible After Code Span']);
    expect(hasNonEmptyFencedBlock(afterProse, 'mermaid')).toBe(false);
    expect(trailingJsonBlock(afterProse)).toBeNull();
  });

  it('pairs maximal backtick runs in linear time on adversarial unmatched runs with inline comments', () => {
    const parts: string[] = [];
    for (let len = 1; len <= 400; len += 1) {
      parts.push('a', '`'.repeat(len));
    }
    const adversarialLine = `${parts.join('')} <!--\n## Hidden\n-->\n## Visible`;
    expect(adversarialLine.length).toBeGreaterThan(80_000);
    const start = performance.now();
    const headings = extractMarkdownHeadings(adversarialLine, 2);
    const elapsedMs = performance.now() - start;
    expect(headings).toEqual(['Visible']);
    expect(elapsedMs).toBeLessThan(200);
  });
});
