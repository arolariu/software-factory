import type { FastifyReply, FastifyRequest } from 'fastify';
import { PROBLEM_TYPE_URI } from '../../../shared/core/constants.js';
import type { ApiProblem } from '../../../shared/core/schemas.js';
import { recordSafeFailure } from '../telemetry/errors.js';
import { isTelemetryExcludedPath } from '../telemetry/fastify.js';
import { logEvent } from '../telemetry/logger.js';
import { API_PROBLEMS, NO_STORE_CACHE_CONTROL, PROBLEM_CONTENT_TYPE } from './constants.js';

/** Machine-readable problem code registered in {@link API_PROBLEMS}. */
export type ProblemCode = keyof typeof API_PROBLEMS;

/** Structured validation failure attached to `422` problem responses. */
interface FieldError {
  field: string;
  code: string;
}

/**
 * Domain error carrying a machine-readable {@link ProblemCode} that {@link sendProblem}
 * serializes into an RFC 9457 `application/problem+json` response without leaking internal text.
 */
export class ApiFailure extends Error {
  readonly code: ProblemCode;
  readonly retryAfter: number | undefined;
  readonly fields: readonly FieldError[] | undefined;
  readonly existingId: string | undefined;
  effectState: 'failed' | 'uncertain' | undefined;

  constructor(
    code: ProblemCode,
    retryAfter?: number,
    fields?: readonly FieldError[],
    existingId?: string,
  ) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
    this.fields = fields;
    this.existingId = existingId;
  }
}

/**
 * Fastify error handler converting {@link ApiFailure}, client 4xx validation errors, and unexpected
 * faults into `no-store` `application/problem+json` payloads while recording correlated telemetry.
 */
export function sendProblem(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const failure = error instanceof ApiFailure ? error : undefined;
  const inputError =
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    error.statusCode >= 400 &&
    error.statusCode < 500;
  const code: ProblemCode = failure?.code ?? (inputError ? 'INVALID_REQUEST' : 'INTERNAL_ERROR');
  const [status, title] = API_PROBLEMS[code];
  if (!isTelemetryExcludedPath(request.url)) {
    if (status >= 500) {
      recordSafeFailure(failure ?? error, 'error', {
        'http.response.status_code': status,
        'error.code': code,
      });
    } else {
      logEvent(
        'warn',
        'HTTP_CLIENT_PROBLEM',
        {
          'http.response.status_code': status,
          'error.code': code,
          'reason.code': code,
        },
        failure,
      );
    }
  }
  if (
    failure?.code === 'RATE_LIMITED' &&
    failure.retryAfter !== undefined &&
    Number.isSafeInteger(failure.retryAfter) &&
    failure.retryAfter >= 0
  ) {
    reply.header('Retry-After', failure.retryAfter);
  }
  if (failure?.effectState) reply.header('X-Effect-State', failure.effectState);
  const body: ApiProblem = { type: PROBLEM_TYPE_URI, title, status, code, requestId: request.id };
  if (failure?.fields?.length) body.fields = [...failure.fields];
  if (failure?.existingId !== undefined) body.existingId = failure.existingId;
  return reply.header('Cache-Control', NO_STORE_CACHE_CONTROL).code(status).type(PROBLEM_CONTENT_TYPE).send(body);
}

/** {@link sendProblem} for Fastify's `errorHandler` and `frameworkErrors`, which expect nothing back. */
export function problemHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  void sendProblem(error, request, reply);
}
