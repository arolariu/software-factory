ALTER TABLE repository_information_scope ADD COLUMN format TEXT CHECK (length(format) BETWEEN 1 AND 32);
