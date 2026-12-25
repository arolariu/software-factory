CREATE INDEX repository_issue_updates_pending ON repository_issue_updates(requester_id,connection_id,work_item_key,request_hash)
  WHERE state IN ('in_flight','uncertain');
