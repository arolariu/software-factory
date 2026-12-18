import DOMPurify from 'dompurify';
import { marked, type Token } from 'marked';
import { LOCAL_IMAGE_URL_PATTERN } from '../../../shared/core/constants.js';

/** Sanitized HTML chunk or extracted Mermaid diagram source emitted by {@link splitMarkdownSegments}. */
export type MarkdownSegment =
  | { kind: 'html'; html: string }
  | { kind: 'mermaid'; source: string };

const mermaidHeader = /^\s*(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|gitGraph|mindmap|timeline|journey|quadrantChart|requirementDiagram|C4Context|C4Container|C4Component|C4Deployment|block-beta|architecture-beta|xychart-beta)\b/;
const localImagePattern = new RegExp(LOCAL_IMAGE_URL_PATTERN);
const previewPath = /^\/api\/connections\/[^/\\?#]+\/attachments\/[^/\\?#]+\/preview$/;
const permittedPreviewUri = new RegExp(`^https?://|${previewPath.source}|${LOCAL_IMAGE_URL_PATTERN}`, 'i');

function isMermaidFence(token: Token): token is Token & { type: 'code'; text: string; lang?: string } {
  if (token.type !== 'code' || typeof token.text !== 'string') return false;
  const lang = typeof token.lang === 'string' ? token.lang.trim().toLowerCase() : '';
  return lang === 'mermaid' || (lang === '' && mermaidHeader.test(token.text));
}

/**
 * Sanitizes untrusted HTML to structural prose tags, `http(s)` links, and explicitly mapped same-origin preview images.
 */
export function sanitizeHtml(html: string, images?: ReadonlyMap<string, string>): string {
  const allowed = new Map([...images ?? []].filter(([, url]) => previewPath.test(url) || localImagePattern.test(url)));
  if (allowed.size) DOMPurify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName !== 'img' || !(node instanceof Element)) return;
    const url = allowed.get(node.getAttribute('src') ?? '');
    if (!url) node.parentNode?.removeChild(node);
    else node.setAttribute('src', url);
  });
  if (allowed.size) DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (data.attrName === 'href' && !/^https?:\/\//i.test(data.attrValue)) data.keepAttr = false;
  });
  try {
    return DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'del', 'sup', 'sub',
        'p', 'br', 'strong', 'em', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a',
        'table', 'thead', 'tbody', 'tr', 'th', 'td', ...(allowed.size ? ['img'] : []),
      ],
      ALLOWED_ATTR: ['href', 'title', ...(allowed.size ? ['src', 'alt'] : [])],
      ALLOWED_URI_REGEXP: allowed.size ? permittedPreviewUri : /^https?:\/\//i,
      ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    });
  } finally {
    if (allowed.size) DOMPurify.removeHook('uponSanitizeElement');
    if (allowed.size) DOMPurify.removeHook('uponSanitizeAttribute');
  }
}

/** Sanitizes rendered SVG markup, stripping scripts, embedded objects, `foreignObject`, and inline event handlers. */
export function sanitizeSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'foreignObject'],
    FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus'],
  });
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
    marked.walkTokens(tokens, (token) => {
      if (token.type === 'image' && localImagePattern.test(token.href) &&
        token.href.startsWith(`/api/connectors/local/attachments/${localRepositoryId}/`)) {
        local.set(token.href, token.href);
      }
    });
    images = local;
  }
  const segments: MarkdownSegment[] = [];
  let buffer: Token[] = [];
  const flush = () => {
    if (buffer.length === 0) return;
    const list = Object.assign([...buffer], { links: tokens.links });
    const html = sanitizeHtml(marked.parser(list), images);
    if (html.trim()) segments.push({ kind: 'html', html });
    buffer = [];
  };
  for (const token of tokens) {
    if (isMermaidFence(token)) {
      flush();
      const source = token.text.trim();
      if (source) segments.push({ kind: 'mermaid', source });
    } else {
      buffer.push(token);
    }
  }
  flush();
  return segments;
}
