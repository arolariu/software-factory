import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSessionGuards } from '../core/http/guards.js';
import { createSseSessionRegistry, type SseSessionRegistry } from '../core/http/sse-registry.js';
import { registerArtifactRoutes } from '../slices/artifacts/routes.js';
import { registerIdentityRoutes } from '../slices/identity/routes.js';
import { registerInsightsRoutes } from '../slices/insights/routes.js';
import { logDraftFailure, registerIssueRoutes } from '../slices/issues/routes.js';
import { registerJobRoutes } from '../slices/jobs/routes.js';
import { registerPullRequestRoutes } from '../slices/pull-requests/routes.js';
import { registerRepositoryRoutes } from '../slices/repositories/routes.js';
import { registerRunRoutes } from '../slices/runs/routes.js';
import { registerTaskRoutes } from '../slices/tasks/routes.js';
import type { PortalModules, PortalOptions } from './portal-modules.js';
import { ApiFailure } from './problems.js';

export { logDraftFailure };

const cookieName = 'factory_session';
const cookieOptionsFor = (secure: boolean) => ({ httpOnly: true, secure, sameSite: 'lax', path: '/' }) as const;
const sessionIdPattern = /^[A-Za-z0-9_-]{1,256}$/;

export function sessionId(request: FastifyRequest): string | undefined {
  const cookie = request.cookies[cookieName];
  return cookie && sessionIdPattern.test(cookie) ? cookie : undefined;
}

export function setSession(reply: FastifyReply, session: string, secure = true) {
  if (!sessionIdPattern.test(session)) throw new ApiFailure('INTERNAL_ERROR');
  reply.setCookie(cookieName, session, cookieOptionsFor(secure));
}

export function registerPortalRoutes(
  app: FastifyInstance,
  options?: PortalOptions,
  preSession?: PortalModules['identity']['csrf'],
  sseRegistry: SseSessionRegistry = createSseSessionRegistry(),
): void {
  app.addHook('preClose', async () => {
    sseRegistry.closeAll();
  });
  const guards = createSessionGuards({
    origin: options?.publicOrigin ?? 'https://unconfigured.invalid',
    resolveRequester: options
      ? (sid) => options.modules.identity.resolveRequester(sid)
      : () => null,
    verifyCsrf: options
      ? (sid, token) => options.modules.identity.verifyCsrf(sid, token)
      : () => false,
  });

  function modules(): PortalModules {
    if (!options) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.modules;
  }

  registerIdentityRoutes(app, {
    identity: options?.modules.identity,
    guards,
    sseRegistry,
    preSession,
    onRepositoryConnected: options?.modules.repositories.initializeArtifactBranch,
  });
  registerArtifactRoutes(app, {
    artifacts: options
      ? {
          getBranch: options.modules.repositories.getArtifactBranch,
          getDrift: options.modules.repositories.getArtifactBranchDrift,
          initialize: options.modules.repositories.ensureArtifactBranch,
          recheck: options.modules.repositories.recheckArtifactBranch,
          acknowledgeDrift: options.modules.repositories.acknowledgeArtifactBranchDrift,
        }
      : undefined,
    guards,
  });
  registerRepositoryRoutes(app, {
    repositories: options
      ? {
          connections: (principal) => options.modules.repositories.connections(principal),
          checkAccess: (principal, connectionId) =>
            options.modules.repositories.checkAccess(principal, connectionId),
          sync: (principal, connectionId, syncOptions) =>
            syncOptions !== undefined
              ? options.modules.operations.sync(principal, connectionId, syncOptions)
              : options.modules.operations.sync(principal, connectionId),
          read: (principal, operationId) => options.modules.operations.read(principal, operationId),
          authorizeRemove: (principal, connectionId) =>
            options.modules.operations.authorizeEffect(principal, {
              kind: 'remove',
              connectionId,
            }),
          remove: (principal, connectionId) => options.modules.operations.remove(principal, connectionId),
        }
      : undefined,
    guards,
  });
  registerPullRequestRoutes(app, {
    pullRequests: options
      ? {
          pullRequests: (principal, connectionId, query) =>
            options.modules.repositories.pullRequests(principal, connectionId, query),
        }
      : undefined,
    guards,
  });
  registerIssueRoutes(app, {
    issues: options
      ? {
          issues: (principal, connectionId, query) =>
            options.modules.repositories.issues(principal, connectionId, query),
          issue: (principal, connectionId, key, query) =>
            options.modules.repositories.issue(principal, connectionId, key, query),
          get issueCreateOptions() {
            return options.modules.repositories.issueCreateOptions;
          },
          get createIssue() {
            return options.modules.repositories.createIssue;
          },
          get updateIssue() {
            return options.modules.repositories.updateIssue;
          },
          authorizeClose: (principal, connectionId, workItemKey) =>
            options.modules.operations.authorizeEffect(principal, {
              kind: 'close',
              connectionId,
              workItemKey,
            }),
          closeIssue: (principal, connectionId, workItemKey, body) =>
            options.modules.repositories.closeIssue(principal, connectionId, workItemKey, body),
          get draftIssue() {
            return options.modules.repositories.draftIssue;
          },
          get draftIssueField() {
            return options.modules.repositories.draftIssueField;
          },
          get uploadAttachment() {
            return options.modules.repositories.uploadAttachment;
          },
          get recheckAttachment() {
            return options.modules.repositories.recheckAttachment;
          },
          get cancelAttachment() {
            return options.modules.repositories.cancelAttachment;
          },
          get abandonAttachmentBatch() {
            return options.modules.repositories.abandonAttachmentBatch;
          },
          get previewAttachment() {
            return options.modules.repositories.previewAttachment;
          },
        }
      : undefined,
    guards,
    publicOrigin: options?.publicOrigin,
  });
  registerTaskRoutes(app, {
    tasks: options
      ? {
          tasks: (principal, connectionId, query) =>
            options.modules.tasks.tasks(principal, connectionId, query),
          activeSessions: (principal) => options.modules.tasks.activeSessions(principal),
          unlinkedSessions: (principal, query) =>
            options.modules.tasks.unlinkedSessions(principal, query),
          task: (principal, taskId) => options.modules.tasks.task(principal, taskId),
          activity: (principal, taskId, query) =>
            options.modules.tasks.activity(principal, taskId, query),
          options: (principal, connectionId, query) =>
            options.modules.tasks.options(principal, connectionId, query),
          statistics: (principal) => options.modules.tasks.statistics(principal),
          start: (principal, connectionId, body) =>
            options.modules.tasks.start(principal, connectionId, body),
          get cloudStatus() {
            return options.modules.tasks.cloudStatus;
          },
          get recordCloudOutcome() {
            return options.modules.tasks.recordCloudOutcome;
          },
          authorizeStart: (principal, connectionId, input) =>
            options.modules.operations.authorizeEffect(principal, {
              kind: 'start',
              connectionId,
              input,
            }),
          authorizeInput: (principal, taskId) =>
            options.modules.operations.authorizeEffect(principal, {
              kind: 'input',
              taskId,
            }),
          input: (principal, taskId, body) => options.modules.operations.input(principal, taskId, body),
          authorizeArchive: (principal, taskId) =>
            options.modules.operations.authorizeEffect(principal, {
              kind: 'archive',
              taskId,
            }),
          archive: (principal, taskId) => options.modules.operations.archive(principal, taskId),
        }
      : undefined,
    guards,
  });
  registerRunRoutes(app, {
    runs: () => modules().runs,
    guards,
    sseRegistry,
  });
  registerInsightsRoutes(app, {
    insights: () => {
      const ports = modules();
      if (ports.insights) return ports.insights;
      if (ports.runs?.insights && ports.runs?.insightsRuns) {
        return {
          insights: ports.runs.insights,
          insightsRuns: ports.runs.insightsRuns,
        };
      }
      return undefined;
    },
    guards,
  });
  registerJobRoutes(app, {
    jobs: () => modules().jobs,
    guards,
  });
}
