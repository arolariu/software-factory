import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
import { useShell } from '../../shell/context.js';
import { accessProblem } from '../../shell/http/client.js';
import { fetchIssueDetail } from './api.js';
import { buildCreatedIssueDetail, issueRowId } from './model.js';
import type { CreatedIssue, ScopedIssue } from './types.js';

export function createDiscussion(lifetime: AbortSignal, created: () => readonly CreatedIssue[], lost: (signedOut: boolean) => void) {
  let entry = $state.raw<ScopedIssue>();
  const shell = useShell();
  let comment = $state('');
  const unsent = $state<string[]>([]);
  $effect(() => shell.guardLeave?.(() => unsent.length > 0));
  let detail = $state.raw<IssueDetailDto | null>(null);
  let error = $state(''), loading = $state(false), pageFailed = $state(false);
  let active: AbortController | undefined;
  const visited = new Set<string>();

  function replace(value: IssueDetailDto | null) {
    active?.abort();
    detail = value;
    loading = pageFailed = false;
    error = '';
    visited.clear();
  }

  function clear(expired = false) {
    if (expired && comment.trim()) unsent.push(comment);
    comment = '';
    entry = undefined;
    replace(null);
  }

  async function read(row: ScopedIssue, cursor?: string) {
    if (!entry || row.connection.id !== entry.connection.id || row.item.key !== entry.item.key ||
      lifetime.aborted || (cursor && (detail?.comments.nextCursor !== cursor || visited.has(cursor)))) return;
    active?.abort();
    active = new AbortController();
    const signal = AbortSignal.any([lifetime, active.signal]);
    loading = true;
    error = '';
    pageFailed = false;
    try {
      const suffix = cursor ? `?${new URLSearchParams({ commentCursor: cursor })}` : '';
      const response = await fetchIssueDetail(row.connection.id, row.item.key, signal, suffix);
      if (signal.aborted) return;
      if (response.issue.key !== row.item.key) throw new Error('Unexpected issue');
      const previous = cursor && detail ? detail.comments.items : [];
      const ids = new Set(previous.map(({ id }) => id));
      const items = [...previous];
      for (const item of response.comments.items) {
        if (ids.has(item.id)) continue;
        ids.add(item.id);
        items.push(item);
      }
      if (cursor) visited.add(cursor);
      else visited.clear();
      const next = response.comments.nextCursor;
      const repeated = next && visited.has(next);
      if (repeated) error = 'The provider repeated a page. Refresh the discussion to check for more comments.';
      // An older page is not a new base revision for a local edit.
      detail = { ...(cursor && detail ? detail : response), comments: { items, nextCursor: repeated ? null : next } };
    } catch (failure) {
      if (signal.aborted) return;
      const denied = accessProblem(failure);
      if (denied) {
        clear();
        lost(denied === 'AUTH_REQUIRED');
        return;
      }
      pageFailed = !!cursor;
      error = cursor ? 'Earlier comments could not be loaded.' : 'Issue details could not be loaded.';
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  return {
    get comment() { return comment; },
    set comment(value: string) { comment = value; },
    unsent,
    get detail() { return detail; },
    get loading() { return loading; },
    get error() { return error; },
    get pageFailed() { return pageFailed; },
    get key() { return entry ? issueRowId(entry.connection.id, entry.item.key) : null; },
    get connection() { return entry?.connection; },
    open(row: ScopedIssue, action: 'toggle' | 'created' = 'toggle') {
      const closing = action === 'toggle' && entry?.connection.id === row.connection.id && entry.item.key === row.item.key;
      clear();
      if (closing) return;
      entry = row;
      detail = buildCreatedIssueDetail(row, created());
      if (!detail || action !== 'created') void read(row);
    },
    read, replace, clear,
  };
}
