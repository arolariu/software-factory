import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { ATTACHMENT_MAX_COUNT } from '../artifacts/constants.js';
import {
  CloseIssueRequest,
  CreateIssueRequest,
  DraftedIssueFieldResponse,
  DraftedIssueResponse,
  DraftIssueFieldRequest,
  DraftIssueRequest,
  IssueClosedResponse,
  IssueCreatedResponse,
  IssueCreateOptionsQuery,
  IssueCreateOptionsResponse,
  IssueDetailQuery,
  IssueDetailResponse,
  IssueQuery,
  IssueSchemas,
  IssuesSnapshotResponse,
  IssueUpdatedResponse,
  UpdateIssueRequest,
} from './schemas.js';

const samplePerson = { id: 'u1', displayName: 'Alice' };
const sampleIssue = {
  key: '42',
  title: 'Extract issues slice',
  url: 'https://github.com/contoso/api/issues/42',
  state: 'open' as const,
  author: samplePerson,
  createdAt: '2026-12-16T00:00:00.000Z',
  assignees: [samplePerson],
  revision: 'rev-1',
  taskId: null,
  linkedPr: { key: '84', url: 'https://github.com/contoso/api/pull/84' },
  launch: { available: true as const },
  run: { runId: 'run-1', relation: 'parent' as const },
  createdInFactory: true,
};

describe('issues slice TypeBox schemas', () => {
  it('validates issue query, detail query, and create-options query schemas strictly', () => {
    for (const state of ['open', 'closed', 'archived']) {
      expect(Value.Check(IssueQuery, { state, limit: '50', cursor: 'cur.sig' })).toBe(true);
    }
    expect(Value.Check(IssueQuery, { state: 'active' })).toBe(false);
    expect(Value.Check(IssueQuery, { state: 'open', extra: '1' })).toBe(false);

    expect(Value.Check(IssueDetailQuery, {})).toBe(true);
    expect(Value.Check(IssueDetailQuery, { commentCursor: 'cur-2', limit: '25' })).toBe(true);
    expect(Value.Check(IssueDetailQuery, { commentCursor: '' })).toBe(false);

    expect(Value.Check(IssueCreateOptionsQuery, {})).toBe(true);
    expect(Value.Check(IssueCreateOptionsQuery, { page: '1' })).toBe(true);
    expect(Value.Check(IssueCreateOptionsQuery, { page: '999999' })).toBe(true);
    expect(Value.Check(IssueCreateOptionsQuery, { page: '0' })).toBe(false);
    expect(Value.Check(IssueCreateOptionsQuery, { page: '1000000' })).toBe(false);
  });

  it('validates issue snapshots, close reasons, details, and capability-driven editable fields', () => {
    expect(
      Value.Check(IssuesSnapshotResponse, {
        freshness: 'current',
        fetchedAt: '2026-12-16T00:00:00.000Z',
        nextCursor: null,
        items: [sampleIssue],
      }),
    ).toBe(true);

    for (const closeReason of ['completed', 'not_planned', 'reopened', null]) {
      expect(
        Value.Check(IssuesSnapshotResponse, {
          freshness: 'current',
          fetchedAt: '2026-12-16T00:00:00.000Z',
          nextCursor: null,
          items: [{ ...sampleIssue, state: 'closed', closeReason }],
        }),
      ).toBe(true);
    }
    expect(
      Value.Check(IssuesSnapshotResponse, {
        freshness: 'current',
        fetchedAt: '2026-12-16T00:00:00.000Z',
        nextCursor: null,
        items: [{ ...sampleIssue, closeReason: 'invalid' }],
      }),
    ).toBe(false);

    const detail = {
      issue: sampleIssue,
      description: { format: 'markdown', content: '## Summary\nDetails' },
      edit: {
        available: true,
        revision: 'rev-1',
        fields: [
          { name: 'title', required: true, generation: 'available', value: 'Extract issues slice' },
          {
            name: 'description',
            required: false,
            generation: 'available',
            value: { format: 'markdown', content: '## Summary\nDetails' },
          },
          { name: 'labels', required: false, generation: 'available', value: ['bug'], options: ['bug', 'ui'] },
          { name: 'assignees', required: false, generation: 'unavailable', value: [samplePerson], options: [samplePerson] },
        ],
      },
      fields: [{ label: 'State', value: 'open' }],
      related: [{ label: 'PR #84', url: 'https://github.com/contoso/api/pull/84' }],
      comments: {
        items: [
          {
            id: 'c1',
            author: samplePerson,
            createdAt: '2026-12-16T01:00:00.000Z',
            body: { format: 'markdown', content: 'Looks good' },
          },
        ],
        nextCursor: null,
      },
    };
    expect(Value.Check(IssueDetailResponse, detail)).toBe(true);
    expect(
      Value.Check(IssueDetailResponse, {
        ...detail,
        edit: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
      }),
    ).toBe(true);
  });

  it('validates create, update, close, create-options, and whole/field AI drafting contracts', () => {
    const receiptIds = Array.from({ length: ATTACHMENT_MAX_COUNT }, (_, idx) => `r-${idx}`);
    expect(
      Value.Check(CreateIssueRequest, {
        title: 'New issue',
        body: 'Body',
        labels: ['bug'],
        attachmentBatchId: 'batch-1',
        attachmentReceiptIds: receiptIds,
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateIssueRequest, {
        title: 'New issue',
        attachmentReceiptIds: [...receiptIds, 'overflow'],
      }),
    ).toBe(false);

    expect(Value.Check(IssueCreateOptionsResponse, { labels: ['bug'], hasMore: false })).toBe(true);
    expect(Value.Check(IssueCreatedResponse, {
      issue: sampleIssue,
      description: { format: 'markdown', content: 'Body' },
    })).toBe(true);
    expect(Value.Check(IssueUpdatedResponse, { issue: sampleIssue })).toBe(true);
    expect(Value.Check(CloseIssueRequest, { confirmed: true, expectedRevision: 'rev-1' })).toBe(true);
    expect(Value.Check(IssueClosedResponse, { issue: { ...sampleIssue, state: 'closed' } })).toBe(true);
    expect(Value.Check(IssueClosedResponse, { issue: sampleIssue })).toBe(false);

    expect(
      Value.Check(UpdateIssueRequest, {
        requestId: 'req-1',
        expectedRevision: 'rev-1',
        changes: { title: 'Updated' },
      }),
    ).toBe(true);
    expect(
      Value.Check(UpdateIssueRequest, {
        requestId: 'req-1',
        expectedRevision: 'rev-1',
        changes: {},
      }),
    ).toBe(false);

    expect(
      Value.Check(DraftIssueRequest, {
        prompt: 'Add dark mode',
        title: 'Title',
        body: 'Body',
        labels: ['ui'],
        mode: 'enhance',
      }),
    ).toBe(true);
    expect(
      Value.Check(DraftedIssueResponse, {
        title: 'Add dark mode',
        body: '## Summary\nAdd dark mode.',
        labels: ['ui'],
      }),
    ).toBe(true);

    expect(
      Value.Check(DraftIssueFieldRequest, {
        field: 'labels',
        labelPage: 2,
        title: 'Title',
        body: 'Body',
        labels: ['ui'],
      }),
    ).toBe(true);
    expect(Value.Check(DraftedIssueFieldResponse, { field: 'title', value: 'Improved title' })).toBe(true);
    expect(Value.Check(DraftedIssueFieldResponse, { field: 'description', value: 'Improved body' })).toBe(true);
    expect(Value.Check(DraftedIssueFieldResponse, { field: 'labels', value: ['ui'] })).toBe(true);
    expect(Value.Check(DraftedIssueFieldResponse, { field: 'assignees', value: ['u1'] })).toBe(true);
    expect(Value.Check(DraftedIssueFieldResponse, { field: 'title', value: '' })).toBe(false);
    expect(IssueSchemas.issues).toBe(IssuesSnapshotResponse);
  });
});
