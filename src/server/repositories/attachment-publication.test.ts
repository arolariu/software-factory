import { describe, expect, it } from 'vitest';
import { neutralizeGitHubText } from '../runs/instructions.js';
import type { ArtifactEffect, ArtifactEffectStore } from './artifact-effects.js';
import { validateIssueAttachments } from './attachment-publication.js';

const sha = 'a'.repeat(40);
const artifactUuid = '11111111-1111-4111-8111-111111111111';
const target = { host: 'github.com', scope: 'octo', name: 'repo' };
const path = `attachments/${artifactUuid}.png`;
const url = `https://${target.host}/${target.scope}/${target.name}/raw/${sha}/${path}`;
const effect = {
  id: artifactUuid,
  userId: 'owner-id',
  connectionId: 'connection',
  scopeId: 'batch',
  namespace: 'attachments',
  operation: 'put_artifact',
  state: 'confirmed',
  host: target.host,
  commitSha: sha,
  repositoryPath: path,
} as ArtifactEffect;
const store: Pick<ArtifactEffectStore, 'get' | 'isAttachmentBatchPublishable'> = {
  get: (id) => id === effect.id ? effect : undefined,
  isAttachmentBatchPublishable: (userId, connectionId, batchId) =>
    userId === 'owner-id' && connectionId === 'connection' && batchId === 'batch',
};
const input = {
  store,
  requester: { id: 'owner-id' },
  connectionId: 'connection',
  target,
  batchId: 'batch',
  receiptIds: [artifactUuid],
  body: `![screenshot](${url})`,
};

describe('publication attachment binding', () => {
  it('accepts canonical Markdown URLs under attachments/ and leaves unrelated links and prose alone', () => {
    expect(() => validateIssueAttachments({
      ...input,
      body: neutralizeGitHubText(`Hello @owner\n\n![screenshot](${url})`),
    })).not.toThrow();
    expect(() => validateIssueAttachments({ ...input, body: `![screen \\[1\\]](${url})` })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: `[![screenshot](${url})](https://example.com/details)`,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: `![outer ![description](https://example.com/inner.png)](${url})`,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: 'No attachment',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: '![other](https://example.com/image.png) and ![unrelated](https://example.com/my-attachments/pic.png)',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: 'See [index](https://github.com/octo/repo/blob/main/src/attachments/index.ts), [plain](https://github.com/octo/repo/blob/main/src/attachments/index.ts?plain=1), [non-attachment](https://github.com/octo/repo/blob/main/src/index.ts?raw=true), and https://github.com/octo/repo/tree/main/src/attachments/',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: 'See [guide](https://example.com/raw/releases/attachments/guide.pdf), [spec](https://docs.example.org/blob/v1/attachments/spec.md?raw=true), [gh-docs](https://github.com/acme/docs/raw/main/docs/attachments/guide.pdf), and [repo-docs](https://github.com/octo/repo/raw/main/docs/attachments/guide.pdf).',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: '<a href="https://example.com" title="attachments/example.png">Docs</a> and <img alt="attachments/example.png" src="https://example.com/ok.png">',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: 'Use attachments/example.png or `./attachments/` in prose.',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: '<div><a href="https://example.com">Docs</a><p>attachments/example.png</p></div>',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: '<div><a title="> quoted" href="https://example.com">Docs</a></div>',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: '<a href=https://github.com/octo/repo/blob/main/docs/attachments/guide.md>Guide</a>',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input,
      body: '<a href="https://example.com/docs?copy=&copy;&bad=&#99999999;">Docs</a>',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
  });

  it('preserves literal code examples without counting them as images', () => {
    const examples = [
      `\`![screenshot](${url})\``,
      `Before \`${url}\` after`,
      `- Before \`${url}\` after`,
      `\`\`\`markdown\n![screenshot](${url})\n<img src="${url}">\n\`\`\``,
      `    ![screenshot](${url})`,
    ];
    for (const example of examples) {
      expect(() => validateIssueAttachments({
        ...input, body: example, batchId: undefined, receiptIds: undefined,
      })).not.toThrow();
      expect(() => validateIssueAttachments({
        ...input, body: `${input.body}\n\n${example}`,
      })).not.toThrow();
      expect(() => validateIssueAttachments({ ...input, body: example }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    }
  });

  it.each([
    ['missing receipt', { receiptIds: ['missing'] }],
    ['wrong owner', { requester: { id: 'someone-else' } }],
    ['wrong connection', { connectionId: 'other' }],
    ['wrong batch', { batchId: 'other' }],
    ['jobs namespace receipt', {
      store: { ...store, get: () => ({ ...effect, namespace: 'jobs' as const, repositoryPath: 'jobs/run-1/plan.json' }) },
      body: `![screenshot](https://github.com/octo/repo/raw/${sha}/jobs/run-1/plan.json)`,
    }],
    ['workers namespace receipt', {
      store: { ...store, get: () => ({ ...effect, namespace: 'workers' as const, repositoryPath: 'workers/w1.json' }) },
      body: `![screenshot](https://github.com/octo/repo/raw/${sha}/workers/w1.json)`,
    }],
    ['manifest namespace receipt', {
      store: { ...store, get: () => ({ ...effect, namespace: 'manifest' as const, operation: 'init_branch' as const, repositoryPath: 'manifest.json' }) },
      body: `![screenshot](https://github.com/octo/repo/raw/${sha}/manifest.json)`,
    }],
    ['non-put_artifact operation', {
      store: { ...store, get: () => ({ ...effect, operation: 'init_branch' as const }) },
    }],
    ['unconfirmed receipt', {
      store: { ...store, get: () => ({ ...effect, state: 'uncertain' as const }) },
    }],
    ['ended/published/abandoned batch', {
      store: { ...store, isAttachmentBatchPublishable: () => false },
    }],
    ['legacy path in artifact receipt', {
      store: { ...store, get: () => ({ ...effect, repositoryPath: `.software-factory/attachments/${artifactUuid}.png` }) },
    }],
    ['traversal path in artifact receipt', {
      store: { ...store, get: () => ({ ...effect, repositoryPath: 'attachments/../jobs/secret.json' }) },
    }],
    ['wrong host', { target: { ...target, host: 'other.example.com' } }],
    ['duplicate receipt IDs', { receiptIds: [artifactUuid, artifactUuid] }],
    ['duplicate URLs', { body: `![one](${url}) ![two](${url})` }],
    ['unreferenced id', { body: 'removed' }],
    ['missing batchId with receiptIds', { batchId: undefined }],
    ['missing receiptIds with batchId', { receiptIds: undefined }],
    ['too many receipt IDs', { receiptIds: Array.from({ length: 11 }, (_, i) => String(i)) }],
    ['altered commit SHA', { body: input.body.replace(sha, 'b'.repeat(40)) }],
    ['altered filename', { body: input.body.replace(`${artifactUuid}.png`, '22222222-2222-4222-8222-222222222222.png') }],
    ['raw link instead of image', { body: `[screenshot](${url})` }],
    ['escaped image', { body: `\\![screenshot](${url})` }],
    ['reference image instead of canonical inline', { body: `![screenshot][ref]\n\n[ref]: ${url}` }],
    ['angle destination', { body: `![screenshot](<${url}>)` }],
    ['image title', { body: `![screenshot](${url} "title")` }],
    ['image only inside another image description', { body: `![outer ![inner](${url})](https://example.com/outer.png)` }],
    ['unbound image inside another image description', {
      body: `![outer ![inner](${url})](https://example.com/outer.png)`, batchId: undefined, receiptIds: undefined,
    }],
    ['duplicate rendered image inside link', { body: `${input.body} [![again](${url})](https://example.com/)` }],
    ['reserved link around rendered image', { body: `[${input.body}](${url})` }],
    ['literal code plus unbound raw URL', { body: `\`${url}\` ${url}`, batchId: undefined, receiptIds: undefined }],
    ['HTML img referencing attachments/', { body: `<img src="${url}">` }],
    ['HTML img without receipt', { body: `<img src="${url}">`, batchId: undefined, receiptIds: undefined }],
    ['HTML relative img referencing attachments/', { body: `<img src="attachments/${artifactUuid}.png">`, batchId: undefined, receiptIds: undefined }],
    ['HTML parent-relative img referencing attachments/', { body: `<img src="../attachments/${artifactUuid}.png">`, batchId: undefined, receiptIds: undefined }],
    ['HTML srcset referencing attachments/', { body: `<img srcset="https://example.com/a 1x, ${url} 2x">`, batchId: undefined, receiptIds: undefined }],
    ['HTML misleading attribute without id', { body: `<img alt='src="junk' src="${url}">`, batchId: undefined, receiptIds: undefined }],
    ['HTML unclosed quoted tag', { body: `<div><img alt='> src="${url}"></div>`, batchId: undefined, receiptIds: undefined }],
    ['spoofed /raw/<sha>/attachments/ URL without receipt', { body: input.body, batchId: undefined, receiptIds: undefined }],
    ['altered receipt host URL with active receipt', {
      body: input.body.replace('github.com', 'evil.example.com'),
    }],
    ['spoofed GHE /raw/<sha>/attachments/ URL without receipt', {
      body: input.body.replace('github.com', 'acme.ghe.com'),
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['explicit default port :443 bypass on GitHub raw attachment URL', {
      body: `![x](https://github.com:443/octo/repo/raw/${sha}/attachments/${artifactUuid}.png)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['explicit default port :443 bypass on raw.githubusercontent.com URL', {
      body: `![x](https://raw.githubusercontent.com:443/octo/repo/${sha}/attachments/${artifactUuid}.png)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['extra slash https:///github.com bypass on raw attachment URL', {
      body: `![x](https:///github.com/octo/repo/raw/${sha}/attachments/${artifactUuid}.png)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['extra slash https:///github.com in plain text', {
      body: `See https:///github.com/octo/repo/raw/${sha}/attachments/${artifactUuid}.png`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed raw.githubusercontent.com attachments/ URL without receipt', {
      body: `![x](https://raw.githubusercontent.com/octo/repo/${sha}/attachments/${artifactUuid}.png)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed raw.<tenant>.ghe.com attachments/ URL without receipt', {
      body: `![x](https://raw.octo.ghe.com/octo/repo/${sha}/attachments/${artifactUuid}.png)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ URL with ?raw=true', {
      body: `![x](https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?raw=true)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ URL with ?raw=1', {
      body: `![x](https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?raw=1)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ URL with bare ?raw', {
      body: `![x](https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?raw)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ URL with &raw parameter', {
      body: `![x](https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?foo=1&raw)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ URL with percent-encoded ?%72aw=true', {
      body: `![x](https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?%72aw=true)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ URL with ?raw=true and fragment', {
      body: `![x](https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?raw=true#preview)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ HTML img with ?raw=true', {
      body: `<img src="https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?raw=true">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed /blob/<sha>/attachments/ HTML img with &amp;raw=true', {
      body: `<img src="https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png?foo=1&amp;raw=true">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['HTML img with decimal entity obfuscation &#97;ttachments', {
      body: `<img src="https://github.com/octo/repo/raw/${sha}/&#97;ttachments/${artifactUuid}.png">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['HTML img with hex entity obfuscation &#x61;ttachments', {
      body: `<img src="https://github.com/octo/repo/raw/${sha}/&#x61;ttachments/${artifactUuid}.png">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['HTML img with hex query entity obfuscation &#x3f;raw=true', {
      body: `<img src="https://github.com/octo/repo/blob/${sha}/attachments/${artifactUuid}.png&#x3f;raw=true">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['HTML img with named entity obfuscation (&sol;, &quest;, &equals;)', {
      body: `<img src="https://github.com/octo/repo&sol;blob&sol;${sha}&sol;attachments&sol;${artifactUuid}.png&quest;raw&equals;true&num;p">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['protocol-relative //github.com attachments URL without receipt', {
      body: `<img src="//github.com/octo/repo/raw/${sha}/attachments/${artifactUuid}.png">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['relative attachments URL with query string', {
      body: `<img src="attachments/${artifactUuid}.png?v=1">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['deeply nested image syntax (>64 depth)', {
      body: `${'!['.repeat(66)}alt${']'.repeat(66)}(${url})`,
    }],
    ['other-scheme URL and trailing-whitespace HTML tag', {
      body: `<img src="data:image/png;base64,AA=="   ><img src="${url}">`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['HTML unquoted spoofed raw.githubusercontent.com img', {
      body: '<img src=https://raw.githubusercontent.com/octo/repo/main/attachments/a.png>',
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['HTML unquoted spoofed relative img', {
      body: '<img src=attachments/a.png>',
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['spoofed artifact branch blob link without receipt', {
      body: `[x](https://github.com/octo/repo/blob/software-factory-artifacts-alice/attachments/${artifactUuid}.png)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['percent-encoded attachments/ URL without receipt', {
      body: input.body.replace('/attachments/', '/%61ttachments/'),
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['dot-segment traversal to attachments/ without receipt', {
      body: input.body.replace('/attachments/', '/other/../attachments/'),
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['escaped URL without receipt', {
      body: input.body.replace('/attachments/', '/\\attachments/'),
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['relative markdown image without receipt', {
      body: `![x](../attachments/${artifactUuid}.png)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['fragment traversal without receipt', {
      body: `![x](${url}#x=/../../)`,
      batchId: undefined,
      receiptIds: undefined,
    }],
  ])('rejects %s', (_name, patch) => {
    expect(() => validateIssueAttachments({ ...input, ...patch }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  });

  it('rejects distinct artifact receipts resolving to the same URL', () => {
    const duplicate = { ...effect, id: '22222222-2222-4222-8222-222222222222' };
    expect(() => validateIssueAttachments({
      ...input,
      receiptIds: [artifactUuid, duplicate.id],
      store: { ...store, get: (id) => id === artifactUuid ? effect : duplicate },
    })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  });
});
