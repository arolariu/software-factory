import DOMPurify from 'dompurify';
import { marked, type Token } from 'marked';
import { LOCAL_IMAGE_URL_PATTERN } from '../../../shared/core/constants.js';
import { walkTokens } from '../../../shared/core/markdown.js';

/** Sanitized HTML chunk or extracted Mermaid diagram source emitted by {@link splitMarkdownSegments}. */
type MarkdownSegment =
  | { kind: 'html'; html: string }
  | { kind: 'code'; lang: string; code: string; lineCount: number }
  | { kind: 'mermaid'; source: string };

const mermaidHeader = /^\s*(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|gitGraph|mindmap|timeline|journey|quadrantChart|requirementDiagram|C4Context|C4Container|C4Component|C4Deployment|block-beta|architecture-beta|xychart-beta)\b/;
const localImagePattern = new RegExp(LOCAL_IMAGE_URL_PATTERN);
const previewPath = /^\/api\/connections\/[^/\\?#]+\/attachments\/[^/\\?#]+\/preview$/;
const permittedPreviewUri = new RegExp(`^https?://|${previewPath.source}|${LOCAL_IMAGE_URL_PATTERN}`, 'i');

function isMermaidFence(token: Token): boolean {
  if (token.type !== 'code' || typeof token.text !== 'string') return false;
  const lang = typeof token.lang === 'string' ? token.lang.trim().toLowerCase() : '';
  return lang === 'mermaid' || (lang === '' && mermaidHeader.test(token.text));
}

/** Only factory attachment preview endpoints may supply screenshot bytes. */
export function isPreviewImage(url: string) {
  return /^\/api\/connections\/[^/\\?#]+\/attachments\/[^/\\?#]+\/preview$/.test(url)
    && new URL(url, location.origin).pathname === url;
}

/** What to show for an image that the page may not load: a link to it, or its description if it can't be linked or already is. */
function insteadOfImage(image: Element): (Node | string)[] {
  const description = image.getAttribute('alt')?.trim();
  if (image.closest('a[href]')) return [description || 'Image'];
  const src = image.getAttribute('src') ?? '';
  if (!/^https?:\/\//i.test(src)) return description ? [description] : [];
  const link = image.ownerDocument.createElement('a');
  link.href = src;
  link.textContent = description || 'Image';
  return [link];
}

/** Sanitize provider content, permitting only explicitly mapped same-origin preview images. */
export function sanitizeHtml(html: string, images?: ReadonlyMap<string, string>): string {
  const allowed = new Map([...images ?? []].filter(([, url]) => isPreviewImage(url) || localImagePattern.test(url)));
  DOMPurify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName !== 'img' || !(node instanceof Element)) return;
    const url = allowed.get(node.getAttribute('src') ?? '');
    if (url) node.setAttribute('src', url);
    else node.replaceWith(...insteadOfImage(node));
  });
  if (allowed.size) DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (data.attrName === 'href' && !/^https?:\/\//i.test(data.attrValue)) data.keepAttr = false;
  });
  try {
    const clean = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: [
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'del', 'sup', 'sub',
        'p', 'br', 'strong', 'em', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a',
        'table', 'thead', 'tbody', 'tr', 'th', 'td', ...(allowed.size ? ['img'] : []),
      ],
      ALLOWED_ATTR: ['href', 'title', ...(allowed.size ? ['src', 'alt'] : [])],
      ALLOWED_URI_REGEXP: allowed.size ? permittedPreviewUri : /^https?:\/\//i,
      ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    });
    const container = document.createElement('div');
    // A frameset has no body, so DOMPurify returns null, which append() would show as a word.
    if (clean) container.append(clean);
    for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      if (!URL.canParse(link.href) || link.origin === location.origin) continue;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.dataset['external'] = 'true';
    }
    return container.innerHTML;
  } finally {
    DOMPurify.removeHook('uponSanitizeElement');
    if (allowed.size) DOMPurify.removeHook('uponSanitizeAttribute');
  }
}

/** Extract only rendered headings, never Markdown-looking lines inside fences. */
export function extractMarkdownHeadings(markdown: string) {
  const container = document.createElement('template');
  container.innerHTML = safeMarkdown(markdown);
  return [...container.content.querySelectorAll('h1,h2,h3')].map((heading, index) => ({
    id: `md-h-${index}`, level: Number(heading.tagName.slice(1)), text: heading.textContent ?? '',
  }));
}

// Add only application-owned attributes after sanitization. The provider never supplies controls.
function decorate(html: string) {
  const root = document.createElement('template');
  root.innerHTML = html;
  for (const quote of root.content.querySelectorAll('blockquote')) {
    const first = quote.querySelector(':scope > p')?.firstChild;
    if (!(first instanceof Text)) continue;
    const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+|$)/.exec(first.data);
    if (!match) continue;
    const aside = document.createElement('aside');
    const label = document.createElement('strong');
    const kind = match[1]!.toLowerCase();
    label.textContent = kind[0]!.toUpperCase() + kind.slice(1);
    aside.className = 'md-callout';
    aside.dataset['callout'] = kind;
    first.deleteData(0, match[0].length);
    aside.append(label, ...quote.childNodes);
    quote.replaceWith(aside);
  }
  for (const list of root.content.querySelectorAll('ul,ol')) {
    let total = 0, done = 0;
    for (const item of list.children) {
      const first = item.querySelector(':scope > p')?.firstChild ?? item.firstChild;
      if (!(first instanceof Text)) continue;
      const match = /^\s*\[([ xX])\]\s*/.exec(first.data);
      if (!match) continue;
      const checked = match[1] !== ' ';
      total++;
      if (checked) done++;
      first.deleteData(0, match[0].length);
      const mark = document.createElement('span');
      mark.setAttribute('role', 'checkbox');
      mark.setAttribute('aria-checked', String(checked));
      mark.setAttribute('aria-readonly', 'true');
      mark.setAttribute('aria-label', item.textContent?.trim() ?? '');
      mark.textContent = checked ? '✓' : '';
      item.className = 'task';
      first.before(mark);
    }
    if (total > 1) {
      const summary = document.createElement('span');
      summary.className = 'chip';
      summary.textContent = `${done}/${total} completed`;
      list.before(summary);
    }
  }
  for (const table of root.content.querySelectorAll('table')) {
    const wrap = document.createElement('div');
    wrap.className = 'md-table-wrap';
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', 'Scrollable table');
    wrap.tabIndex = 0;
    table.replaceWith(wrap);
    wrap.append(table);
  }
  return root.innerHTML;
}

/** Sanitizes rendered SVG markup, stripping scripts, embedded objects, `foreignObject`, and inline event handlers. */
export function sanitizeSvg(svg: string): string {
  const clean = DOMPurify.sanitize(svg, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'foreignObject'],
    FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus'],
  });
  const container = document.createElement('div');
  if (clean) container.append(clean);
  // Strangers draw diagrams too. Without a target, their link would open in place of the portal.
  for (const link of container.querySelectorAll('a')) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
  return container.innerHTML;
}

/** Parses untrusted Markdown into sanitized HTML via {@link sanitizeHtml}. */
export function safeMarkdown(markdown: string): string {
  return sanitizeHtml(marked.parse(markdown, { async: false }));
}

/**
 * Splits Markdown into sanitized HTML segments and raw Mermaid diagram blocks for isolated client rendering.
 */
export function splitMarkdownSegments(markdown: string, images?: ReadonlyMap<string, string>, localRepositoryId?: string): MarkdownSegment[] {
  const tokens = marked.lexer(markdown);
  if (localRepositoryId) {
    const local = new Map<string, string>();
    walkTokens(tokens, (token) => {
      if (token.type === 'image' && localImagePattern.test(token.href) &&
        token.href.startsWith(`/api/connectors/local/attachments/${localRepositoryId}/`)) {
        local.set(token.href, token.href);
      }
    });
    images = local;
  }
  const renderer = new marked.Renderer();
  renderer.checkbox = ({ checked }) => checked ? '[x] ' : '[ ] ';
  const segments: MarkdownSegment[] = [];
  let buffer: Token[] = [];
  const flush = () => {
    if (buffer.length === 0) return;
    const list = Object.assign([...buffer], { links: tokens.links });
    const html = decorate(sanitizeHtml(marked.parser(list, { renderer }), images));
    if (html.trim()) segments.push({ kind: 'html', html });
    buffer = [];
  };
  for (const token of tokens) {
    if (token.type === 'code' && isMermaidFence(token)) {
      flush();
      const source = token.text.trim();
      if (source) segments.push({ kind: 'mermaid', source });
    } else if (token.type === 'code' && token.codeBlockStyle !== 'indented') {
      flush();
      const code: string = token.text;
      segments.push({ kind: 'code', lang: token.lang?.split(/\s+/)[0] || 'text', code, lineCount: code.split('\n').length });
    } else {
      buffer.push(token);
    }
  }
  flush();
  return segments;
}
