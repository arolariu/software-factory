import { describe, expect, it } from 'vitest';
import { neutralizeGitHubText } from '../runs/instructions.js';
import type { AttachmentEffect, AttachmentEffectStore } from './attachment-effects.js';
import { validateIssueAttachments } from './attachment-publication.js';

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
