import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  AddAgentVersion,
  AgentListQuery,
  AgentPage,
  AgentSaved,
  AgentVersionContent,
  CreateAgent,
  DuplicateAgent,
  GenerateAgent,
  GeneratedAgent,
} from './schemas.js';

const at = '1970-01-01T00:00:01.000Z';

describe('agents shared schemas', () => {
  it('validates agent rows, pages, version content, and refuses unknown phases or extra fields', () => {
    const agentRow = {
      id: 'agent-1',
      name: 'planner',
      origin: 'builtin',
      phase: 'planning',
      model: null,
      skills: ['factory-planner'],
      tools: ['get_run_context'],
      latestVersion: 1,
      description: 'Plans a run.',
      sourceAgent: null,
      sourceRelease: 'dev',
      hiddenCharacters: 0,
      gitBranch: 'software-factory/agents',
      gitPath: 'agents/defaults/planner.agent.md',
      gitCommitSha: 'a'.repeat(40),
      updatedAt: at,
    };
    const agentVersion = {
      version: 1,
      contentHash: 'b'.repeat(64),
      author: 'release',
      note: null,
      createdAt: at,
      sourceRelease: 'dev',
      hiddenCharacters: 0,
      gitBranch: 'software-factory/agents',
      gitCommitSha: 'a'.repeat(40),
    };
    const agentSaved = { detail: { agent: agentRow, versions: [agentVersion] }, version: 1, created: true };

    expect(Value.Check(AgentSaved, agentSaved)).toBe(true);
    expect(Value.Check(AgentSaved, { ...agentSaved, extra: true })).toBe(false);
    expect(Value.Check(AgentPage, { items: [agentRow], nextCursor: null })).toBe(true);
    expect(Value.Check(AgentPage, { items: [{ ...agentRow, phase: 'unknown' }], nextCursor: null })).toBe(false);
    expect(
      Value.Check(AgentVersionContent, {
        version: 1,
        agentMd: '---\nname: planner\n---\nBody',
        frontmatter: { name: 'planner', description: 'Plans a run.', phase: 'planning', model: null, skills: [], tools: [] },
        body: 'Body',
        gitBranch: 'software-factory/agents',
        gitPath: 'agents/defaults/planner.agent.md',
        gitCommitSha: null,
      }),
    ).toBe(true);
  });

  it('validates mutation, pagination, and AI generation schemas', () => {
    expect(Value.Check(AgentListQuery, { cursor: 'abc', limit: '25' })).toBe(true);
    expect(Value.Check(AgentListQuery, { limit: '0' })).toBe(false);
    expect(Value.Check(CreateAgent, { agentMd: '---\nname: custom\n---\n', note: 'v1' })).toBe(true);
    expect(Value.Check(CreateAgent, { agentMd: '' })).toBe(false);
    expect(Value.Check(CreateAgent, { agentMd: 'x', note: 'a\u0000b' })).toBe(false);
    expect(Value.Check(AddAgentVersion, { baseVersion: 1, agentMd: '---\nname: custom\n---\n' })).toBe(true);
    expect(Value.Check(AddAgentVersion, { baseVersion: 0, agentMd: 'x' })).toBe(false);
    expect(Value.Check(DuplicateAgent, { name: 'my-planner' })).toBe(true);
    expect(Value.Check(DuplicateAgent, { name: 'Bad Name' })).toBe(false);
    expect(Value.Check(GenerateAgent, { description: 'Create a security reviewer' })).toBe(true);
    expect(Value.Check(GenerateAgent, { description: '   ' })).toBe(false);
    expect(Value.Check(GenerateAgent, { description: 'x'.repeat(8_001) })).toBe(false);
    expect(Value.Check(GeneratedAgent, { agentMd: '---\nname: x\n---\n' })).toBe(true);
    expect(Value.Check(GeneratedAgent, { agentMd: '' })).toBe(false);
  });
});
