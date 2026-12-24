import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import { isAlias, parseDocument, stringify, visit } from 'yaml';
import {
  FORBIDDEN_SECRET_PATTERNS,
  JOB_DRAFT_BODY_MAX_BYTES,
  JOB_DRAFT_ID_PATTERN,
  JOB_DRAFT_KINDS,
  JOB_DRAFT_STATUSES,
  JOB_ID_PATTERN,
  JOB_INSTANCE_ID_PATTERN,
  JOB_INSTRUCTIONS_MAX_BYTES,
  JOB_MAX_DRAFTS_PER_RUN,
  JOB_OUTPUT_POLICIES,
  JOB_REASONING_EFFORTS,
  JOB_REPORT_MAX_BYTES,
  JOB_RUN_OUTCOMES,
  JOB_RUN_TRIGGERS,
  JOB_RUN_YAML_MAX_BYTES,
  JOB_RUNTIMES,
  JOB_STATUSES,
  JOB_YAML_MAX_BYTES,
  RUN_KEY_PATTERN,
} from './constants.js';
import { parseCron, validateTimezone } from './cron.js';

export {
  JOB_DRAFT_BODY_MAX_BYTES,
  JOB_ID_PATTERN,
  JOB_INSTRUCTIONS_MAX_BYTES,
  JOB_MAX_DRAFTS_PER_RUN,
  JOB_REPORT_MAX_BYTES,
  JOB_RUN_YAML_MAX_BYTES,
  JOB_YAML_MAX_BYTES,
  RUN_KEY_PATTERN,
};

/** Anchored slug pattern (`1..63` lowercase alphanumeric/hyphen characters) for job identifiers. */
export const jobIdPattern = JOB_ID_PATTERN;

/** Anchored pattern for scheduled or manual job execution keys. */
export const runKeyPattern = RUN_KEY_PATTERN;

const jobIdRegex = new RegExp(JOB_ID_PATTERN);
const runKeyRegex = new RegExp(RUN_KEY_PATTERN);
const versionFileRegex = /^v([1-9]\d*)\.yaml$/;
const controlCharRegex = /[\u0000-\u001f\u007f]/;

const strictObject = <P extends Record<string, TSchema>>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

const isoUtcTimestamp = Type.String({
  format: 'date-time',
  pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$',
});
const httpsUrl = Type.String({
  format: 'uri',
  pattern: '^https://[^\\s/@\\\\?#]+(?:[/?#][^\\s\\\\]*)?$',
  maxLength: 4096,
});
const noControlString = (maxLength: number, minLength = 0) =>
  Type.String({ minLength, maxLength, pattern: '^[^\\u0000-\\u001f\\u007f]*$' });
const hexDigest = Type.String({ pattern: '^[0-9a-f]{8,64}$' });

/** Supported execution runtimes for scheduled jobs. */
export const jobRuntimes = JOB_RUNTIMES;
/** Supported reasoning-effort levels for scheduled jobs. */
export const jobReasoningEfforts = JOB_REASONING_EFFORTS;
/** Supported output policies for scheduled jobs. */
export const jobOutputPolicies = JOB_OUTPUT_POLICIES;
/** Supported lifecycle statuses for `job.yaml` documents. */
export const jobStatuses = JOB_STATUSES;
/** Supported outcomes for `runs/<runKey>.yaml` documents. */
export const jobRunOutcomes = JOB_RUN_OUTCOMES;
/** Supported trigger kinds for `runs/<runKey>.yaml` documents. */
export const jobRunTriggers = JOB_RUN_TRIGGERS;
/** Supported draft kinds inside a job execution. */
export const jobDraftKinds = JOB_DRAFT_KINDS;
/** Supported draft publication statuses inside a job execution. */
export const jobDraftStatuses = JOB_DRAFT_STATUSES;

/** TypeBox schema for a scheduled job's execution contract. */
export const JobContractSchema = strictObject({
  cron: noControlString(128, 1),
  timezone: noControlString(128, 1),
  targetBranch: noControlString(255, 1),
  model: noControlString(128, 0),
  reasoningEffort: Type.Enum(jobReasoningEfforts),
  runtime: Type.Enum(jobRuntimes),
  skills: Type.Array(noControlString(64, 1), { maxItems: 0 }),
  mcpServers: Type.Array(noControlString(64, 1), { maxItems: 0 }),
  outputPolicy: Type.Enum(jobOutputPolicies),
});
export type JobContractDocument = Static<typeof JobContractSchema>;

/** TypeBox schema for `jobs/<jobId>/job.yaml` documents on the artifact branch. */
export const JobYamlSchema = strictObject({
  schemaVersion: Type.Literal(1),
  kind: Type.Literal('software-factory-job'),
  id: Type.String({ pattern: jobIdPattern }),
  name: noControlString(128, 1),
  description: Type.String({ maxLength: 2000 }),
  status: Type.Enum(jobStatuses),
  currentVersion: Type.Integer({ minimum: 1 }),
  createdAt: isoUtcTimestamp,
  updatedAt: isoUtcTimestamp,
  deletedAt: nullable(isoUtcTimestamp),
  contract: JobContractSchema,
});
export type JobYamlDocument = Static<typeof JobYamlSchema>;

/** TypeBox schema for `jobs/<jobId>/versions/v<N>.yaml` instruction snapshots. */
export const JobVersionYamlSchema = strictObject({
  schemaVersion: Type.Literal(1),
  kind: Type.Literal('software-factory-job-version'),
  jobId: Type.String({ pattern: jobIdPattern }),
  version: Type.Integer({ minimum: 1 }),
  savedAt: isoUtcTimestamp,
  note: Type.String({ maxLength: 500 }),
  contractSnapshot: JobContractSchema,
  instructions: Type.String(),
});
export type JobVersionYamlDocument = Static<typeof JobVersionYamlSchema>;

/** TypeBox schema for external GitHub tracking issue, task, and PR references on a job run. */
export const JobRunExternalRefSchema = strictObject({
  issueNumber: nullable(Type.Integer({ minimum: 1 })),
  issueUrl: nullable(httpsUrl),
  taskId: nullable(noControlString(128, 1)),
  taskUrl: nullable(httpsUrl),
  pullNumber: nullable(Type.Integer({ minimum: 1 })),
  pullUrl: nullable(httpsUrl),
});
export type JobRunExternalRef = Static<typeof JobRunExternalRefSchema>;

/** TypeBox schema for repository context and instruction digests captured at job execution time. */
export const JobRunInputSnapshotSchema = strictObject({
  targetBranch: noControlString(255, 1),
  instructionsDigest: hexDigest,
  contextSummary: Type.String({ maxLength: 2000 }),
  contextDigest: hexDigest,
});
export type JobRunInputSnapshot = Static<typeof JobRunInputSnapshotSchema>;

/** TypeBox schema for Markdown report output recorded on a job execution. */
export const JobRunOutputSchema = strictObject({
  reportMarkdown: Type.String(),
  truncated: Type.Boolean(),
});
export type JobRunOutput = Static<typeof JobRunOutputSchema>;

/** TypeBox schema for a staged issue or PR draft recorded on a job execution. */
export const JobRunDraftSchema = strictObject({
  id: Type.String({ pattern: JOB_DRAFT_ID_PATTERN }),
  kind: Type.Enum(jobDraftKinds),
  title: noControlString(256, 1),
  summary: Type.String({ maxLength: 1000 }),
  body: Type.String(),
  labels: Type.Array(noControlString(50, 1), { maxItems: 20 }),
  status: Type.Enum(jobDraftStatuses),
  publishedAt: nullable(isoUtcTimestamp),
  publishedUrl: nullable(httpsUrl),
  publishedNumber: nullable(Type.Integer({ minimum: 1 })),
  publishClaimedBy: Type.Optional(nullable(Type.String({ pattern: JOB_INSTANCE_ID_PATTERN }))),
  publishClaimExpiresAt: Type.Optional(nullable(isoUtcTimestamp)),
});
export type JobRunDraft = Static<typeof JobRunDraftSchema>;

/** TypeBox schema for `jobs/<jobId>/runs/<runKey>.yaml` execution records on the artifact branch. */
export const JobRunYamlSchema = strictObject({
  schemaVersion: Type.Literal(1),
  kind: Type.Literal('software-factory-job-run'),
  jobId: Type.String({ pattern: jobIdPattern }),
  runKey: Type.String({ pattern: runKeyPattern }),
  runNumber: Type.Integer({ minimum: 1 }),
  trigger: Type.Enum(jobRunTriggers),
  scheduledSlot: nullable(isoUtcTimestamp),
  version: Type.Integer({ minimum: 1 }),
  claimedByInstanceId: Type.String({ pattern: JOB_INSTANCE_ID_PATTERN }),
  leaseExpiresAt: isoUtcTimestamp,
  startedAt: isoUtcTimestamp,
  finishedAt: nullable(isoUtcTimestamp),
  durationSec: Type.Integer({ minimum: 0 }),
  runtime: Type.Enum(jobRuntimes),
  model: noControlString(128, 0),
  reasoningEffort: Type.Enum(jobReasoningEfforts),
  outputPolicy: Type.Enum(jobOutputPolicies),
  credits: nullable(Type.Number({ minimum: 0 })),
  outcome: Type.Enum(jobRunOutcomes),
  summary: Type.String({ maxLength: 2000 }),
  errorDetail: nullable(Type.String({ maxLength: 4000 })),
  externalRef: nullable(JobRunExternalRefSchema),
  inputSnapshot: nullable(JobRunInputSnapshotSchema),
  output: nullable(JobRunOutputSchema),
  drafts: Type.Array(JobRunDraftSchema, { maxItems: JOB_MAX_DRAFTS_PER_RUN }),
});
export type JobRunYamlDocument = Static<typeof JobRunYamlSchema>;

/** Discriminated classification of a canonical `jobs/` artifact-branch file path. */
type ClassifiedJobPath =
  | { kind: 'job'; jobId: string }
  | { kind: 'version'; jobId: string; version: number }
  | { kind: 'run'; jobId: string; runKey: string };

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const forbiddenSecretTestRegex = new RegExp(FORBIDDEN_SECRET_PATTERNS.join('|'));
const forbiddenSecretReplaceRegex = new RegExp(FORBIDDEN_SECRET_PATTERNS.join('|'), 'g');

/** Returns `true` when `text` matches a forbidden credential, private-key, or JWT pattern. */
export function containsForbiddenSecret(text: string): boolean {
  return forbiddenSecretTestRegex.test(text);
}

/** Replaces forbidden secret patterns in `text` with `[REDACTED]` and reports whether any were found. */
export function redactForbiddenSecrets(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const output = text.replace(forbiddenSecretReplaceRegex, () => {
    redacted = true;
    return '[REDACTED]';
  });
  return { text: output, redacted };
}

/** Classifies a repository-relative path under `jobs/` into `job`, `version`, or `run`, or `null` if invalid. */
export function classifyJobPath(path: string): ClassifiedJobPath | null {
  if (!path.startsWith('jobs/') || path.includes('\\') || controlCharRegex.test(path)) return null;
  const segments = path.split('/');
  const jobId = segments[1];
  if (!jobId || !jobIdRegex.test(jobId)) return null;

  if (segments.length === 3 && segments[2] === 'job.yaml') {
    return { kind: 'job', jobId };
  }
  if (segments.length === 4 && segments[2] === 'versions') {
    const match = versionFileRegex.exec(segments[3]!);
    if (!match) return null;
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version) || version < 1) return null;
    return { kind: 'version', jobId, version };
  }
  if (segments.length === 4 && segments[2] === 'runs' && segments[3]!.endsWith('.yaml')) {
    const runKey = segments[3]!.slice(0, -'.yaml'.length);
    if (!runKeyRegex.test(runKey)) return null;
    return { kind: 'run', jobId, runKey };
  }
  return null;
}

function parseStrictYaml(bytes: Buffer, maxBytes: number): unknown {
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
    throw new Error(`Job YAML size ${bytes.byteLength} bytes exceeds allowed range (1..${maxBytes}).`);
  }
  const text = utf8Decoder.decode(bytes);
  const doc = parseDocument(text, {
    schema: 'core',
    customTags: [],
    uniqueKeys: true,
  });
  if (doc.errors.length > 0) {
    throw new Error(`Invalid YAML syntax: ${doc.errors[0]!.message}`);
  }
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node) || (node && typeof node === 'object' && 'anchor' in node && node.anchor)) {
        throw new Error('YAML anchors and aliases are not permitted.');
      }
      if (node && typeof node === 'object' && 'tag' in node && node.tag) {
        throw new Error(`Explicit YAML tags are not permitted (${String(node.tag)}).`);
      }
    },
  });
  if (doc.warnings.length > 0) {
    throw new Error(`Unsupported YAML construct: ${doc.warnings[0]!.message}`);
  }
  return doc.toJS({ maxAliasCount: 0 });
}

function assertValidContract(contract: JobContractDocument): void {
  if (!parseCron(contract.cron)) {
    throw new Error(`Invalid cron expression: "${contract.cron}".`);
  }
  if (!validateTimezone(contract.timezone)) {
    throw new Error(`Invalid IANA timezone: "${contract.timezone}".`);
  }
}

/** The format accepts a leap second, such as 23:59:60, which neither JavaScript nor SQLite can read. */
function assertReadableTimes(...times: readonly (string | null | undefined)[]): void {
  const unreadable = times.find((time) => time != null && Number.isNaN(Date.parse(time)));
  if (unreadable !== undefined) {
    throw new Error(`Unreadable time: "${unreadable}".`);
  }
}

function assertValidJobDoc(raw: unknown): JobYamlDocument {
  if (!Value.Check(JobYamlSchema, raw)) {
    throw new Error('Invalid job.yaml document schema.');
  }
  assertValidContract(raw.contract);
  assertReadableTimes(raw.createdAt, raw.updatedAt, raw.deletedAt);
  if (raw.status === 'deleted' && raw.deletedAt === null) {
    throw new Error('Deleted job must set deletedAt.');
  }
  if (raw.status !== 'deleted' && raw.deletedAt !== null) {
    throw new Error('Non-deleted job must set deletedAt to null.');
  }
  return raw;
}

function assertValidJobVersionDoc(raw: unknown): JobVersionYamlDocument {
  if (!Value.Check(JobVersionYamlSchema, raw)) {
    throw new Error('Invalid job version YAML document schema.');
  }
  assertValidContract(raw.contractSnapshot);
  assertReadableTimes(raw.savedAt);
  if (Buffer.byteLength(raw.instructions, 'utf8') > JOB_INSTRUCTIONS_MAX_BYTES) {
    throw new Error(`Job instructions exceed ${JOB_INSTRUCTIONS_MAX_BYTES} bytes.`);
  }
  return raw;
}

function assertValidJobRunDoc(raw: unknown): JobRunYamlDocument {
  if (!Value.Check(JobRunYamlSchema, raw)) {
    throw new Error('Invalid job run YAML document schema.');
  }
  assertReadableTimes(
    raw.scheduledSlot, raw.leaseExpiresAt, raw.startedAt, raw.finishedAt,
    ...raw.drafts.flatMap((draft) => [draft.publishedAt, draft.publishClaimExpiresAt]),
  );
  if (raw.trigger === 'schedule' && raw.scheduledSlot === null) {
    throw new Error('Scheduled job run must set scheduledSlot.');
  }
  if (raw.trigger === 'manual' && raw.scheduledSlot !== null) {
    throw new Error('Manual job run must set scheduledSlot to null.');
  }
  if (raw.output && Buffer.byteLength(raw.output.reportMarkdown, 'utf8') > JOB_REPORT_MAX_BYTES) {
    throw new Error(`Job run reportMarkdown exceeds ${JOB_REPORT_MAX_BYTES} bytes.`);
  }
  for (const draft of raw.drafts) {
    if (Buffer.byteLength(draft.body, 'utf8') > JOB_DRAFT_BODY_MAX_BYTES) {
      throw new Error(`Job run draft body exceeds ${JOB_DRAFT_BODY_MAX_BYTES} bytes.`);
    }
    const hasPublishedFields =
      draft.publishedAt !== null || draft.publishedUrl !== null || draft.publishedNumber !== null;
    const hasAllPublishedFields =
      draft.publishedAt !== null && draft.publishedUrl !== null && draft.publishedNumber !== null;
    const hasClaimFields = draft.publishClaimedBy != null || draft.publishClaimExpiresAt != null;
    const hasAllClaimFields =
      typeof draft.publishClaimedBy === 'string' && draft.publishClaimedBy.length > 0
      && typeof draft.publishClaimExpiresAt === 'string' && draft.publishClaimExpiresAt.length > 0;

    if (draft.status === 'published') {
      if (!hasAllPublishedFields) {
        throw new Error(`Published draft "${draft.id}" must set publishedAt, publishedUrl, and publishedNumber.`);
      }
      if (hasClaimFields) {
        throw new Error(`Published draft "${draft.id}" must not set publishClaimedBy or publishClaimExpiresAt.`);
      }
    } else if (draft.status === 'publishing') {
      if (!hasAllClaimFields) {
        throw new Error(`Publishing draft "${draft.id}" must set publishClaimedBy and publishClaimExpiresAt.`);
      }
      if (hasPublishedFields) {
        throw new Error(`Publishing draft "${draft.id}" must set publishedAt, publishedUrl, and publishedNumber to null.`);
      }
    } else {
      if (hasPublishedFields) {
        throw new Error(
          `Draft "${draft.id}" with status "${draft.status}" must set publishedAt, publishedUrl, and publishedNumber to null.`,
        );
      }
      if (hasClaimFields) {
        throw new Error(
          `Draft "${draft.id}" with status "${draft.status}" must not set publishClaimedBy or publishClaimExpiresAt.`,
        );
      }
    }
  }
  return raw;
}

function containsForbiddenSecretInValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return containsForbiddenSecret(value);
  }
  if (Array.isArray(value)) {
    return value.some(containsForbiddenSecretInValue);
  }
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some(containsForbiddenSecretInValue);
  }
  return false;
}

function serializeStrictYaml(doc: unknown, maxBytes: number): Buffer {
  if (containsForbiddenSecretInValue(doc)) {
    throw new Error('Refusing to serialize job YAML containing a forbidden secret pattern.');
  }
  const text = stringify(doc, { lineWidth: 120 });
  if (containsForbiddenSecret(text)) {
    throw new Error('Refusing to serialize job YAML containing a forbidden secret pattern.');
  }
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength > maxBytes) {
    throw new Error(`Serialized job YAML size ${bytes.byteLength} bytes exceeds maximum ${maxBytes} bytes.`);
  }
  return bytes;
}

/** Parses and validates raw UTF-8 `job.yaml` bytes against schema, cron, timezone, and runtime invariants. */
export function parseJobYaml(bytes: Buffer): JobYamlDocument {
  return assertValidJobDoc(parseStrictYaml(bytes, JOB_YAML_MAX_BYTES));
}

/** Parses and validates raw UTF-8 `versions/vN.yaml` bytes against schema and instruction byte limits. */
export function parseJobVersionYaml(bytes: Buffer): JobVersionYamlDocument {
  return assertValidJobVersionDoc(parseStrictYaml(bytes, JOB_YAML_MAX_BYTES));
}

/** Parses and validates raw UTF-8 `runs/<runKey>.yaml` bytes against schema, report, and draft invariants. */
export function parseJobRunYaml(bytes: Buffer): JobRunYamlDocument {
  return assertValidJobRunDoc(parseStrictYaml(bytes, JOB_RUN_YAML_MAX_BYTES));
}

/** Validates, scans for forbidden secrets, and serializes a `job.yaml` document to UTF-8 bytes. */
export function serializeJobYaml(doc: JobYamlDocument): Buffer {
  return serializeStrictYaml(assertValidJobDoc(doc), JOB_YAML_MAX_BYTES);
}

/** Validates, scans for forbidden secrets, and serializes a `versions/vN.yaml` document to UTF-8 bytes. */
export function serializeJobVersionYaml(doc: JobVersionYamlDocument): Buffer {
  return serializeStrictYaml(assertValidJobVersionDoc(doc), JOB_YAML_MAX_BYTES);
}

/** Validates, scans for forbidden secrets, and serializes a `runs/<runKey>.yaml` document to UTF-8 bytes. */
export function serializeJobRunYaml(doc: JobRunYamlDocument): Buffer {
  return serializeStrictYaml(assertValidJobRunDoc(doc), JOB_RUN_YAML_MAX_BYTES);
}

/** Union of all validated YAML document kinds stored under `jobs/` on the artifact branch. */
export type JobArtifactDocument = JobYamlDocument | JobVersionYamlDocument | JobRunYamlDocument;

/** Parses `bytes`, verifies path-to-document identity consistency, and rejects forbidden secrets. */
export function parseAndValidateJobArtifactFile(
  path: string,
  bytes: Buffer,
): { valid: true; doc: JobArtifactDocument } | { valid: false; reason: string } {
  const classified = classifyJobPath(path);
  if (!classified) {
    return { valid: false, reason: `Unrecognized or invalid job artifact path: "${path}".` };
  }
  try {
    let doc: JobArtifactDocument;
    if (classified.kind === 'job') {
      doc = parseJobYaml(bytes);
      if (doc.id !== classified.jobId) {
        return { valid: false, reason: `job.yaml id "${doc.id}" does not match path jobId "${classified.jobId}".` };
      }
    } else if (classified.kind === 'version') {
      doc = parseJobVersionYaml(bytes);
      if (doc.jobId !== classified.jobId || doc.version !== classified.version) {
        return {
          valid: false,
          reason: `Version YAML (${doc.jobId} v${doc.version}) does not match path (${classified.jobId} v${classified.version}).`,
        };
      }
    } else {
      doc = parseJobRunYaml(bytes);
      if (doc.jobId !== classified.jobId || doc.runKey !== classified.runKey) {
        return {
          valid: false,
          reason: `Run YAML jobId/runKey (${doc.jobId}/${doc.runKey}) does not match path (${classified.jobId}/${classified.runKey}).`,
        };
      }
    }
    if (containsForbiddenSecretInValue(doc)) {
      return { valid: false, reason: 'Job YAML contains a forbidden secret pattern.' };
    }
    return { valid: true, doc };
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Validates a single `jobs/` YAML file against path, schema, and secret rules without returning the parsed doc. */
export function validateJobArtifactFile(path: string, bytes: Buffer): { valid: true } | { valid: false; reason: string } {
  const result = parseAndValidateJobArtifactFile(path, bytes);
  return result.valid ? { valid: true } : result;
}

/** Verifies cross-file referential integrity across all `jobs/` documents in an artifact-branch tree. */
export function validateJobTreeIntegrity(
  entries: ReadonlyMap<string, JobArtifactDocument>,
): { valid: true } | { valid: false; reason: string; offendingPath: string } {
  const jobIds = new Set<string>();
  const versionPaths = new Set<string>();
  const jobs: Array<{ path: string; doc: JobYamlDocument }> = [];
  const childArtifacts: Array<{ path: string; jobId: string }> = [];

  const sortedPaths = [...entries.keys()].sort((a, b) => a.localeCompare(b));
  for (const path of sortedPaths) {
    const classified = classifyJobPath(path);
    if (!classified) {
      return {
        valid: false,
        reason: `Unrecognized or invalid job artifact path: "${path}".`,
        offendingPath: path,
      };
    }
    const doc = entries.get(path)!;
    if (classified.kind === 'job') {
      if (doc.kind !== 'software-factory-job' || doc.id !== classified.jobId) {
        return {
          valid: false,
          reason: `job.yaml document at "${path}" does not match path jobId "${classified.jobId}".`,
          offendingPath: path,
        };
      }
      jobIds.add(classified.jobId);
      jobs.push({ path, doc });
    } else if (classified.kind === 'version') {
      if (doc.kind !== 'software-factory-job-version' || doc.jobId !== classified.jobId || doc.version !== classified.version) {
        return {
          valid: false,
          reason: `Version YAML at "${path}" does not match path (${classified.jobId} v${classified.version}).`,
          offendingPath: path,
        };
      }
      versionPaths.add(path);
      childArtifacts.push({ path, jobId: classified.jobId });
    } else {
      if (doc.kind !== 'software-factory-job-run' || doc.jobId !== classified.jobId || doc.runKey !== classified.runKey) {
        return {
          valid: false,
          reason: `Run YAML at "${path}" does not match path (${classified.jobId}/${classified.runKey}).`,
          offendingPath: path,
        };
      }
      childArtifacts.push({ path, jobId: classified.jobId });
    }
  }

  for (const { path, doc } of jobs) {
    if (doc.status === 'deleted') continue;
    const expectedVersionPath = `jobs/${doc.id}/versions/v${doc.currentVersion}.yaml`;
    if (!versionPaths.has(expectedVersionPath)) {
      return {
        valid: false,
        reason: `Job "${doc.id}" references missing currentVersion v${doc.currentVersion} (${expectedVersionPath}).`,
        offendingPath: path,
      };
    }
  }

  for (const { path, jobId } of childArtifacts) {
    if (!jobIds.has(jobId)) {
      return {
        valid: false,
        reason: `Orphan job artifact "${path}" has no corresponding jobs/${jobId}/job.yaml.`,
        offendingPath: path,
      };
    }
  }

  return { valid: true };
}
