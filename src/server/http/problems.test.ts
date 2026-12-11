import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { ApiFailure, sendProblem } from './problems.js';

async function problemFor(failure: ApiFailure) {
  const app = Fastify();
  app.setErrorHandler(sendProblem);
  app.get('/', () => { throw failure; });
  try {
    return await app.inject('/');
  } finally {
    await app.close();
  }
}

it('includes field errors only when a failure has them', async () => {
  const invalid = await problemFor(new ApiFailure('INVALID_SKILL', undefined, [{ field: 'name', code: 'NAME_INVALID' }]));
  expect(invalid.statusCode).toBe(422);
  expect(invalid.headers['content-type']).toContain('application/problem+json');
  expect(invalid.json()).toEqual({
    type: 'about:blank', title: 'Skill is invalid', status: 422, code: 'INVALID_SKILL', requestId: expect.any(String),
    fields: [{ field: 'name', code: 'NAME_INVALID' }],
  });
  const changed = await problemFor(new ApiFailure('SKILL_CHANGED'));
  expect(changed.statusCode).toBe(409);
  expect(changed.json()).not.toHaveProperty('fields');
  expect((await problemFor(new ApiFailure('INVALID_SKILL', undefined, []))).json()).not.toHaveProperty('fields');
});

it('returns the existing ID only when a failure has one', async () => {
  const taken = await problemFor(new ApiFailure('SKILL_NAME_TAKEN', undefined, undefined, 'skill-1'));
  expect(taken.statusCode).toBe(409);
  expect(taken.json()).toMatchObject({ code: 'SKILL_NAME_TAKEN', existingId: 'skill-1' });
  expect((await problemFor(new ApiFailure('SKILL_NAME_TAKEN'))).json()).not.toHaveProperty('existingId');
});

it('marks recorded effect failures without marking ordinary problems', async () => {
  const failed = new ApiFailure('RATE_LIMITED');
  failed.effectFailed = true;
  expect((await problemFor(failed)).headers['x-effect-state']).toBe('failed');
  expect((await problemFor(new ApiFailure('RATE_LIMITED'))).headers['x-effect-state']).toBeUndefined();
});

it('maps artifact branch conflict codes to 409 problem responses', async () => {
  const drifted = await problemFor(new ApiFailure('ARTIFACT_BRANCH_DRIFTED'));
  expect(drifted.statusCode).toBe(409);
  expect(drifted.json()).toMatchObject({
    status: 409,
    code: 'ARTIFACT_BRANCH_DRIFTED',
    title: 'Artifact branch has drifted',
  });

  const recovery = await problemFor(new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY'));
  expect(recovery.statusCode).toBe(409);
  expect(recovery.json()).toMatchObject({
    status: 409,
    code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY',
    title: 'Artifact branch needs recovery',
  });
});

it('maps scheduled job problem codes to their expected HTTP statuses', async () => {
  const cases = [
    ['JOB_NAME_TAKEN', 409],
    ['JOB_CHANGED', 409],
    ['JOB_RUN_ALREADY_ACTIVE', 409],
    ['JOB_INVALID_YAML', 422],
    ['JOB_DRAFT_ALREADY_RESOLVED', 409],
  ] as const;

  for (const [code, expectedStatus] of cases) {
    const response = await problemFor(new ApiFailure(code));
    expect(response.statusCode).toBe(expectedStatus);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ status: expectedStatus, code });
  }
});
