import DOMPurify from 'dompurify';
import { expect, it, vi } from 'vitest';
import { safeMarkdown, sanitizeHtml, sanitizeSvg, splitMarkdownSegments } from './markdown.js';

it('drops scripts, event handlers and non-https links', () => {
  expect(safeMarkdown('<img src=x onerror=alert(1)>[a](javascript:alert(1)) **b**')).toBe('<p><a>a</a> <strong>b</strong></p>\n');
});

it('keeps provider HTML to the portal allowlist', () => {
  expect(sanitizeHtml(
    '<p title="t" class="c">Provider <a href="https://example.com" onclick="steal()">link</a></p><img alt="decorative"><script>alert(1)</script>',
  )).toBe('<p title="t">Provider <a href="https://example.com" target="_blank" rel="noopener noreferrer" data-external="true">link</a></p>');
});

it('shows nothing when DOMPurify returns null', () => {
  vi.spyOn(DOMPurify, 'sanitize').mockReturnValueOnce(null as never);
  expect(sanitizeHtml('<p>text</p>')).toBe('');
});

it('keeps code inert and adds only trusted callout and checklist chrome after sanitization', () => {
  const code = '</script><img src=x onerror=alert(1)>\nsecond';
  const [block, prose] = splitMarkdownSegments('```html\n' + code +
    '\n```\n\n> [!WARNING]\n> [link](javascript:alert(1)) <script>hidden</script>\n\n- [x] Ready\n- [ ] Next');
  expect(block).toEqual({ kind: 'code', lang: 'html', code, lineCount: 2 });
  expect(prose?.kind).toBe('html');
  const html = prose?.kind === 'html' && prose.html;
  expect(html).toContain('data-callout="warning"');
  expect(html).toContain('1/2 completed');
  expect(html).not.toMatch(/javascript:|<script|<input|onerror/);
});

it('leaves ordinary quotes, lists and internal links intact beside a checklist', () => {
  const [prose, code] = splitMarkdownSegments([
    '> **Important** text', '', '> [!OTHER] Not a callout', '',
    '- **Bold**', '- Normal', '- [x] First', '- [ ] Second', '',
    `[Local](${location.origin}/settings)`, '', '```', 'first', 'second', '```',
  ].join('\n'));
  if (prose?.kind !== 'html') throw new Error('Missing prose');
  expect(prose.html).toContain('1/2 completed');
  expect(prose.html).toContain('[!OTHER] Not a callout');
  expect(prose.html).not.toContain('data-callout');
  expect(prose.html).not.toContain('target="_blank"');
  expect(code).toEqual({ kind: 'code', lang: 'text', code: 'first\nsecond', lineCount: 2 });
});

it('renders only explicitly mapped receipt images through same-origin preview routes', () => {
  const pinned = 'https://github.com/o/r/raw/abc/image.png';
  const proxy = '/api/connections/c/attachments/a/preview';
  const markdown = `![screen](${pinned}) ![foreign](https://example.com/image.png)`;
  expect(splitMarkdownSegments(markdown)[0]).not.toMatchObject({ html: expect.stringContaining('<img') });
  const rendered = splitMarkdownSegments(markdown, new Map([[pinned, proxy]]))[0];
  expect(rendered).toMatchObject({ html: expect.stringContaining(`src="${proxy}"`) });
  expect(rendered).not.toMatchObject({ html: expect.stringContaining('example.com/image.png') });
  expect(splitMarkdownSegments(markdown, new Map([[pinned, '//evil.example/image']]))[0])
    .not.toMatchObject({ html: expect.stringContaining('<img') });
  expect(sanitizeHtml(`<a href="${proxy}">link</a><img src="${pinned}" onerror="alert(1)">`, new Map([[pinned, proxy]])))
    .toBe(`<a>link</a><img src="${proxy}">`);
});

it('preserves headings and splits tagged or untagged Mermaid fences from markdown', () => {
  const md = [
    '## Architecture',
    '',
    'Intro text.',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[Owner] --> B[Factory]',
    '```',
    '',
    '```',
    'sequenceDiagram',
    '  Owner->>Factory: Approve',
    '```',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '    const indented = 2;',
    '',
    '```mermaid',
    '   ',
    '```',
  ].join('\n');
  const segments = splitMarkdownSegments(md);
  expect(segments).toHaveLength(5);
  expect(segments[0]).toEqual({ kind: 'html', html: '<h2>Architecture</h2>\n<p>Intro text.</p>\n' });
  expect(segments[1]).toEqual({ kind: 'mermaid', source: 'flowchart LR\n  A[Owner] --> B[Factory]' });
  expect(segments[2]).toEqual({ kind: 'mermaid', source: 'sequenceDiagram\n  Owner->>Factory: Approve' });
  expect(segments[3]).toEqual({ kind: 'code', lang: 'ts', code: 'const x = 1;', lineCount: 1 });
  expect(segments[4]?.kind === 'html' && segments[4].html).toContain('const indented = 2;');
  expect(splitMarkdownSegments('   ')).toEqual([]);
});

it('strips unsafe scripts and foreignObject from SVG output', () => {
  const clean = sanitizeSvg('<svg><g onclick="evil()"><script>alert(1)</script><foreignObject><div>x</div></foreignObject><rect width="10" height="10"/></g></svg>');
  expect(clean).toContain('<rect');
  expect(clean).not.toContain('script');
  expect(clean).not.toContain('onclick');
  expect(clean).not.toContain('foreignObject');
});
