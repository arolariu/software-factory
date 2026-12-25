import { describe, expect, it } from 'vitest';
import { MAX_AGENT_MD_BYTES } from './constants.js';
import {
  AGENT_GIT_BRANCH,
  AgentInvalid,
  agentGitPath,
  parseAgentMd,
  renameAgentMd,
  serializeAgentMd,
} from './format.js';

const validMd = `---
name: security-auditor
description: Reviews auth flows and vault writes.
phase: review
model: factory-default
skills:
  - threat-model
  - vault-audit
tools:
  - github.pull_read
---

# Security Auditor

Check every auth boundary.
`;

describe('agent-format', () => {
  it('parses a valid .agent.md document and normalizes factory-default model to null', () => {
    const parsed = parseAgentMd(validMd);
    expect(parsed.name).toBe('security-auditor');
    expect(parsed.description).toBe('Reviews auth flows and vault writes.');
    expect(parsed.phase).toBe('review');
    expect(parsed.model).toBeNull();
    expect(parsed.skills).toEqual(['threat-model', 'vault-audit']);
    expect(parsed.tools).toEqual(['github.pull_read']);
    expect(parsed.body).toContain('# Security Auditor');
    expect(parsed.hiddenCharacters).toBe(0);
  });

  it('defaults omitted phase to general and supports explicit model overrides and inherit', () => {
    const withModel = parseAgentMd('---\nname: ui-helper\ndescription: Helps with UI.\nmodel: claude-sonnet-4.6\n---\nBody');
    expect(withModel.phase).toBe('general');
    expect(withModel.model).toBe('claude-sonnet-4.6');
    expect(withModel.skills).toEqual([]);
    expect(withModel.tools).toEqual([]);

    const inherited = parseAgentMd('---\nname: ui-helper\ndescription: Helps with UI.\nmodel: inherit\n---\nBody');
    expect(inherited.model).toBeNull();
  });

  it('deduplicates skills and tools case-insensitively and counts hidden characters', () => {
    const parsed = parseAgentMd(
      '\uFEFF---\nname: clean-bot\ndescription: Checks\u200B text.\nphase: planning\nskills: [Alpha, alpha, Beta]\ntools: [read_file, READ_FILE]\n---\nBody\u200D',
    );
    expect(parsed.skills).toEqual(['Alpha', 'Beta']);
    expect(parsed.tools).toEqual(['read_file']);
    expect(parsed.hiddenCharacters).toBe(2);
  });

  it('rejects malformed frontmatter, YAML aliases, bad fields, control characters, and oversize files', () => {
    const fail = (source: string) => {
      try {
        parseAgentMd(source);
        return [];
      } catch (error) {
        expect(error).toBeInstanceOf(AgentInvalid);
        return (error as AgentInvalid).fields;
      }
    };

    expect(fail('no frontmatter')).toEqual([{ field: 'agentMd', code: 'FRONTMATTER_MISSING' }]);
    expect(fail('---\nname: bad\n---\n\u0007bell')).toEqual([{ field: 'agentMd', code: 'TEXT_INVALID' }]);
    expect(fail(`---\nname: big\ndescription: ok\n---\n${'x'.repeat(MAX_AGENT_MD_BYTES + 1)}`)).toEqual([
      { field: 'agentMd', code: 'FILE_TOO_LARGE' },
    ]);
    expect(fail('---\nbase: &a hi\nname: *a\ndescription: ok\n---\n')).toEqual([
      { field: 'agentMd', code: 'FRONTMATTER_INVALID' },
    ]);
    expect(fail('---\n- just-a-list\n---\n')).toEqual([{ field: 'agentMd', code: 'FRONTMATTER_INVALID' }]);
    expect(fail('---\nname: Bad_Name\ndescription: ""\nphase: unknown\nmodel: 42\nskills: nope\ntools: [bad tool!]\n---\n')).toEqual([
      { field: 'name', code: 'NAME_INVALID' },
      { field: 'description', code: 'DESCRIPTION_INVALID' },
      { field: 'phase', code: 'PHASE_INVALID' },
      { field: 'model', code: 'MODEL_INVALID' },
      { field: 'skills', code: 'SKILLS_INVALID' },
      { field: 'tools', code: 'TOOLS_INVALID' },
    ]);
    expect(fail('---\nname: ok-name\ndescription: ok\nmodel: "bad model with spaces"\n---\n')).toEqual([
      { field: 'model', code: 'MODEL_INVALID' },
    ]);
  });

  it('serializes and round-trips structured agent fields cleanly', () => {
    const text = serializeAgentMd({
      name: 'migration-planner',
      description: 'Plans forward-only SQLite migrations.',
      phase: 'planning',
      model: null,
      skills: ['sqlite-migrations'],
      tools: ['read_file'],
      body: '# Migration Planner\n\nNever edit merged migrations.\n',
    });
    const parsed = parseAgentMd(text);
    expect(parsed.frontmatter).toEqual({
      name: 'migration-planner',
      description: 'Plans forward-only SQLite migrations.',
      phase: 'planning',
      model: null,
      skills: ['sqlite-migrations'],
      tools: ['read_file'],
    });
    expect(parsed.body).toContain('# Migration Planner');

    const minimal = serializeAgentMd({
      name: 'minimal',
      description: 'Minimal agent.',
      phase: 'general',
      body: '',
    });
    expect(parseAgentMd(minimal).body).toBe('');
  });

  it('renames an agent while preserving its body and fields', () => {
    const renamed = renameAgentMd(validMd, 'security-auditor-v2');
    const parsed = parseAgentMd(renamed);
    expect(parsed.name).toBe('security-auditor-v2');
    expect(parsed.phase).toBe('review');
    expect(parsed.skills).toEqual(['threat-model', 'vault-audit']);
    expect(parsed.body).toContain('Check every auth boundary.');
  });

  it('computes canonical git paths for built-in and custom agents', () => {
    expect(AGENT_GIT_BRANCH).toBe('software-factory/agents');
    expect(agentGitPath('planner', 'builtin')).toBe('agents/defaults/planner.agent.md');
    expect(agentGitPath('security-auditor', 'owner')).toBe('agents/security-auditor.agent.md');
  });
});
