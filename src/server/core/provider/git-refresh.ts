/** Only the transport's own diagnostic is evidence of a temporary failure, not text from the remote. */
export function transientGitFailure(stderr: string) {
  const reason = /^fatal: unable to access 'https:\/\/github\.com\/[^'\r\n]+': ([^\r\n]+)$/u.exec(stderr.trim())?.[1];
  if (!reason) return;
  if (reason === 'The requested URL returned error: 429') return 'RATE_LIMITED';
  if (/^The requested URL returned error: (?:500|502|503|504)$/u.test(reason)) return 'PROVIDER_UNAVAILABLE';
  if (/^(?:Could not resolve host: github\.com|Failed to connect to github\.com port 443\b.*|(?:Connection|Operation) timed out\b.*|Recv failure: Connection reset by peer)$/iu.test(reason)) {
    return 'NETWORK';
  }
  return undefined;
}
