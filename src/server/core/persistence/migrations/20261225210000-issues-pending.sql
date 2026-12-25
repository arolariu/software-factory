CREATE INDEX repository_issue_updates_pending ON repository_issue_updates(requester_id,connection_id,work_item_key,request_hash)
  WHERE state IN ('in_flight','uncertain');

CREATE TABLE issue_creation_aliases (
  requester_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL REFERENCES repository_issue_updates(id) ON DELETE CASCADE,
  PRIMARY KEY (requester_id, request_id)
) STRICT;
