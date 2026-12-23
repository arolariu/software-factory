-- Refuse before changing anything. Later builds cannot reconcile these kinds, so a write
-- with an unknown outcome would be lost. Block only while the previous version can still
-- settle it: it no longer picks up finished runs or mirrored copies, and a reserved write
-- never started.
CREATE TEMP TABLE retired_effect_checks (
  ok INTEGER CONSTRAINT "Upgrade blocked: reconcile multi-PR writes with the previous version" CHECK (ok)
);
INSERT INTO retired_effect_checks SELECT NOT EXISTS (
  SELECT 1 FROM run_effects e JOIN runs r ON r.id = e.run_id
  WHERE e.kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency')
    AND e.state IN ('in_flight', 'uncertain')
    AND r.sync_mode = 'owned' AND r.state NOT IN ('completed', 'rejected', 'stopped', 'failed'));
DROP TABLE retired_effect_checks;

-- A published snapshot of these runs can hold the effects deleted below, and is then rejected.
-- A newer version makes the startup backfill publish the run again without them.
UPDATE runs SET snapshot_version = snapshot_version + 1
  WHERE sync_mode = 'owned' AND id IN (SELECT run_id FROM run_effects
    WHERE kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency'));

-- Clean data the current code still reads. The run_effects CHECK keeps the retired kinds.
DELETE FROM run_effects
  WHERE kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency');
UPDATE repository_rows SET payload = json_remove(payload, '$.taskId') WHERE source = 'work_items';
UPDATE repository_issue_updates SET result_json = json_remove(result_json, '$.issue.taskId') WHERE result_json IS NOT NULL;

-- Give unfinished brainstorm rounds from before checkpoints the checkpoint they lack. An empty
-- digest matches no repository context, so recovery asks the owner to review it again. A round
-- that holds guidance was replaced by it, so only a new round can follow.
INSERT INTO issue_brainstorm_rounds (board_id, round, guidance_sequence, base_version, context_digest, stage)
  SELECT b.id, b.round, b.guidance_sequence, b.version, '', 'propose' FROM issue_brainstorms b
  WHERE b.state IN ('paused', 'discussing', 'archived') AND b.round > 0
    AND NOT EXISTS (SELECT 1 FROM issue_brainstorm_rounds r WHERE r.board_id = b.id AND r.round = b.round)
    AND NOT EXISTS (SELECT 1 FROM issue_brainstorm_versions v WHERE v.board_id = b.id AND v.round = b.round)
    AND NOT EXISTS (SELECT 1 FROM issue_brainstorm_posts p
      WHERE p.board_id = b.id AND p.round = b.round AND p.kind = 'guidance');
INSERT INTO issue_brainstorm_steps (board_id, round, stage, peer, status, post_sequence)
  SELECT r.board_id, r.round, 'propose', p.peer, 'submitted', max(p.sequence)
  FROM issue_brainstorm_rounds r JOIN issue_brainstorms b ON b.id = r.board_id
  JOIN issue_brainstorm_posts p ON p.board_id = r.board_id AND p.round = r.round
  WHERE r.context_digest = '' AND p.kind = 'proposal' AND p.sequence > r.guidance_sequence
    AND p.peer <= json_array_length(b.roster)
  GROUP BY r.board_id, r.round, p.peer;
UPDATE issue_brainstorm_rounds AS r SET stage = 'verdict' WHERE context_digest = ''
  AND (SELECT count(*) FROM issue_brainstorm_steps s WHERE s.board_id = r.board_id AND s.round = r.round)
    = (SELECT json_array_length(b.roster) FROM issue_brainstorms b WHERE b.id = r.board_id);

-- Create the portal identity that each claim stood for, with a random UUID like the application's.
-- An existing portal identity keeps its user.
INSERT INTO identities (id, user_id, provider, issuer, subject, display_name, avatar_url, login)
  SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
      || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
    i.user_id, i.provider, 'portal:' || i.issuer, i.subject, i.display_name, i.avatar_url, i.login
  FROM legacy_portal_claims c JOIN identities i ON i.id = c.identity_id WHERE i.provider = 'github'
  ON CONFLICT (provider, issuer, subject) DO NOTHING;

-- Drop retired tables, children first.
DROP TABLE task_start_options;
DROP TABLE task_starts;
DROP TABLE task_observations;
DROP TABLE task_controls;
DROP TABLE task_sdk_usage;
DROP TABLE tasks;
DROP TABLE run_local_session_events;
DROP TABLE legacy_portal_claims;
