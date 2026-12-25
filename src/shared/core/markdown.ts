import { marked, type Token } from 'marked';

/** Calls `visit` for every token. It can't be async, because Marked wouldn't wait for it and its errors would get lost. */
export function walkTokens(tokens: Token[], visit: (token: Token) => void): void {
  void marked.walkTokens(tokens, visit);
}

/** Finds the tokens inside image descriptions. Marked reads an image in there as one of its own, but readers only see text. */
export function findImageDescriptions(tokens: Token[]): ReadonlySet<Token> {
  const inside = new Set<Token>();
  walkTokens(tokens, (token) => {
    if (token.type === 'image' && !inside.has(token)) walkTokens(token.tokens ?? [], (child) => { inside.add(child); });
  });
  return inside;
}
