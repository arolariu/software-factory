import { marked, type Token } from 'marked';

/** Calls `visit` for every token. It can't be async, because Marked wouldn't wait for it and its errors would get lost. */
export function walkTokens(tokens: Token[], visit: (token: Token) => void): void {
  void marked.walkTokens(tokens, visit);
}
