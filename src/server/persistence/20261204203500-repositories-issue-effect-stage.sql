ALTER TABLE repository_issue_effects ADD COLUMN stage TEXT NOT NULL DEFAULT 'none'
  CHECK (stage IN ('none', 'duplicate_comment_confirmed'));
