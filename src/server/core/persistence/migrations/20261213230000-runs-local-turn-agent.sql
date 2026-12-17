ALTER TABLE run_local_turns ADD COLUMN agent_package TEXT
  CHECK (agent_package IS NULL OR length(agent_package) BETWEEN 1 AND 64);
ALTER TABLE run_local_turns ADD COLUMN agent_name TEXT
  CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 64);
ALTER TABLE run_local_turns ADD COLUMN agent_skills_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(agent_skills_json) AND length(agent_skills_json) <= 4096);
ALTER TABLE run_local_turns ADD COLUMN agent_scripts_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(agent_scripts_json) AND length(agent_scripts_json) <= 4096);
