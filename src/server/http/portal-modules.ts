import type { ApiDto, ApiSchemas, AuthorizationIntent } from '../../shared/api/schemas.js';
import type { AttachmentMimeType, AttachmentUploadRequest, AttachmentUploadResponse } from '../../shared/attachments.js';
import type { ActivityStreamMessage } from '../slices/runs/activity/bus.js';

export interface RunActivityStreamHandle {
  initial: ApiDto<'runActivityEvent'>[];
  replayMore?: () => Iterable<ApiDto<'runActivityEvent'>[]>;
  countsSnapshot?: () => { seq: number; levelCounts: ApiDto<'runActivity'>['levelCounts'] };
  live: boolean;
  finalized: boolean;
  terminalState: string | null;
  isAuthorized?: () => boolean;
  subscribe(listener: (msg: ActivityStreamMessage) => void): () => void;
  trackStream(close: () => void): () => void;
  dispose?: () => void;
}

export interface Requester { id: string }
type Result<T> = T | Promise<T>;
type Read<K extends keyof typeof ApiSchemas, A extends unknown[] = []> =
  (requester: Requester, ...args: A) => Result<ApiDto<K>>;
export type AuthorizationProvider = ApiDto<'providerPath'>['provider'];
export type GatedEffect =
  | { kind: 'start'; connectionId: string; input: ApiDto<'startTask'> }
  | { kind: 'input'; taskId: string }
  | { kind: 'archive'; taskId: string }
  | { kind: 'remove'; connectionId: string }
  | { kind: 'close'; connectionId: string; workItemKey: string };

export interface JobsPort {
  list: Read<'jobsList'>;
  sync: Read<'jobsSyncResponse', [ApiDto<'jobsSyncRequest'>?]>;
  create: Read<'job', [string, ApiDto<'createJob'>]>;
  updateContract: Read<'job', [string, string, ApiDto<'updateJobContract'>]>;
  saveVersion: Read<'job', [string, string, ApiDto<'saveJobVersion'>]>;
  setStatus: Read<'job', [string, string, ApiDto<'setJobStatus'>]>;
  delete: Read<'deleteJobResponse', [string, string, ApiDto<'deleteJob'>]>;
  runNow: Read<'jobExecution', [string, string, ApiDto<'triggerJobRun'>]>;
  publishDraft: Read<'job', [string, string, string, string, ApiDto<'resolveJobDraft'>]>;
  discardDraft: Read<'job', [string, string, string, string, ApiDto<'resolveJobDraft'>]>;
}

export interface PortalModules {
  identity: {
    resolveRequester(sessionId: string): Result<Requester | null>;
    csrf(sessionId: string | undefined): Result<{ csrfToken: string; sessionId?: string }>;
    verifyCsrf(sessionId: string, token: string): Result<boolean>;
    githubHosts(): Result<ApiDto<'hosts'>['items']>;
    me: Read<'me'>;
    beginAuthorization(provider: AuthorizationProvider, intent: AuthorizationIntent, sessionId: string, requester: Requester | null): Result<ApiDto<'authorizationStarted'>>;
    completeAuthorization(provider: AuthorizationProvider, sessionId: string, input: { state: string; code: string | null }): Result<{ redirectTo: string; sessionId?: string; connectionId?: string }>;
    logout(requester: Requester, sessionId: string): Result<void>;
    copilotAccounts: Read<'copilotAccounts'>;
    copilotCatalog?: Read<'copilotCatalog', [string]>;
    setDefaultCopilotAccount(requester: Requester, accountId: string | null): Result<void>;
  };
  repositories: {
    connections: Read<'connections'>;
    checkAccess: Read<'connections', [string | null]>;
    issues: Read<'issues', [string, ApiDto<'issueQuery'>]>;
    issue: Read<'issue', [string, string, ApiDto<'issueDetailQuery'>]>;
    createIssue?: Read<'issueCreated', [string, ApiDto<'createIssue'>]>;
    issueCreateOptions?: Read<'issueCreateOptions', [string, ApiDto<'issueCreateOptionsQuery'>?]>;
    updateIssue?: Read<'issueUpdated', [string, string, ApiDto<'updateIssue'>]>;
    draftIssue?: Read<'draftedIssue', [string, ApiDto<'draftIssue'>, AbortSignal?]>;
    draftIssueField?: Read<'draftedIssueField', [string, ApiDto<'draftIssueField'>, AbortSignal?]>;
    uploadAttachment?: (requester: Requester, connectionId: string, input: AttachmentUploadRequest) => Result<AttachmentUploadResponse>;
    recheckAttachment?: (requester: Requester, connectionId: string, attachmentId: string) => Result<AttachmentUploadResponse>;
    cancelAttachment?: (requester: Requester, connectionId: string, attachmentId: string) => Result<void>;
    abandonAttachmentBatch?: (requester: Requester, connectionId: string, batchId: string) => Result<void>;
    previewAttachment?: (requester: Requester, connectionId: string, attachmentId: string) =>
      Result<{ bytes: Buffer; mimeType: AttachmentMimeType }>;
    getArtifactBranch?: (requester: Requester, connectionId: string) => Result<ApiDto<'artifactBranchStatus'> | null>;
    getArtifactBranchDrift?: Read<'artifactBranchDrift', [string, { offset?: number; limit?: number }?]>;
    ensureArtifactBranch?: (requester: Requester, connectionId: string) => Result<ApiDto<'artifactBranchStatus'>>;
    recheckArtifactBranch?: (requester: Requester, connectionId: string) => Result<ApiDto<'artifactBranchStatus'>>;
    acknowledgeArtifactBranchDrift?: (requester: Requester, connectionId: string) => Result<ApiDto<'artifactBranchStatus'>>;
    initializeArtifactBranch?: (requester: Requester, connectionId: string) => void | Promise<void>;
    pullRequests: Read<'pullRequests', [string, ApiDto<'prQuery'>]>;
    closeIssue: Read<'issueClosed', [string, string, ApiDto<'closeIssue'>]>;
  };
  tasks: {
    tasks: Read<'tasks', [string, ApiDto<'taskQuery'>]>;
    activeSessions: Read<'activeSessions'>;
    unlinkedSessions: Read<'unlinkedSessions', [ApiDto<'paging'>]>;
    task: Read<'task', [string]>;
    cloudStatus?: Read<'cloudTaskStatus', [string]>;
    recordCloudOutcome?: Read<'recordedCloudOutcome', [string, ApiDto<'recordCloudOutcome'>]>;
    activity: Read<'activity', [string, ApiDto<'paging'>]>;
    options: Read<'taskOptions', [string, ApiDto<'optionsQuery'>]>;
    statistics: Read<'statistics'>;
    start: Read<'taskAccepted', [string, ApiDto<'startTask'>]>;
  };
  operations: {
    read: Read<'operation', [string]>;
    authorizeEffect(requester: Requester, effect: GatedEffect): Result<void>;
    sync(requester: Requester, connectionId: string, options?: { provisionArtifactBranch?: boolean }): Result<ApiDto<'operationAccepted'>>;
    input: Read<'operationAccepted', [string, ApiDto<'taskInput'>]>;
    archive: Read<'operationAccepted', [string]>;
    remove: Read<'operationAccepted', [string]>;
  };
  runs?: {
    options: Read<'runOptions', [string, ApiDto<'runOptionsQuery'>]>;
    start: Read<'runAccepted', [string, ApiDto<'startRun'>]>;
    list: Read<'runs', [string, ApiDto<'runQuery'>]>;
    overview?: Read<'runsOverview', [ApiDto<'runsOverviewQuery'>]>;
    insights?: Read<'insights', [ApiDto<'insightsQuery'>]>;
    insightsRuns?: Read<'insightsRuns', [ApiDto<'insightsRunsQuery'>]>;
    detail: Read<'runDetail', [string]>;
    activity?: Read<'runActivity', [string, ApiDto<'runActivityQuery'>]>;
    activityStream?: (requester: Requester, runId: string, query: ApiDto<'runActivityQuery'>) =>
      Result<RunActivityStreamHandle>;
    pull?: Read<'runPull', [string]>;
    pullFile?: Read<'runPullFile', [string, ApiDto<'runPullFileQuery'>]>;
    refresh?: Read<'runDetail', [string]>;
    takeoverPreview?: Read<'takeoverPreview', [string]>;
    takeover?: Read<'runDetail', [string, ApiDto<'takeoverRun'>]>;
    merge?: (requester: Requester, runId: string, input: ApiDto<'mergeRun'>) =>
      Result<{ statusCode: 200 | 202; detail: ApiDto<'runDetail'> }>;
    answerQuestion?: Read<'byocQuestion', [string, string, ApiDto<'answerRunQuestion'>]>;
    decide: Read<'operationAccepted', [string, ApiDto<'planDecision'>]>;
    act: Read<'operationAccepted', [string, ApiDto<'runAction'>]>;
    stop: Read<'operationAccepted', [string]>;
    defaults: Read<'runDefaults'>;
    saveDefaults: Read<'runDefaults', [ApiDto<'runDefaults'>]>;
  };
  jobs?: JobsPort;
}

export interface PortalOptions {
  modules: PortalModules;
  publicOrigin: string;
}
