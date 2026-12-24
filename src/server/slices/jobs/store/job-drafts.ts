import type SQLite from 'better-sqlite3';
import type { JobRunDraft, JobRunYamlDocument } from '../../../../shared/slices/jobs/yaml-schema.js';

type RunKey = { connection_id: string; job_id: string; run_key: string };

type DraftRow = RunKey & {
  ordinal: number;
  draft_id: string;
  kind: JobRunDraft['kind'];
  title: string;
  summary: string;
  body: string;
  status: JobRunDraft['status'];
  published_at: number | null;
  published_url: string | null;
  published_number: number | null;
  claimed_by: string | null;
  claim_expires_at: number | null;
};

type LabelRow = RunKey & { draft_ordinal: number; label: string };

/** Job files hold ISO text, and the database holds milliseconds. */
export function toIso(at: number): string;
export function toIso(at: number | null): string | null;
export function toIso(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString();
}

export const toMs = (iso: string | null | undefined): number | null => iso == null ? null : Date.parse(iso);

const keyOf = ({ connection_id: connectionId, job_id: jobId, run_key: runKey }: RunKey) => `${connectionId}/${jobId}/${runKey}`;

/** Reads and writes the drafts of job runs and their labels, which have tables of their own. */
export function createJobDrafts(db: SQLite.Database) {
  const requested = (table: string) => `json_each(?) k CROSS JOIN ${table} t
    ON t.connection_id = k.value ->> 0 AND t.job_id = k.value ->> 1 AND t.run_key = k.value ->> 2`;
  const selectDrafts = db.prepare<[string], DraftRow>(`SELECT t.* FROM ${requested('job_run_drafts')} ORDER BY t.ordinal`);
  const selectLabels = db.prepare<[string], LabelRow>(
    `SELECT t.* FROM ${requested('job_run_draft_labels')} ORDER BY t.draft_ordinal, t.ordinal`,
  );
  const deleteDrafts = db.prepare<[string, string, string]>(
    'DELETE FROM job_run_drafts WHERE connection_id = ? AND job_id = ? AND run_key = ?',
  );
  const insertDraft = db.prepare(
    `INSERT INTO job_run_drafts (
        connection_id, job_id, run_key, ordinal, draft_id, kind, title, summary, body, status,
        published_at, published_url, published_number, claimed_by, claim_expires_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertLabel = db.prepare(
    `INSERT INTO job_run_draft_labels (connection_id, job_id, run_key, draft_ordinal, ordinal, label)
      VALUES (?, ?, ?, ?, ?, ?)`,
  );

  return {
    /** Reads the drafts of all these runs together, because one query for each run makes a job list slow. */
    ofRuns(rows: readonly RunKey[]): (row: RunKey) => JobRunDraft[] {
      const keys = JSON.stringify(rows.map((row) => [row.connection_id, row.job_id, row.run_key]));
      const labels = Map.groupBy(selectLabels.all(keys), (row) => `${keyOf(row)}/${row.draft_ordinal}`);
      const drafts = Map.groupBy(selectDrafts.all(keys), keyOf);
      return (run) => (drafts.get(keyOf(run)) ?? []).map((row) => ({
        id: row.draft_id,
        kind: row.kind,
        title: row.title,
        summary: row.summary,
        body: row.body,
        labels: (labels.get(`${keyOf(row)}/${row.ordinal}`) ?? []).map(({ label }) => label),
        status: row.status,
        publishedAt: toIso(row.published_at),
        publishedUrl: row.published_url,
        publishedNumber: row.published_number,
        ...(row.claimed_by !== null && { publishClaimedBy: row.claimed_by }),
        ...(row.claim_expires_at !== null && { publishClaimExpiresAt: toIso(row.claim_expires_at) }),
      }));
    },
    /** Replaces the drafts of one run with those of its document. The run must exist. */
    save(connectionId: string, { jobId, runKey, drafts }: JobRunYamlDocument): void {
      deleteDrafts.run(connectionId, jobId, runKey);
      drafts.forEach((draft, index) => {
        insertDraft.run(
          connectionId,
          jobId,
          runKey,
          index + 1,
          draft.id,
          draft.kind,
          draft.title,
          draft.summary,
          draft.body,
          draft.status,
          toMs(draft.publishedAt),
          draft.publishedUrl,
          draft.publishedNumber,
          draft.publishClaimedBy ?? null,
          toMs(draft.publishClaimExpiresAt),
        );
        draft.labels.forEach((label, position) => {
          insertLabel.run(connectionId, jobId, runKey, index + 1, position + 1, label);
        });
      });
    },
  };
}
