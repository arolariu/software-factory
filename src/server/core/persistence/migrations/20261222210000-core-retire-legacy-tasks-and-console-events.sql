-- Refuse before changing anything. Later builds cannot reconcile these kinds, so a write
-- with an unknown outcome would be lost.
CREATE TEMP TABLE retired_effect_checks (
  ok INTEGER CONSTRAINT "Upgrade blocked: reconcile multi-PR writes with the previous version" CHECK (ok)
);
INSERT INTO retired_effect_checks SELECT NOT EXISTS (SELECT 1 FROM run_effects
  WHERE kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency')
    AND state IN ('reserved', 'in_flight', 'uncertain'));
DROP TABLE retired_effect_checks;

-- Clean data the current code still reads. The run_effects CHECK keeps the retired kinds.
DELETE FROM run_effects
  WHERE kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency');
UPDATE repository_rows SET payload = json_remove(payload, '$.taskId') WHERE source = 'work_items';
UPDATE repository_issue_updates SET result_json = json_remove(result_json, '$.issue.taskId') WHERE result_json IS NOT NULL;

-- Drop retired tables, children first.
DROP TABLE task_start_options;
DROP TABLE task_starts;
DROP TABLE task_observations;
DROP TABLE task_controls;
DROP TABLE task_sdk_usage;
DROP TABLE tasks;
DROP TABLE run_local_session_events;
