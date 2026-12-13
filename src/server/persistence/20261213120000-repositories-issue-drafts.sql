CREATE UNIQUE INDEX repo_connections_owner
  ON repo_connections(id, user_id);

CREATE TABLE issue_composer_drafts (
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) <= 256),
  body TEXT NOT NULL CHECK (length(body) <= 65536),
  labels_json TEXT NOT NULL CHECK (
    length(labels_json) <= 8192
    AND json_valid(labels_json)
    AND json_type(labels_json) = 'array'
    AND json_array_length(labels_json) <= 20
  ),
  prompt TEXT CHECK (prompt IS NULL OR length(prompt) <= 4000),
  attachment_batch_id TEXT CHECK (
    attachment_batch_id IS NULL OR length(attachment_batch_id) BETWEEN 1 AND 128
  ),
  attachment_receipt_ids_json TEXT NOT NULL CHECK (
    length(attachment_receipt_ids_json) <= 2048
    AND json_valid(attachment_receipt_ids_json)
    AND json_type(attachment_receipt_ids_json) = 'array'
    AND json_array_length(attachment_receipt_ids_json) <= 10
  ),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (user_id, connection_id),
  FOREIGN KEY (connection_id, user_id)
    REFERENCES repo_connections(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, connection_id, attachment_batch_id)
    REFERENCES attachment_batches(user_id, connection_id, batch_id) ON DELETE CASCADE,
  CHECK (
    attachment_batch_id IS NOT NULL
    OR json_array_length(attachment_receipt_ids_json) = 0
  )
) STRICT;
