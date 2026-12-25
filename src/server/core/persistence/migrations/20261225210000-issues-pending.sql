ALTER TABLE repository_issue_updates ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 1 CHECK (dispatched IN (0,1));

CREATE INDEX repository_issue_updates_pending ON repository_issue_updates(requester_id,connection_id,work_item_key,request_hash)
  WHERE state <> 'confirmed';

CREATE TABLE issue_creation_aliases (
  requester_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL REFERENCES repository_issue_updates(id) ON DELETE CASCADE,
  PRIMARY KEY (requester_id, request_id)
) STRICT;
