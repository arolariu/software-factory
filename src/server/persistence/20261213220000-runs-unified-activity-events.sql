ALTER TABLE runs ADD COLUMN activity_finalized_at INTEGER;

CREATE TABLE run_activity_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  session_row_id TEXT,
  runtime_source TEXT NOT NULL CHECK (runtime_source IN (
    'factory_managed', 'byoc', 'github_managed', 'engine'
  )),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 256),
  source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 256),
  parent_event_id TEXT CHECK (parent_event_id IS NULL OR length(parent_event_id) <= 256),
  sdk_type TEXT NOT NULL CHECK (length(sdk_type) BETWEEN 1 AND 128),
  category TEXT NOT NULL CHECK (category IN (
    'lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning',
    'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other'
  )),
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
  status TEXT NOT NULL CHECK (status IN (
    'running', 'succeeded', 'failed', 'denied', 'cancelled', 'info'
  )),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) <= 16384),
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE INDEX run_activity_events_by_run
  ON run_activity_events(run_id, seq);
CREATE INDEX run_activity_events_by_run_level
  ON run_activity_events(run_id, level, seq);
CREATE INDEX run_activity_events_by_session
  ON run_activity_events(run_id, session_row_id, seq);
CREATE UNIQUE INDEX run_activity_events_dedup
  ON run_activity_events(run_id, source_version)
  WHERE source_version IS NOT NULL;
CREATE INDEX run_activity_events_prune
  ON run_activity_events(run_id, level)
  WHERE level >= 4;
CREATE INDEX runs_pending_activity_finalization
  ON runs(updated_at)
  WHERE activity_finalized_at IS NULL
    AND state IN ('completed', 'rejected', 'stopped', 'failed');

INSERT OR IGNORE INTO run_activity_events (
  run_id, piece_id, session_row_id, runtime_source, event_id, source_version,
  parent_event_id, sdk_type, category, level, status, title, payload_json, occurred_at
)
SELECT
  run_id, piece_id, session_row_id, runtime_source, event_id, source_version,
  parent_event_id, sdk_type, category, level, status, title, payload_json, occurred_at
FROM (
  SELECT
    e.run_id AS run_id,
    s.piece_id AS piece_id,
    e.session_row_id AS session_row_id,
    'factory_managed' AS runtime_source,
    CASE
      WHEN e.kind IN ('tool_start', 'tool_result')
        AND typeof(json_extract(e.payload_json, '$.toolCallId')) = 'text'
        AND length(json_extract(e.payload_json, '$.toolCallId')) > 0
        THEN 'tool:' || substr(json_extract(e.payload_json, '$.toolCallId'), 1, 250)
      ELSE 'legacy-console:' || e.seq
    END AS event_id,
    'legacy-console:' || e.seq AS source_version,
    NULL AS parent_event_id,
    CASE e.kind
      WHEN 'tool_start' THEN 'tool.execution_start'
      WHEN 'tool_result' THEN 'tool.execution_complete'
      WHEN 'error' THEN 'session.error'
      WHEN 'retry' THEN 'supervisor.retry'
      WHEN 'truncated' THEN 'supervisor.events_capped'
      WHEN 'usage' THEN 'supervisor.usage'
      WHEN 'permission' THEN 'permission.completed'
      WHEN 'assistant_message' THEN 'assistant.message'
      WHEN 'prompt' THEN 'user.message'
      ELSE 'supervisor.status'
    END AS sdk_type,
    CASE e.kind
      WHEN 'tool_start' THEN 'tool'
      WHEN 'tool_result' THEN 'tool'
      WHEN 'error' THEN 'error'
      WHEN 'usage' THEN 'usage'
      WHEN 'permission' THEN 'permission'
      WHEN 'assistant_message' THEN 'message'
      WHEN 'prompt' THEN 'message'
      ELSE 'lifecycle'
    END AS category,
    CASE e.kind
      WHEN 'error' THEN 1
      WHEN 'retry' THEN 2
      WHEN 'truncated' THEN 2
      WHEN 'usage' THEN 4
      WHEN 'tool_result' THEN
        CASE WHEN json_extract(e.payload_json, '$.success') = 0 THEN 1 ELSE 3 END
      WHEN 'permission' THEN
        CASE WHEN json_extract(e.payload_json, '$.decision') IN ('reject', 'deny', 'denied', 'rejected') THEN 1 ELSE 3 END
      ELSE 3
    END AS level,
    CASE e.kind
      WHEN 'error' THEN 'failed'
      WHEN 'tool_start' THEN 'running'
      WHEN 'tool_result' THEN
        CASE WHEN json_extract(e.payload_json, '$.success') = 0 THEN 'failed' ELSE 'succeeded' END
      WHEN 'permission' THEN
        CASE WHEN json_extract(e.payload_json, '$.decision') IN ('reject', 'deny', 'denied', 'rejected') THEN 'denied' ELSE 'succeeded' END
      ELSE 'info'
    END AS status,
    substr(
      CASE
        WHEN typeof(json_extract(e.payload_json, '$.summary')) = 'text'
          AND length(json_extract(e.payload_json, '$.summary')) > 0
          THEN json_extract(e.payload_json, '$.summary')
        WHEN typeof(json_extract(e.payload_json, '$.text')) = 'text'
          AND length(json_extract(e.payload_json, '$.text')) > 0
          THEN json_extract(e.payload_json, '$.text')
        WHEN typeof(json_extract(e.payload_json, '$.toolName')) = 'text'
          AND length(json_extract(e.payload_json, '$.toolName')) > 0
          THEN e.kind || ': ' || json_extract(e.payload_json, '$.toolName')
        ELSE e.kind
      END,
      1,
      300
    ) AS title,
    e.payload_json AS payload_json,
    e.occurred_at AS occurred_at,
    0 AS source_rank,
    e.seq AS source_id
  FROM run_local_session_events e
  LEFT JOIN run_sessions s ON s.id = e.session_row_id AND s.run_id = e.run_id

  UNION ALL

  SELECT
    a.run_id AS run_id,
    a.piece_id AS piece_id,
    NULL AS session_row_id,
    'engine' AS runtime_source,
    'legacy-activity:' || a.id AS event_id,
    'legacy-activity:' || a.id AS source_version,
    NULL AS parent_event_id,
    CASE WHEN a.kind = 'state' THEN 'engine.state_changed' ELSE 'engine.' || a.kind END AS sdk_type,
    'lifecycle' AS category,
    3 AS level,
    'info' AS status,
    a.label AS title,
    json_object('kind', a.kind, 'label', a.label) AS payload_json,
    a.occurred_at AS occurred_at,
    1 AS source_rank,
    a.id AS source_id
  FROM run_activity a
)
ORDER BY occurred_at ASC, source_rank ASC, source_id ASC;

UPDATE runs
SET activity_finalized_at = updated_at
WHERE state IN ('completed', 'rejected', 'stopped', 'failed')
  AND activity_finalized_at IS NULL;
