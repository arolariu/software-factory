ALTER TABLE management_settings ADD COLUMN visual_evidence_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (visual_evidence_enabled IN (0, 1));
