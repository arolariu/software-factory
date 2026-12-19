const elements = new Set(['role', 'task', 'output-format', 'p', 'list']);
// pomljs decodes #hash; before its brace escapes, so a second escape must not follow it.
const forbiddenText = /[{}&\u0000-\u0008\u000b\u000c\u000e-\u001f]|#hash;[\w-]+;|#(?!(?:quot|apos|amp|lt|gt|hash);)[\w-]+;/u;

function invalid(id, line) {
  return Object.assign(new Error(`Invalid POML: ${id}:${line}`), { code: 'INVALID_POML' });
}

function failInitialization() {
  throw Object.assign(new Error('POML renderer initialization failed. Check the pinned pomljs installation.'), {
    code: 'POML_RENDERER_UNAVAILABLE',
  });
}

// Validate the complete static grammar before pomljs can process expressions or read files.
function preflight(id, source) {
  const stack = [];
  let closed = false;
  for (const { 0: token, index } of source.matchAll(/<[^<>]*>|[^<]+|</gu)) {
    const reject = () => { throw invalid(id, source.slice(0, index).split('\n').length); };
    const parent = stack.at(-1);
    if (token.startsWith('</')) {
      if (!parent?.content || token !== `</${parent.name}>`) reject();
      stack.pop();
      if (!stack.length) closed = true;
    } else if (token.startsWith('<')) {
      const name = token.slice(1, -1);
      if (!parent) {
        if (closed || name !== 'poml') reject();
      } else {
        if (parent.name === 'poml' ? !elements.has(name) : parent.name !== 'list' || name !== 'item') reject();
        parent.content = true;
      }
      stack.push({ name, content: false });
    } else if (token.trim()) {
      if (!parent || parent.name === 'poml' || parent.name === 'list' || forbiddenText.test(token)) reject();
      parent.content = true;
    }
  }
  if (!closed || stack.length) throw invalid(id, source.split('\n').length);
}

export async function renderSection(id, source) {
  const markup = source.replace(/\r\n?/g, '\n').trim();
  preflight(id, markup);
  delete process.env.POML_TRACE;

  // This build-only process renders serially. Library diagnostics may contain the entire input.
  const { log, warn, error } = console;
  let diagnostic = false;
  let loading = true;
  const capture = (message) => {
    // pdfjs probes optional native canvas at import, even for text-only documents.
    if (loading && /^Warning: Cannot polyfill `(DOMMatrix|Path2D)`,/.test(message)) return;
    diagnostic = true;
  };
  console.log = console.warn = console.error = capture;
  try {
    const { poml } = await import('pomljs').catch(failInitialization);
    if (diagnostic || typeof poml !== 'function') failInitialization();
    loading = false;
    let text;
    try {
      text = await poml(markup);
    } catch {
      throw invalid(id, 1);
    }
    if (diagnostic || typeof text !== 'string' || !text.trim() || text.includes('{{')) throw invalid(id, 1);
    return text.replace(/\r\n?/g, '\n').trim();
  } finally {
    Object.assign(console, { log, warn, error });
  }
}
