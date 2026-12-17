CREATE TABLE run_pieces_next (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT NOT NULL CHECK (length(piece_id) BETWEEN 1 AND 32),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 6),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 2000),
  acceptance_checks TEXT NOT NULL CHECK (json_valid(acceptance_checks)),
  depends_on TEXT NOT NULL CHECK (json_valid(depends_on)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising',
    'ready', 'merged', 'closed', 'failed', 'needs_recovery', 'skipped')),
  blocker TEXT CHECK (blocker IS NULL OR blocker IN ('implementer_failed', 'agent_waiting', 'reviewer_failed',
    'effect_uncertain', 'prerequisite_closed', 'workflow_approval', 'deployment_approval')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number > 0),
  issue_id TEXT,
  issue_url TEXT,
  pr_number INTEGER CHECK (pr_number IS NULL OR pr_number > 0),
  pr_url TEXT,
  head_sha TEXT,
  head_ref TEXT,
  rounds_used INTEGER NOT NULL DEFAULT 0 CHECK (rounds_used BETWEEN 0 AND 2),
  open_findings INTEGER CHECK (open_findings IS NULL OR open_findings >= 0),
  checks TEXT CHECK (checks IS NULL OR checks IN ('awaiting_approval', 'none', 'pending', 'passed', 'failed')),
  checks_passed INTEGER CHECK (checks_passed IS NULL OR checks_passed >= 0),
  checks_total INTEGER CHECK (checks_total IS NULL OR checks_total >= 0),
  checks_wait_started_at INTEGER,
  assigned_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  closed_prs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(closed_prs) AND json_type(closed_prs) = 'array'),
  retry_guidance TEXT CHECK (retry_guidance IS NULL OR length(retry_guidance) BETWEEN 1 AND 4000),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, piece_id),
  UNIQUE (run_id, ordinal),
  CHECK ((issue_number IS NULL) = (issue_id IS NULL)),
  CHECK ((pr_number IS NULL) = (head_sha IS NULL)),
  CHECK ((checks_passed IS NULL) = (checks_total IS NULL))
) STRICT;

INSERT INTO run_pieces_next (run_id, piece_id, ordinal, title, scope, acceptance_checks, depends_on, state, blocker,
  issue_number, issue_id, issue_url, pr_number, pr_url, head_sha, head_ref, rounds_used, open_findings, checks,
  checks_passed, checks_total, checks_wait_started_at, assigned_at, attempts, closed_prs, retry_guidance, updated_at)
SELECT run_id, piece_id, ordinal, title, scope, acceptance_checks, depends_on, state, blocker,
  issue_number, issue_id, issue_url, pr_number, pr_url, head_sha, head_ref, rounds_used, open_findings, checks,
  checks_passed, checks_total, checks_wait_started_at, assigned_at, attempts, closed_prs, NULL, updated_at
FROM run_pieces;

DROP TABLE run_pieces;
ALTER TABLE run_pieces_next RENAME TO run_pieces;
