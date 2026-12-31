ALTER TABLE repository_information_scope ADD COLUMN format TEXT CHECK (length(format) BETWEEN 1 AND 32);

-- A v64 processing change may have disabled a format that its approval digest cannot identify.
DELETE FROM repository_information_scope
WHERE format IS NULL AND (connection_id, generation, repository_key) IN (
  SELECT connection_id, generation, repository_key
  FROM repository_information_configuration
  WHERE processing_revision IS NOT NULL
);
