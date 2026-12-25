import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import {
  classifyJobPath,
  containsForbiddenSecret,
  JOB_DRAFT_BODY_MAX_BYTES,
  JOB_INSTRUCTIONS_MAX_BYTES,
  JOB_MAX_DRAFTS_PER_RUN,
  JOB_REPORT_MAX_BYTES,
  JOB_RUN_YAML_MAX_BYTES,
  JOB_YAML_MAX_BYTES,
  jobIdPattern,
  parseJobRunYaml,
  parseJobVersionYaml,
  parseJobYaml,
  redactForbiddenSecrets,
  runKeyPattern,
  serializeJobRunYaml,
  serializeJobVersionYaml,
  serializeJobYaml,
  validateJobArtifactFile,
  validateJobTreeIntegrity,
  type JobArtifactDocument,
  type JobRunYamlDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from './yaml-schema.js';

function makeJobDoc(overrides: Partial<JobYamlDocument> = {}): JobYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job',
    id: 'nightly-ci-triage',
    name: 'nightly-ci-triage',
    description: 'Cluster failed default-branch workflows from the past 24 hours.',
    status: 'active',
    currentVersion: 2,
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-10T09:15:00.000Z',
    deletedAt: null,
    contract: {
      cron: '30 7 * * 1-5',
      timezone: 'Europe/Bucharest',
      targetBranch: 'main',
      model: 'claude-sonnet-4.5',
      reasoningEffort: 'medium',
      runtime: 'factory_managed',
      skills: [],
      mcpServers: [],
      outputPolicy: 'draft_issues',
    },
    ...overrides,
  };
}

function makeVersionDoc(overrides: Partial<JobVersionYamlDocument> = {}): JobVersionYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-version',
    jobId: 'nightly-ci-triage',
    version: 1,
    savedAt: '2026-12-10T08:00:00.000Z',
    note: 'Initial version',
    contractSnapshot: makeJobDoc().contract,
    instructions: '# Nightly CI Triage\n\nInspect recent failed workflow runs.',
    ...overrides,
  };
}

function makeRunDoc(overrides: Partial<JobRunYamlDocument> = {}): JobRunYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-run',
    jobId: 'nightly-ci-triage',
    runKey: 'sched-20261210T0730Z',
    runNumber: 4,
    trigger: 'schedule',
    scheduledSlot: '2026-12-10T07:30:00.000Z',
    version: 2,
    claimedByInstanceId: 'inst-7f4c9a12',
    leaseExpiresAt: '2026-12-10T08:15:00.000Z',
    startedAt: '2026-12-10T07:30:04.000Z',
    finishedAt: '2026-12-10T07:31:22.000Z',
    durationSec: 78,
    runtime: 'factory_managed',
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'medium',
    outputPolicy: 'draft_issues',
    credits: 1.4,
    outcome: 'needs_decision',
    summary: 'Found 2 distinct test failure clusters on main; staged 1 draft issue.',
    errorDetail: null,
    externalRef: {
      issueNumber: 42,
      issueUrl: 'https://github.com/org/repo/issues/42',
      taskId: 'task-123',
      taskUrl: 'https://github.com/org/repo/tasks/task-123',
      pullNumber: 43,
      pullUrl: 'https://github.com/org/repo/pull/43',
    },
    inputSnapshot: {
      targetBranch: 'main',
      instructionsDigest: 'e3b0c44298fc1c14',
      contextSummary: '12 open PRs, 18 open issues, 4 failed workflow runs',
      contextDigest: '9b1a7c44298fc1c1',
    },
    output: {
      reportMarkdown: '## Findings\n\nFlaky timeout in auth token refresh test.',
      truncated: false,
    },
    drafts: [
      {
        id: 'draft-1',
        kind: 'issue',
        title: 'Fix flaky timeout in auth token refresh test',
        summary: 'Fails intermittently on main since commit abc1234.',
        body: '## Summary\n\nRepro steps.',
        labels: ['bug', 'ci'],
        status: 'pending',
        publishedAt: null,
        publishedUrl: null,
        publishedNumber: null,
      },
    ],
    ...overrides,
  };
}

describe('jobs slice YAML schemas and integrity validators', () => {
  it('exports byte limits and identifier patterns', () => {
    expect(JOB_YAML_MAX_BYTES).toBe(65_536);
    expect(JOB_RUN_YAML_MAX_BYTES).toBe(131_072);
    expect(JOB_INSTRUCTIONS_MAX_BYTES).toBe(49_152);
    expect(JOB_REPORT_MAX_BYTES).toBe(49_152);
    expect(JOB_DRAFT_BODY_MAX_BYTES).toBe(16_384);
    expect(JOB_MAX_DRAFTS_PER_RUN).toBe(10);
    expect(new RegExp(jobIdPattern).test('nightly-ci')).toBe(true);
    expect(new RegExp(runKeyPattern).test('sched-20261210T0730Z')).toBe(true);
  });

  it.each(['15/20 7 * * *', '*/90 9 * * *', '0 9 1 * +MON'])('preserves the original schedule %s in immutable versions', (cron) => {
    const contract = { ...makeJobDoc().contract, cron };
    expect(parseJobYaml(serializeJobYaml(makeJobDoc({ contract }))).contract.cron).toBe(cron);
    const version = makeVersionDoc({ contractSnapshot: contract });
    expect(parseJobVersionYaml(serializeJobVersionYaml(version)).contractSnapshot.cron).toBe(cron);
  });

  it('round-trips job.yaml, versions/v1.yaml, and runs/<run-key>.yaml cleanly', () => {
    const job = makeJobDoc();
    const jobBytes = serializeJobYaml(job);
    expect(parseJobYaml(jobBytes)).toEqual(job);
    expect(validateJobArtifactFile('jobs/nightly-ci-triage/job.yaml', jobBytes)).toEqual({ valid: true });

    const version = makeVersionDoc();
    const versionBytes = serializeJobVersionYaml(version);
    expect(parseJobVersionYaml(versionBytes)).toEqual(version);
    expect(validateJobArtifactFile('jobs/nightly-ci-triage/versions/v1.yaml', versionBytes)).toEqual({ valid: true });

    const run = makeRunDoc();
    const runBytes = serializeJobRunYaml(run);
    expect(parseJobRunYaml(runBytes)).toEqual(run);
    expect(validateJobArtifactFile('jobs/nightly-ci-triage/runs/sched-20261210T0730Z.yaml', runBytes)).toEqual({ valid: true });

    const deletedJob = makeJobDoc({
      status: 'deleted',
      deletedAt: '2026-12-10T10:00:00.000Z',
      contract: {
        ...makeJobDoc().contract,
        runtime: 'github_managed',
        outputPolicy: 'draft_pr',
      },
    });
    expect(parseJobYaml(serializeJobYaml(deletedJob))).toEqual(deletedJob);
  });

  it('classifies valid job artifact paths and rejects traversal, bad slugs, and unknown files', () => {
    expect(classifyJobPath('jobs/nightly-ci/job.yaml')).toEqual({ kind: 'job', jobId: 'nightly-ci' });
    expect(classifyJobPath('jobs/nightly-ci/versions/v1.yaml')).toEqual({ kind: 'version', jobId: 'nightly-ci', version: 1 });
    expect(classifyJobPath('jobs/nightly-ci/runs/sched-20261210T0730Z.yaml')).toEqual({
      kind: 'run',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
    });
    expect(classifyJobPath('jobs/nightly-ci/runs/manual-20261210T101522Z-a1b2c3.yaml')).toEqual({
      kind: 'run',
      jobId: 'nightly-ci',
      runKey: 'manual-20261210T101522Z-a1b2c3',
    });

    for (const invalidPath of [
      'jobs/../x.yaml',
      'jobs/nightly-ci/extra.yaml',
      'jobs/nightly-ci/versions/v0.yaml',
      'jobs/nightly-ci/versions/v01.yaml',
      'jobs/Bad_Slug/job.yaml',
      'jobs/nightly-ci/runs/bad-key.yaml',
      'attachments/file.png',
      'jobs\\nightly-ci\\job.yaml',
      'jobs/nightly-ci/job.yaml\u0000',
    ]) {
      expect(classifyJobPath(invalidPath)).toBeNull();
    }
  });

  it('rejects YAML anchors/aliases, custom tags, duplicate keys, and invalid UTF-8', () => {
    const anchorAlias = Buffer.from('a: &x [1, 2]\nb: *x\n', 'utf8');
    expect(() => parseJobYaml(anchorAlias)).toThrow(/anchor|alias/i);

    const anchorOnly = Buffer.from('a: &x 1\n', 'utf8');
    expect(() => parseJobYaml(anchorOnly)).toThrow(/anchor|alias/i);

    const customTag = Buffer.from('a: !!js/function "function(){}"\n', 'utf8');
    expect(() => parseJobYaml(customTag)).toThrow(/tag|warning/i);

    const duplicateKey = Buffer.from('schemaVersion: 1\nschemaVersion: 1\n', 'utf8');
    expect(() => parseJobYaml(duplicateKey)).toThrow();

    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
    expect(() => parseJobYaml(invalidUtf8)).toThrow();

    expect(() => parseJobYaml(Buffer.alloc(0))).toThrow();
  });

  it('enforces raw byte size caps before YAML parsing and content byte caps', () => {
    const oversizedJob = Buffer.alloc(JOB_YAML_MAX_BYTES + 1, 0x61);
    expect(() => parseJobYaml(oversizedJob)).toThrow(/size|bytes/i);
    expect(() => parseJobVersionYaml(oversizedJob)).toThrow(/size|bytes/i);

    const oversizedRun = Buffer.alloc(JOB_RUN_YAML_MAX_BYTES + 1, 0x61);
    expect(() => parseJobRunYaml(oversizedRun)).toThrow(/size|bytes/i);

    expect(() =>
      serializeJobVersionYaml(makeVersionDoc({ instructions: 'a'.repeat(JOB_INSTRUCTIONS_MAX_BYTES + 1) })),
    ).toThrow(/instructions/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          output: { reportMarkdown: 'a'.repeat(JOB_REPORT_MAX_BYTES + 1), truncated: false },
        }),
      ),
    ).toThrow(/report/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              body: 'a'.repeat(JOB_DRAFT_BODY_MAX_BYTES + 1),
            },
          ],
        }),
      ),
    ).toThrow(/draft/i);

    const hugeDrafts = Array.from({ length: 9 }, (_, index) => ({
      ...makeRunDoc().drafts[0]!,
      id: `draft-${index + 1}`,
      body: 'a'.repeat(JOB_DRAFT_BODY_MAX_BYTES),
    }));
    expect(() => serializeJobRunYaml(makeRunDoc({ drafts: hugeDrafts }))).toThrow(/exceeds maximum/i);
  });

  it('rejects nonempty skills/mcpServers, invalid cron/timezone, deletedAt/trigger mismatches, and unknown fields', () => {
    const withSkills = makeJobDoc({
      contract: { ...makeJobDoc().contract, runtime: 'factory_managed', skills: ['review'] },
    });
    expect(() => serializeJobYaml(withSkills)).toThrow(/schema/i);

    const withMcp = makeJobDoc({
      contract: { ...makeJobDoc().contract, runtime: 'github_managed', mcpServers: ['linear'] },
    });
    expect(() => serializeJobYaml(withMcp)).toThrow(/schema/i);

    const badCron = makeJobDoc({
      contract: { ...makeJobDoc().contract, cron: '99 99 * * *' },
    });
    expect(() => serializeJobYaml(badCron)).toThrow(/cron/i);

    const badTz = makeJobDoc({
      contract: { ...makeJobDoc().contract, timezone: 'Mars/Olympus' },
    });
    expect(() => serializeJobYaml(badTz)).toThrow(/timezone/i);

    const deletedWithoutAt = makeJobDoc({ status: 'deleted', deletedAt: null });
    expect(() => serializeJobYaml(deletedWithoutAt)).toThrow(/deletedAt/i);

    const activeWithDeletedAt = makeJobDoc({ status: 'active', deletedAt: '2026-12-10T10:00:00.000Z' });
    expect(() => serializeJobYaml(activeWithDeletedAt)).toThrow(/deletedAt/i);

    const extraFieldYaml = Buffer.from(`${serializeJobYaml(makeJobDoc()).toString('utf8')}extraField: nope\n`, 'utf8');
    expect(() => parseJobYaml(extraFieldYaml)).toThrow();
    expect(() => parseJobVersionYaml(Buffer.from('schemaVersion: 1\n', 'utf8'))).toThrow(/version/i);
    expect(() => parseJobRunYaml(Buffer.from('schemaVersion: 1\n', 'utf8'))).toThrow(/run/i);

    expect(() => serializeJobRunYaml(makeRunDoc({ trigger: 'schedule', scheduledSlot: null }))).toThrow(/scheduledSlot/i);
    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          trigger: 'manual',
          runKey: 'manual-20261210T101522Z-a1b2c3',
          scheduledSlot: '2026-12-10T10:15:00.000Z',
        }),
      ),
    ).toThrow(/scheduledSlot/i);

    const validManualRun = makeRunDoc({
      trigger: 'manual',
      runKey: 'manual-20261210T101522Z-a1b2c3',
      scheduledSlot: null,
      output: null,
      drafts: [],
    });
    expect(parseJobRunYaml(serializeJobRunYaml(validManualRun))).toEqual(validManualRun);
  });

  const leapSecond = '2026-12-31T23:59:60Z';
  const draft = makeRunDoc().drafts[0]!;
  const published = { ...draft, status: 'published' as const, publishedUrl: 'https://github.com/org/repo/issues/1', publishedNumber: 1 };
  it.each([
    ['createdAt of a job', () => serializeJobYaml(makeJobDoc({ createdAt: leapSecond }))],
    ['updatedAt of a job', () => serializeJobYaml(makeJobDoc({ updatedAt: leapSecond }))],
    ['deletedAt of a job', () => serializeJobYaml(makeJobDoc({ status: 'deleted', deletedAt: leapSecond }))],
    ['savedAt of a version', () => serializeJobVersionYaml(makeVersionDoc({ savedAt: leapSecond }))],
    ['scheduledSlot of a run', () => serializeJobRunYaml(makeRunDoc({ scheduledSlot: leapSecond }))],
    ['leaseExpiresAt of a run', () => serializeJobRunYaml(makeRunDoc({ leaseExpiresAt: leapSecond }))],
    ['startedAt of a run', () => serializeJobRunYaml(makeRunDoc({ startedAt: leapSecond }))],
    ['finishedAt of a run', () => serializeJobRunYaml(makeRunDoc({ finishedAt: leapSecond }))],
    ['publishedAt of a draft', () => serializeJobRunYaml(makeRunDoc({ drafts: [{ ...published, publishedAt: leapSecond }] }))],
    ['publishClaimExpiresAt of a draft', () => serializeJobRunYaml(makeRunDoc({
      drafts: [{ ...draft, status: 'publishing', publishClaimedBy: 'inst-7f4c9a12', publishClaimExpiresAt: leapSecond }],
    }))],
  ])('rejects a time that no clock can read: %s', (_, write) => {
    expect(write).toThrow('Unreadable time');
  });

  it('validates artifact path-to-document consistency via validateJobArtifactFile', () => {
    const jobBytes = serializeJobYaml(makeJobDoc());
    expect(validateJobArtifactFile('jobs/other-job/job.yaml', jobBytes)).toEqual({
      valid: false,
      reason: expect.stringMatching(/id/i),
    });

    const versionBytes = serializeJobVersionYaml(makeVersionDoc({ version: 1 }));
    expect(validateJobArtifactFile('jobs/nightly-ci-triage/versions/v2.yaml', versionBytes)).toEqual({
      valid: false,
      reason: expect.stringMatching(/version/i),
    });

    const runBytes = serializeJobRunYaml(makeRunDoc());
    expect(validateJobArtifactFile('jobs/nightly-ci-triage/runs/sched-20261210T0800Z.yaml', runBytes)).toEqual({
      valid: false,
      reason: expect.stringMatching(/runKey/i),
    });

    expect(validateJobArtifactFile('jobs/nightly-ci-triage/extra.yaml', jobBytes)).toEqual({
      valid: false,
      reason: expect.any(String),
    });

    expect(validateJobArtifactFile('jobs/nightly-ci-triage/job.yaml', Buffer.from('a: &x 1\n', 'utf8'))).toEqual({
      valid: false,
      reason: expect.stringMatching(/anchor|alias/i),
    });
  });

  it('detects and redacts forbidden secret patterns and blocks secret serialization', () => {
    const fakeGhp = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
    const fakeGho = ['gho', '1234567890abcdef1234567890abcdef1234'].join('_');
    const fakeGhu = ['ghu', '1234567890abcdef1234567890abcdef1234'].join('_');
    const fakeGhs = ['ghs', '1234567890abcdef1234567890abcdef1234'].join('_');
    const fakePat = ['github', 'pat', '11ABCDEFG0123456789', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
    const fakePemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const fakeRsaBlock = [
      ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
      'MIIEowIBAAKCAQEA',
      ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
    ].join('\n');
    const fakeJwt = `Bearer ${['eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'signaturePayload123456'].join('.')}`;

    const secrets = [
      fakeGhp,
      fakeGho,
      fakeGhu,
      fakeGhs,
      fakePat,
      fakePemHeader,
      fakeRsaBlock,
      fakeJwt,
    ];

    for (const secret of secrets) {
      expect(containsForbiddenSecret(`prefix ${secret} suffix`)).toBe(true);
      const result = redactForbiddenSecrets(`prefix ${secret} suffix`);
      expect(result.redacted).toBe(true);
      expect(result.text).toContain('[REDACTED]');
      expect(containsForbiddenSecret(result.text)).toBe(false);
    }

    const safeText = 'Normal markdown mentioning `ghp_` prefix docs and SHA e3b0c44298fc1c14.';
    expect(containsForbiddenSecret(safeText)).toBe(false);
    expect(redactForbiddenSecrets(safeText)).toEqual({ text: safeText, redacted: false });

    expect(() =>
      serializeJobYaml(makeJobDoc({ description: `Leak ${fakeGhp} here` })),
    ).toThrow(/secret/i);

    expect(() =>
      serializeJobVersionYaml(makeVersionDoc({ instructions: `Use ${fakePemHeader}` })),
    ).toThrow(/secret/i);

    expect(() =>
      serializeJobRunYaml(makeRunDoc({ summary: `Token ${fakeGhu}` })),
    ).toThrow(/secret/i);

    const wrappedPlainPemDoc = makeJobDoc({
      description: `${'x'.repeat(92)} ${fakePemHeader} trailing`,
    });
    expect(containsForbiddenSecret(stringify(wrappedPlainPemDoc, { lineWidth: 120 }))).toBe(false);
    expect(() => serializeJobYaml(wrappedPlainPemDoc)).toThrow(/secret/i);

    const wrappedQuotedTokenDoc = makeJobDoc({
      description: `\t${'y'.repeat(94)}=${fakeGhp}`,
    });
    expect(containsForbiddenSecret(stringify(wrappedQuotedTokenDoc, { lineWidth: 120 }))).toBe(false);
    expect(() => serializeJobYaml(wrappedQuotedTokenDoc)).toThrow(/secret/i);

    const nestedDraftSecretDoc = makeRunDoc({
      drafts: [
        {
          ...makeRunDoc().drafts[0]!,
          body: `\t${'y'.repeat(94)}=${fakeGhp}`,
        },
      ],
    });
    expect(() => serializeJobRunYaml(nestedDraftSecretDoc)).toThrow(/secret/i);

    const rawJobWithSecret = Buffer.from(stringify(wrappedQuotedTokenDoc, { lineWidth: 120 }), 'utf8');
    expect(validateJobArtifactFile('jobs/nightly-ci-triage/job.yaml', rawJobWithSecret)).toEqual({
      valid: false,
      reason: 'Job YAML contains a forbidden secret pattern.',
    });

    const rawVersionWithSecret = Buffer.from(
      stringify(makeVersionDoc({ instructions: `Use ${fakePemHeader} here` }), { lineWidth: 120 }),
      'utf8',
    );
    expect(validateJobArtifactFile('jobs/nightly-ci-triage/versions/v1.yaml', rawVersionWithSecret)).toEqual({
      valid: false,
      reason: 'Job YAML contains a forbidden secret pattern.',
    });

    const rawRunWithSecret = Buffer.from(stringify(nestedDraftSecretDoc, { lineWidth: 120 }), 'utf8');
    expect(
      validateJobArtifactFile('jobs/nightly-ci-triage/runs/sched-20261210T0730Z.yaml', rawRunWithSecret),
    ).toEqual({
      valid: false,
      reason: 'Job YAML contains a forbidden secret pattern.',
    });
  });

  it('validates job/version/run tree referential integrity via validateJobTreeIntegrity', () => {
    const validTree = new Map<string, JobArtifactDocument>([
      ['jobs/nightly-ci-triage/job.yaml', makeJobDoc({ currentVersion: 2 })],
      ['jobs/nightly-ci-triage/versions/v1.yaml', makeVersionDoc({ version: 1 })],
      ['jobs/nightly-ci-triage/versions/v2.yaml', makeVersionDoc({ version: 2 })],
      ['jobs/nightly-ci-triage/runs/sched-20261210T0730Z.yaml', makeRunDoc()],
      ['jobs/retired-job/job.yaml', makeJobDoc({
        id: 'retired-job',
        status: 'deleted',
        deletedAt: '2026-12-10T10:00:00.000Z',
        currentVersion: 3,
      })],
    ]);
    expect(validateJobTreeIntegrity(validTree)).toEqual({ valid: true });
    expect(validateJobTreeIntegrity(new Map())).toEqual({ valid: true });

    const missingCurrentVersion = new Map<string, JobArtifactDocument>([
      ['jobs/nightly-ci-triage/job.yaml', makeJobDoc({ currentVersion: 2 })],
      ['jobs/nightly-ci-triage/versions/v1.yaml', makeVersionDoc({ version: 1 })],
    ]);
    expect(validateJobTreeIntegrity(missingCurrentVersion)).toEqual({
      valid: false,
      offendingPath: 'jobs/nightly-ci-triage/job.yaml',
      reason: expect.stringMatching(/v2/),
    });

    const orphanVersion = new Map<string, JobArtifactDocument>([
      ['jobs/nightly-ci-triage/versions/v1.yaml', makeVersionDoc({ version: 1 })],
    ]);
    expect(validateJobTreeIntegrity(orphanVersion)).toEqual({
      valid: false,
      offendingPath: 'jobs/nightly-ci-triage/versions/v1.yaml',
      reason: expect.stringMatching(/orphan/i),
    });

    const orphanRun = new Map<string, JobArtifactDocument>([
      ['jobs/nightly-ci-triage/runs/sched-20261210T0730Z.yaml', makeRunDoc()],
    ]);
    expect(validateJobTreeIntegrity(orphanRun)).toEqual({
      valid: false,
      offendingPath: 'jobs/nightly-ci-triage/runs/sched-20261210T0730Z.yaml',
      reason: expect.stringMatching(/orphan/i),
    });

    const deletedWithHistory = new Map<string, JobArtifactDocument>([
      ['jobs/nightly-ci-triage/job.yaml', makeJobDoc({
        status: 'deleted',
        deletedAt: '2026-12-10T10:00:00.000Z',
        currentVersion: 2,
      })],
      ['jobs/nightly-ci-triage/versions/v1.yaml', makeVersionDoc({ version: 1 })],
      ['jobs/nightly-ci-triage/runs/sched-20261210T0730Z.yaml', makeRunDoc()],
    ]);
    expect(validateJobTreeIntegrity(deletedWithHistory)).toEqual({ valid: true });

    expect(validateJobTreeIntegrity(new Map([['jobs/stray.txt', makeJobDoc()]]))).toEqual({
      valid: false,
      offendingPath: 'jobs/stray.txt',
      reason: expect.stringMatching(/unrecognized/i),
    });
    expect(validateJobTreeIntegrity(new Map([['jobs/other/job.yaml', makeJobDoc()]]))).toEqual({
      valid: false,
      offendingPath: 'jobs/other/job.yaml',
      reason: expect.stringMatching(/does not match/i),
    });
    expect(validateJobTreeIntegrity(new Map([['jobs/nightly-ci-triage/versions/v2.yaml', makeVersionDoc({ version: 1 })]]))).toEqual({
      valid: false,
      offendingPath: 'jobs/nightly-ci-triage/versions/v2.yaml',
      reason: expect.stringMatching(/does not match/i),
    });
    expect(validateJobTreeIntegrity(new Map([['jobs/nightly-ci-triage/runs/sched-20261210T0800Z.yaml', makeRunDoc()]]))).toEqual({
      valid: false,
      offendingPath: 'jobs/nightly-ci-triage/runs/sched-20261210T0800Z.yaml',
      reason: expect.stringMatching(/does not match/i),
    });
  });

  it('round-trips publishing drafts with claim fields and enforces draft status invariants', () => {
    const publishingRun = makeRunDoc({
      drafts: [
        {
          ...makeRunDoc().drafts[0]!,
          status: 'publishing',
          publishedAt: null,
          publishedUrl: null,
          publishedNumber: null,
          publishClaimedBy: 'inst-7f4c9a12',
          publishClaimExpiresAt: '2026-12-10T14:40:00.000Z',
        },
      ],
    });
    const publishingBytes = serializeJobRunYaml(publishingRun);
    expect(parseJobRunYaml(publishingBytes)).toEqual(publishingRun);

    const publishedRun = makeRunDoc({
      outcome: 'succeeded',
      drafts: [
        {
          ...makeRunDoc().drafts[0]!,
          status: 'published',
          publishedAt: '2026-12-10T14:35:00.000Z',
          publishedUrl: 'https://github.com/org/repo/issues/99',
          publishedNumber: 99,
        },
      ],
    });
    expect(parseJobRunYaml(serializeJobRunYaml(publishedRun))).toEqual(publishedRun);

    const explicitNullClaimRun = makeRunDoc({
      drafts: [
        {
          ...makeRunDoc().drafts[0]!,
          status: 'pending',
          publishClaimedBy: null,
          publishClaimExpiresAt: null,
        },
      ],
    });
    expect(parseJobRunYaml(serializeJobRunYaml(explicitNullClaimRun))).toEqual(explicitNullClaimRun);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              status: 'publishing',
            },
          ],
        }),
      ),
    ).toThrow(/publishClaimedBy|publishClaimExpiresAt/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              status: 'publishing',
              publishedAt: '2026-12-10T14:35:00.000Z',
              publishedUrl: 'https://github.com/org/repo/issues/99',
              publishedNumber: 99,
              publishClaimedBy: 'inst-7f4c9a12',
              publishClaimExpiresAt: '2026-12-10T14:40:00.000Z',
            },
          ],
        }),
      ),
    ).toThrow(/publishedAt|publishedUrl|publishedNumber/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              status: 'pending',
              publishClaimedBy: 'inst-7f4c9a12',
              publishClaimExpiresAt: '2026-12-10T14:40:00.000Z',
            },
          ],
        }),
      ),
    ).toThrow(/publishClaimedBy|publishClaimExpiresAt/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              status: 'discarded',
              publishClaimedBy: 'inst-7f4c9a12',
            },
          ],
        }),
      ),
    ).toThrow(/publishClaimedBy|publishClaimExpiresAt/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              status: 'pending',
              publishedNumber: 42,
            },
          ],
        }),
      ),
    ).toThrow(/publishedAt|publishedUrl|publishedNumber/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              status: 'published',
              publishedAt: null,
              publishedUrl: null,
              publishedNumber: null,
            },
          ],
        }),
      ),
    ).toThrow(/publishedAt|publishedUrl|publishedNumber/i);

    expect(() =>
      serializeJobRunYaml(
        makeRunDoc({
          drafts: [
            {
              ...makeRunDoc().drafts[0]!,
              status: 'published',
              publishedAt: '2026-12-10T14:35:00.000Z',
              publishedUrl: 'https://github.com/org/repo/issues/99',
              publishedNumber: 99,
              publishClaimedBy: 'inst-7f4c9a12',
              publishClaimExpiresAt: '2026-12-10T14:40:00.000Z',
            },
          ],
        }),
      ),
    ).toThrow(/publishClaimedBy|publishClaimExpiresAt/i);
  });
});
