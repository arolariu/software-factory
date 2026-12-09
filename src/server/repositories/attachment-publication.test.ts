import { describe, expect, it } from 'vitest';
import { neutralizeGitHubText } from '../runs/instructions.js';
import type { ArtifactEffect, ArtifactEffectStore } from './artifact-effects.js';
import type { AttachmentEffect, AttachmentEffectStore } from './attachment-effects.js';
import { validateArtifactIssueAttachments, validateIssueAttachments } from './attachment-publication.js';

const sha = 'a'.repeat(40);
const target = { host: 'github.example.com', scope: 'owner', name: 'private-repo' };
const path = '.software-factory/attachments/one.png';
const url = `https://${target.host}/${target.scope}/${target.name}/raw/${sha}/${path}`;
const effect = {
  id: 'one', userId: 'owner-id', connectionId: 'connection', uploadBatchId: 'batch', state: 'confirmed',
  host: target.host, commitSha: sha, repositoryPath: path,
} as AttachmentEffect;
const store: Pick<AttachmentEffectStore, 'get'> = { get: (id) => id === effect.id ? effect : undefined };
const input = {
  store, requester: { id: 'owner-id' }, connectionId: 'connection', target,
  batchId: 'batch', receiptIds: ['one'], body: `![screenshot](${url})`,
};

describe('publication attachment binding', () => {
  it('accepts a neutralized canonical image and leaves unrelated orphan receipts alone', () => {
    expect(() => validateIssueAttachments({
      ...input, body: neutralizeGitHubText(`Hello @owner\n\n![screenshot](${url})`),
    })).not.toThrow();
    expect(() => validateIssueAttachments({ ...input, body: `![screen \\[1\\]](${url})` })).not.toThrow();
    expect(() => validateIssueAttachments({ ...input, body: 'No attachment', batchId: undefined, receiptIds: undefined })).not.toThrow();
    expect(() => validateIssueAttachments({ ...input, body: '![other](https://example.com/image.png)', batchId: undefined, receiptIds: undefined }))
      .not.toThrow();
    expect(() => validateIssueAttachments({
      ...input, body: 'Use .software-factory/attachments/example.png or `./.software-factory/attachments/`.',
      batchId: undefined, receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input, body: '<div><a href="https://example.com">Docs</a><p>.software-factory/attachments/example.png</p></div>',
      batchId: undefined, receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input, body: '<div><a title="> quoted" href="https://example.com">Docs</a></div>',
      batchId: undefined, receiptIds: undefined,
    })).not.toThrow();
  });

  it('accepts rendered images inside links', () => {
    expect(() => validateIssueAttachments({
      ...input, body: `[![screenshot](${url})](https://example.com/details)`,
    })).not.toThrow();
    expect(() => validateIssueAttachments({
      ...input, body: `![outer ![description](https://example.com/inner.png)](${url})`,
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
    ['unconfirmed', { store: { get: () => ({ ...effect, state: 'uncertain' as const }) } }],
    ['wrong host', { target: { ...target, host: 'other.example.com' } }],
    ['duplicate ids', { receiptIds: ['one', 'one'] }],
    ['duplicate URLs', { body: `![one](${url}) ![two](${url})` }],
    ['unreferenced id', { body: 'removed' }],
    ['missing batch', { batchId: undefined }],
    ['missing ids', { receiptIds: undefined }],
    ['too many ids', { receiptIds: Array.from({ length: 11 }, (_, i) => String(i)) }],
    ['altered commit', { body: input.body.replace(sha, 'b'.repeat(40)) }],
    ['altered path', { body: input.body.replace('one.png', 'two.png') }],
    ['raw link', { body: `[screenshot](${url})` }],
    ['escaped image', { body: `\\![screenshot](${url})` }],
    ['code span', { body: `\`![screenshot](${url})\`` }],
    ['code block', { body: `\`\`\`\n![screenshot](${url})\n\`\`\`` }],
    ['HTML image', { body: `<img src="${url}">` }],
    ['reference image', { body: `![screenshot][ref]\n\n[ref]: ${url}` }],
    ['angle destination', { body: `![screenshot](<${url}>)` }],
    ['image title', { body: `![screenshot](${url} "title")` }],
    ['extra encoded reference', { body: `${input.body} ![x](${url.replace('.software-factory', '%2esoftware-factory')})` }],
    ['duplicate reference link', { body: `${input.body} [again][ref]\n\n[ref]: ${url}` }],
    ['duplicate reference image', { body: `${input.body} ![again][ref]\n\n[ref]: ${url}` }],
    ['duplicate raw link', { body: `${input.body} [again](${url})` }],
    ['image only inside another image description', { body: `![outer ![inner](${url})](https://example.com/outer.png)` }],
    ['unbound image inside another image description', {
      body: `![outer ![inner](${url})](https://example.com/outer.png)`, batchId: undefined, receiptIds: undefined,
    }],
    ['image in description alongside rendered image', { body: `${input.body} ![outer ![inner](${url})](https://example.com/outer.png)` }],
    ['duplicate rendered image inside link', { body: `${input.body} [![again](${url})](https://example.com/)` }],
    ['unbound rendered image inside link', {
      body: `[![screenshot](${url})](https://example.com/)`, batchId: undefined, receiptIds: undefined,
    }],
    ['reserved link around rendered image', { body: `[${input.body}](${url})` }],
    ['literal code plus unbound rendered image', {
      body: `\`${url}\` ${input.body}`, batchId: undefined, receiptIds: undefined,
    }],
    ['literal code plus duplicate rendered image', { body: `\`${url}\` ${input.body} ${input.body}` }],
    ['literal code plus unbound raw URL', {
      body: `\`${url}\` ${url}`, batchId: undefined, receiptIds: undefined,
    }],
    ['list code plus escaped unbound URL', {
      body: `- \`${url}\` ${url.replace('.software-factory', '\\.software-factory')}`,
      batchId: undefined, receiptIds: undefined,
    }],
    ['orphan URL with no id', { body: input.body, batchId: undefined, receiptIds: undefined }],
    ['foreign image with no id', { body: input.body.replace(target.host, 'other.example.com'), batchId: undefined, receiptIds: undefined }],
    ['mismatched commit with no id', { body: input.body.replace(sha, 'b'.repeat(40)), batchId: undefined, receiptIds: undefined }],
    ['encoded image with no id', { body: input.body.replace('.software-factory/', '%2esoftware-factory%2f'), batchId: undefined, receiptIds: undefined }],
    ['relative image with no id', { body: `![x](../${path})`, batchId: undefined, receiptIds: undefined }],
    ['reference image with no id', { body: `![x][ref]\n\n[ref]: ${url}`, batchId: undefined, receiptIds: undefined }],
    ['reference link with no id', { body: `[x][ref]\n\n[ref]: ${url}`, batchId: undefined, receiptIds: undefined }],
    ['HTML image with no id', { body: `<img src="${url}">`, batchId: undefined, receiptIds: undefined }],
    ['fragment traversal without id', { body: `![x](${url}#x=/../../)`, batchId: undefined, receiptIds: undefined }],
    ['query traversal without id', { body: `![x](${url}?x=/../../)`, batchId: undefined, receiptIds: undefined }],
    ['HTML fragment traversal without id', { body: `<img src="${url}#x=/../../">`, batchId: undefined, receiptIds: undefined }],
    ['HTML srcset without id', { body: `<img srcset="https://example.com/a?x=1 1x, ${url} 2x">`, batchId: undefined, receiptIds: undefined }],
    ['HTML misleading attribute without id', { body: `<img alt='src="junk' src="${url}">`, batchId: undefined, receiptIds: undefined }],
    ['HTML misleading attribute with canonical image', { body: `${input.body} <img alt='src="junk' src="${url}">` }],
    ['HTML quoted closing bracket', { body: `<img alt="> harmless" src="${url}">`, batchId: undefined, receiptIds: undefined }],
    ['HTML unclosed quoted tag', { body: `<div><img alt='> src="${url}"></div>`, batchId: undefined, receiptIds: undefined }],
    ['HTML relative image without id', { body: `<img src="../${path}">`, batchId: undefined, receiptIds: undefined }],
    ['dot segment URL with no id', { body: input.body.replace('/attachments/', '/other/../attachments/'), batchId: undefined, receiptIds: undefined }],
    ['escaped URL with no id', { body: input.body.replace('.software-factory', '\\.software-factory'), batchId: undefined, receiptIds: undefined }],
  ])('rejects %s', (_name, patch) => {
    expect(() => validateIssueAttachments({ ...input, ...patch })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  });

  it('rejects distinct receipts resolving to the same URL', () => {
    const duplicate = { ...effect, id: 'two' };
    expect(() => validateIssueAttachments({
      ...input, receiptIds: ['one', 'two'], store: { get: (id) => id === 'one' ? effect : duplicate },
    })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  });
});

describe('artifact publication attachment binding', () => {
  const artifactUuid = '11111111-1111-4111-8111-111111111111';
  const artifactTarget = { host: 'github.com', scope: 'octo', name: 'repo' };
  const artifactPath = `attachments/${artifactUuid}.png`;
  const artifactUrl = `https://${artifactTarget.host}/${artifactTarget.scope}/${artifactTarget.name}/raw/${sha}/${artifactPath}`;
  const artifactEffect = {
    id: artifactUuid,
    userId: 'owner-id',
    connectionId: 'connection',
    scopeId: 'batch',
    namespace: 'attachments',
    operation: 'put_artifact',
    state: 'confirmed',
    host: artifactTarget.host,
    commitSha: sha,
    repositoryPath: artifactPath,
  } as ArtifactEffect;
  const artifactStore: Pick<ArtifactEffectStore, 'get'> = {
    get: (id) => id === artifactEffect.id ? artifactEffect : undefined,
  };
  const artifactInput = {
    store: artifactStore,
    requester: { id: 'owner-id' },
    connectionId: 'connection',
    target: artifactTarget,
    batchId: 'batch',
    receiptIds: [artifactUuid],
    body: `![screenshot](${artifactUrl})`,
  };

  it('accepts canonical Markdown URLs under attachments/ matching confirmed attachments receipts', () => {
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: neutralizeGitHubText(`Hello @owner\n\n![screenshot](${artifactUrl})`),
    })).not.toThrow();
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: `![screen \\[1\\]](${artifactUrl})`,
    })).not.toThrow();
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: `[![screenshot](${artifactUrl})](https://example.com/details)`,
    })).not.toThrow();
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: 'No attachment',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: '![other](https://example.com/image.png) and ![unrelated](https://example.com/my-attachments/pic.png)',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: 'Use attachments/example.png or `./attachments/` in prose.',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: '<div><a href="https://example.com">Docs</a><p>attachments/example.png</p></div>',
      batchId: undefined,
      receiptIds: undefined,
    })).not.toThrow();
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      body: `${artifactInput.body}\n\n\`\`\`markdown\n![screenshot](${artifactUrl})\n<img src="${artifactUrl}">\n\`\`\``,
    })).not.toThrow();
  });

  it.each([
    ['missing receipt', { receiptIds: ['missing'] }],
    ['wrong owner', { requester: { id: 'someone-else' } }],
    ['wrong connection', { connectionId: 'other' }],
    ['wrong batch', { batchId: 'other' }],
    ['jobs namespace receipt', {
      store: { get: () => ({ ...artifactEffect, namespace: 'jobs' as const, repositoryPath: 'jobs/run-1/plan.json' }) },
      body: `![screenshot](https://github.com/octo/repo/raw/${sha}/jobs/run-1/plan.json)`,
    }],
    ['workers namespace receipt', {
      store: { get: () => ({ ...artifactEffect, namespace: 'workers' as const, repositoryPath: 'workers/w1.json' }) },
      body: `![screenshot](https://github.com/octo/repo/raw/${sha}/workers/w1.json)`,
    }],
    ['manifest namespace receipt', {
      store: { get: () => ({ ...artifactEffect, namespace: 'manifest' as const, operation: 'init_branch' as const, repositoryPath: 'manifest.json' }) },
      body: `![screenshot](https://github.com/octo/repo/raw/${sha}/manifest.json)`,
    }],
    ['non-put_artifact operation', {
      store: { get: () => ({ ...artifactEffect, operation: 'init_branch' as const }) },
    }],
    ['unconfirmed receipt', {
      store: { get: () => ({ ...artifactEffect, state: 'uncertain' as const }) },
    }],
    ['legacy path in artifact receipt', {
      store: { get: () => ({ ...artifactEffect, repositoryPath: `.software-factory/attachments/${artifactUuid}.png` }) },
    }],
    ['traversal path in artifact receipt', {
      store: { get: () => ({ ...artifactEffect, repositoryPath: 'attachments/../jobs/secret.json' }) },
    }],
    ['wrong host', { target: { ...artifactTarget, host: 'other.example.com' } }],
    ['altered commit SHA', { body: artifactInput.body.replace(sha, 'b'.repeat(40)) }],
    ['altered filename', { body: artifactInput.body.replace(`${artifactUuid}.png`, '22222222-2222-4222-8222-222222222222.png') }],
    ['HTML img referencing attachments/', { body: `<img src="${artifactUrl}">` }],
    ['HTML img without receipt', { body: `<img src="${artifactUrl}">`, batchId: undefined, receiptIds: undefined }],
    ['HTML relative img referencing attachments/', { body: `<img src="attachments/${artifactUuid}.png">`, batchId: undefined, receiptIds: undefined }],
    ['HTML parent-relative img referencing attachments/', { body: `<img src="../attachments/${artifactUuid}.png">`, batchId: undefined, receiptIds: undefined }],
    ['HTML srcset referencing attachments/', { body: `<img srcset="https://example.com/a 1x, ${artifactUrl} 2x">`, batchId: undefined, receiptIds: undefined }],
    ['spoofed /raw/<sha>/attachments/ URL without receipt', { body: artifactInput.body, batchId: undefined, receiptIds: undefined }],
    ['spoofed foreign host /raw/<sha>/attachments/ URL without receipt', {
      body: artifactInput.body.replace('github.com', 'evil.example.com'),
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['percent-encoded attachments/ URL without receipt', {
      body: artifactInput.body.replace('/attachments/', '/%61ttachments/'),
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['dot-segment traversal to attachments/ without receipt', {
      body: artifactInput.body.replace('/attachments/', '/other/../attachments/'),
      batchId: undefined,
      receiptIds: undefined,
    }],
    ['raw link instead of image', { body: `[screenshot](${artifactUrl})` }],
    ['reference image instead of canonical inline', { body: `![screenshot][ref]\n\n[ref]: ${artifactUrl}` }],
    ['duplicate receipt IDs', { receiptIds: [artifactUuid, artifactUuid] }],
    ['missing batchId with receiptIds', { batchId: undefined }],
    ['missing receiptIds with batchId', { receiptIds: undefined }],
    ['too many receipt IDs', { receiptIds: Array.from({ length: 11 }, (_, i) => String(i)) }],
  ])('rejects %s', (_name, patch) => {
    expect(() => validateArtifactIssueAttachments({ ...artifactInput, ...patch }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  });

  it('rejects distinct artifact receipts resolving to the same URL', () => {
    const duplicate = { ...artifactEffect, id: '22222222-2222-4222-8222-222222222222' };
    expect(() => validateArtifactIssueAttachments({
      ...artifactInput,
      receiptIds: [artifactUuid, duplicate.id],
      store: { get: (id) => id === artifactUuid ? artifactEffect : duplicate },
    })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  });
});
