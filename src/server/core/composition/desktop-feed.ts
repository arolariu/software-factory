import type { TSchema } from 'typebox';
import Value from 'typebox/value';
import { DESKTOP_WAITING_MAX, DesktopEnded, type DesktopStatus, DesktopWaitingItem } from '../../../shared/core/desktop.js';
import type { Requester } from '../../../shared/core/types.js';
import type { DiscussionDesktopReads, WaitingDiscussion } from '../../slices/issues/types.js';
import type { EndedJobRun, JobDesktopReads, WaitingJob } from '../../slices/jobs/types.js';
import type { RunDesktopReads } from '../../slices/runs/types.js';
import { DESKTOP_ENDINGS_LOOKBACK_MS } from './constants.js';
import type { DesktopFeed } from './types.js';

interface DesktopFeedDeps {
  owner(): Requester | null;
  /** Whether the owner has a live session. `owner` goes by a grant, which outlives signing out. */
  signedIn(owner: Requester): boolean;
  repositories(owner: Requester): readonly { id: string; name: string }[];
  access(connectionId: string, owner: Requester): 'valid' | 'denied' | 'unverified';
  runs?: Omit<RunDesktopReads, 'workspace'> | undefined;
  jobs: JobDesktopReads;
  discussions: DiscussionDesktopReads;
  now?: () => number;
}

/** Something to send, with the time that puts it in order. */
interface Dated<T> {
  at: string;
  item: T;
}

type WaitingItem = DesktopStatus['waiting'][number];

const discussionLabels: Readonly<Record<WaitingDiscussion['state'], string>> = {
  ready: 'Discussion ready',
  paused: 'Discussion paused',
  uncertain: 'Check creation',
};

// Half an emoji would make this throw. The contract refuses an ID that has one, so `sendable` leaves the item out.
const encode = (id: string) => encodeURIComponent(id.toWellFormed());
const runPath = (runId: string) => `/runs/${encode(runId)}`;
// The portal's own key for a job, which its page takes as `?job=`.
const jobKey = ({ connectionId, jobId }: Pick<WaitingJob, 'connectionId' | 'jobId'>) => `${connectionId}:${jobId}`;
const jobPath = (job: Pick<WaitingJob, 'connectionId' | 'jobId'>) => `/jobs?job=${encode(jobKey(job))}`;
// Jobs that start at the same minute have the same run key.
const jobRunId = (run: EndedJobRun) => `job:${jobKey(run)}:${run.runKey}`;

/** Mends half an emoji, removes control characters, line breaks and text-direction marks, then cuts to `max` characters. */
export function plainText(value: string, max: number): string {
  const text = value.toWellFormed().replace(/\p{Bidi_Control}/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
  const characters = [...text];
  return characters.length > max ? `${characters.slice(0, max - 1).join('')}…` : text || 'Untitled';
}

/**
 * Sorts oldest first, and cleans and cuts the texts. The ID settles equal times, so nothing jumps around in the tray.
 * Leaves out an item with an ID or address that the contract refuses, because it would hold back everything else.
 */
function sendable<T extends { id: string; label: string; title: string; place: string }>(
  schema: TSchema,
  entries: readonly Dated<T>[],
): T[] {
  return entries
    .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.item.id < b.item.id ? -1 : 1))
    .map(({ item }) => ({
      ...item, label: plainText(item.label, 80), title: plainText(item.title, 120), place: plainText(item.place, 200),
    }))
    .filter((item) => Value.Check(schema, item));
}

/** Gathers what the desktop app shows, in the words of the portal and with links to its pages. Creating it reads nothing. */
export function createDesktopFeed(deps: DesktopFeedDeps): DesktopFeed {
  const { runs, jobs, discussions, now = Date.now } = deps;
  const newestRuns = new Map<string, number>();
  // What ended before this is old news.
  let since = now();
  // What the last call saw: how many runs there were, the active ones, and the job runs that were over.
  let seen: { known: number; runs: ReadonlySet<string>; jobRuns: ReadonlyMap<string, number> } | null = null;

  /** Whoever is signed in. If that's nobody, what ends until the next sign-in is old news too. */
  function signedInOwner(): Requester | null {
    const owner = deps.owner();
    if (owner && deps.signedIn(owner)) return owner;
    since = now();
    seen = null;
    return null;
  }

  /**
   * Names repositories, in the portal's words if it can't. Lists them only once something needs a name, because that
   * checks the access to each.
   */
  function repositoryNames(owner: Requester): (connectionId: string) => string {
    let names: ReadonlyMap<string, string> | undefined;
    return (connectionId) => {
      names ??= new Map(deps.repositories(owner).map(({ id, name }) => [id, name]));
      return names.get(connectionId) ?? 'Repository unavailable';
    };
  }

  /** Leaves out what the owner is denied. Only the job reads need this. Asks once for each repository. */
  function allowed<T extends { connectionId: string }>(owner: Requester, items: readonly T[]): T[] {
    const repositories = [...new Set(items.map(({ connectionId }) => connectionId))];
    const denied = new Set(repositories.filter((id) => deps.access(id, owner) === 'denied'));
    return items.filter(({ connectionId }) => !denied.has(connectionId));
  }

  /** The read goes back to an older run once the owner settles the newest one's drafts. That's nothing new to ask for. */
  function newestRun(job: WaitingJob): number {
    const key = jobKey(job);
    const newest = Math.max(job.runNumber, newestRuns.get(key) ?? 0);
    newestRuns.set(key, newest);
    return newest;
  }

  return {
    isSignedIn: () => signedInOwner() !== null,
    status() {
      const localSessions = (runs?.localSessions() ?? 0) + jobs.localSessions() + discussions.localSessions();
      const owner = signedInOwner();
      if (!owner) return { signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions };
      const nameOf = repositoryNames(owner);
      const active = runs?.active(owner) ?? [];
      const waiting = sendable(DesktopWaitingItem, [
        ...active.flatMap(({ runId, connectionId, workItemKey, title, pending }): Dated<WaitingItem>[] => pending ? [{
          at: pending.since,
          item: {
            id: `run:${runId}:${pending.id}`, kind: 'run', decision: pending.decision, label: pending.label, title,
            place: `${nameOf(connectionId)} #${workItemKey}`,
            href: `${runPath(runId)}#pending-${encode(pending.id)}`, listHref: '/overview?repo=*',
          },
        }] : []),
        ...allowed(owner, jobs.waiting(owner)).map((job): Dated<WaitingItem> => ({
          at: job.since,
          item: {
            id: `job:${jobKey(job)}:${newestRun(job)}`, kind: 'job', decision: true,
            label: job.drafts === 1 ? '1 draft to publish' : `${job.drafts} drafts to publish`, title: job.name,
            place: nameOf(job.connectionId), href: jobPath(job), listHref: '/jobs',
          },
        })),
        ...discussions.waiting(owner).map(({ id, connectionId, title, state, since: at }): Dated<WaitingItem> => ({
          at,
          item: {
            id: `discussion:${id}:${state}`, kind: 'discussion', decision: state === 'ready',
            label: discussionLabels[state], title, place: nameOf(connectionId),
            href: `/issues/brainstorming/${encode(id)}`, listHref: '/issues/brainstorming?repo=*',
          },
        })),
        // Decisions and actions each stay oldest first, because this keeps the order of equals.
      ]).sort((a, b) => Number(b.decision) - Number(a.decision));
      return {
        signedIn: true,
        waiting: waiting.slice(0, DESKTOP_WAITING_MAX),
        waitingTotal: waiting.length,
        inProgress: active.filter(({ pending }) => !pending).length,
        localSessions,
      };
    },
    ended() {
      const owner = signedInOwner();
      if (!owner) return [];
      const at = now();
      // If the clock was set back, jobs end before `since` for a while. The app can run for months, and then this would
      // go through ever more of them.
      since = Math.max(Math.min(since, at), at - DESKTOP_ENDINGS_LOOKBACK_MS);
      const jobRuns = jobs.endedSince(owner, new Date(since).toISOString());
      // A run that came since the last call can be over already. A sync can also bring one from another computer long
      // after it ended.
      const added = (seen && runs?.addedSince(owner, seen.known)) ?? [];
      const current = {
        known: runs?.known() ?? 0,
        runs: new Set(runs?.active(owner).map(({ runId }) => runId)),
        // Keeps the earlier ones, because a sync can drop a job run and another can bring it back.
        jobRuns: new Map([...seen?.jobRuns ?? [], ...jobRuns.map((run) => [jobRunId(run), Date.parse(run.endedAt)] as const)]
          .filter(([, endedAt]) => endedAt >= since)),
      };
      // The first call compares this with itself and finds nothing new.
      const before = seen ?? current;
      // A sync can bring a whole day of another computer. For each job, its newest success and failure say enough.
      const newJobRuns = new Map(
        jobRuns.filter((run) => !before.jobRuns.has(jobRunId(run))).map((run) => [`${run.outcome}:${jobKey(run)}`, run]),
      );
      const nameOf = repositoryNames(owner);
      const endings = sendable(DesktopEnded, [
        ...[...before.runs, ...added].filter((runId) => !current.runs.has(runId)).flatMap((runId) => runs?.ended(runId) ?? [])
          .filter(({ runId, endedAt }) => before.runs.has(runId) || Date.parse(endedAt) >= since)
          .map(({ runId, connectionId, workItemKey, title, outcome, endedAt }): Dated<DesktopEnded> => ({
            at: endedAt,
            item: {
              id: `run:${runId}`, kind: 'run', outcome, label: outcome === 'failed' ? 'Run failed' : 'Run merged', title,
              place: `${nameOf(connectionId)} #${workItemKey}`, href: runPath(runId),
            },
          })),
        ...allowed(owner, [...newJobRuns.values()]).map((run): Dated<DesktopEnded> => ({
          at: run.endedAt,
          item: {
            id: jobRunId(run), kind: 'job', outcome: run.outcome,
            label: run.outcome === 'failed' ? 'Job failed' : 'Job finished', title: run.name,
            place: nameOf(run.connectionId), href: jobPath(run),
          },
        })),
      ]);
      // Not until everything is read, or a read that fails would lose an ending.
      seen = current;
      return endings;
    },
  };
}
