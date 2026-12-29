import { expect, it } from 'vitest';
import { transientGitFailure } from './git-refresh.js';

it('only recognizes transient GitHub transport failures, never auth failures or arbitrary remote text', () => {
  const prefix = "fatal: unable to access 'https://github.com/example/repository.git/': ";
  expect(transientGitFailure(`${prefix}Could not resolve host: github.com\n`)).toBe('NETWORK');
  expect(transientGitFailure(`${prefix}The requested URL returned error: 503`)).toBe('PROVIDER_UNAVAILABLE');
  expect(transientGitFailure(`${prefix}The requested URL returned error: 429`)).toBe('RATE_LIMITED');
  for (const failure of ['403', '404', '401', 'unknown']) {
    expect(transientGitFailure(`${prefix}The requested URL returned error: ${failure}`)).toBeUndefined();
  }
  expect(transientGitFailure(`remote: ${prefix}Could not resolve host: github.com`)).toBeUndefined();
  expect(transientGitFailure(`${prefix}Could not resolve host: github.com\nfatal: Authentication failed`)).toBeUndefined();
});
