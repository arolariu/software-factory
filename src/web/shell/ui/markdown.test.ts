import { expect, it } from 'vitest';
import { safeMarkdown, sanitizeHtml, sanitizeSvg, splitMarkdownSegments } from './markdown.js';

it('drops scripts, event handlers and non-https links', () => {
  expect(safeMarkdown('<img src=x onerror=alert(1)>[a](javascript:alert(1)) **b**')).toBe('<p><a>a</a> <strong>b</strong></p>\n');
});

it('keeps provider HTML to the portal allowlist', () => {
  expect(sanitizeHtml(
    '<p title="t" class="c">Provider <a href="https://example.com" onclick="steal()">link</a></p><img alt="decorative"><script>alert(1)</script>',
  )).toBe('<p title="t">Provider <a href="https://example.com" target="_blank" rel="noopener noreferrer" data-external="true">link</a></p>decorative');
});

it('shows nothing for a frameset', () => {
  expect(sanitizeHtml('<frameset></frameset>')).toBe('');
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
  expect(rendered).not.toMatchObject({ html: expect.stringContaining('src="https:') });
  expect(splitMarkdownSegments(markdown, new Map([[pinned, '//evil.example/image']]))[0])
    .not.toMatchObject({ html: expect.stringContaining('<img') });
  expect(sanitizeHtml(`<a href="${proxy}">link</a><img src="${pinned}" onerror="alert(1)">`, new Map([[pinned, proxy]])))
    .toBe(`<a>link</a><img src="${proxy}">`);
});

it('shows a link or the description where the page may not load an image', () => {
  const linked = (text: string, href = 'https://example.com/a.png') =>
    `<a href="${href}" target="_blank" rel="noopener noreferrer" data-external="true">${text}</a>`;
  expect(safeMarkdown('It looks like ![the crash dialog](https://example.com/a.png)')).toBe(`<p>It looks like ${linked('the crash dialog')}</p>\n`);
  expect(sanitizeHtml('<img src="https://example.com/a.png" onerror="alert(1)">')).toBe(linked('Image'));
  expect(sanitizeHtml('<img src="https://example.com/a.png" alt=" ">')).toBe(linked('Image'));
  expect(sanitizeHtml('<img src="https://example.com/a.png" alt="<b>x</b>">')).toBe(linked('&lt;b&gt;x&lt;/b&gt;'));

  // In a link of its own, such as a badge, the description is enough.
  expect(safeMarkdown('[![Build passes](https://example.com/a.png)](https://example.com/ci)'))
    .toBe(`<p>${linked('Build passes', 'https://example.com/ci')}</p>\n`);
  expect(safeMarkdown('[![Build passes](badge.svg)](https://example.com/ci)')).toContain(linked('Build passes', 'https://example.com/ci'));
  // That link has to work, though. This one is dropped, because it leads nowhere.
  expect(safeMarkdown('[![The parts](https://example.com/a.png)](docs/parts.md)')).toContain(linked('The parts'));

  for (const src of ['javascript:alert(1)', 'data:image/png;base64,AA==', '/api/me', 'x']) {
    expect(sanitizeHtml(`<p>See <img src="${src}" alt="the parts">.</p>`), src).toBe('<p>See the parts.</p>');
    expect(sanitizeHtml(`<p>See <img src="${src}">.</p>`), src).toBe('<p>See .</p>');
  }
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

it('opens the links of a diagram beside the portal, never in its place', () => {
  const root = document.createElement('div');
  root.innerHTML = sanitizeSvg('<svg xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="https://evil.example/" target="_top"><rect width="10" height="10"/></a><a href="https://evil.example/two">Two</a></svg>');
  const links = [...root.querySelectorAll('a')];
  expect(links).toHaveLength(2);
  for (const link of links) expect([link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['_blank', 'noopener noreferrer']);
  expect(links[0]!.getAttribute('xlink:href')).toBe('https://evil.example/');
});

it('strips unsafe scripts and foreignObject from SVG output', () => {
  const clean = sanitizeSvg('<svg><g onclick="evil()"><script>alert(1)</script><foreignObject><div>x</div></foreignObject><rect width="10" height="10"/></g></svg>');
  expect(clean).toContain('<rect');
  expect(clean).not.toContain('script');
  expect(clean).not.toContain('onclick');
  expect(clean).not.toContain('foreignObject');
});
