import { expect, it } from 'vitest';
import { safeMarkdown, sanitizeHtml } from './markdown.js';

it('drops scripts, event handlers and non-https links', () => {
  expect(safeMarkdown('<img src=x onerror=alert(1)>[a](javascript:alert(1)) **b**')).toBe('<p><a>a</a> <strong>b</strong></p>\n');
});

it('keeps provider HTML to the portal allowlist', () => {
  expect(sanitizeHtml(
    '<p title="t" class="c">Provider <a href="https://example.com" onclick="steal()">link</a></p><img alt="decorative"><script>alert(1)</script>',
  )).toBe('<p title="t">Provider <a href="https://example.com">link</a></p>');
});
