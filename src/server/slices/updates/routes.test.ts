import Fastify, { type FastifyInstance } from 'fastify';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UpdateDto } from '../../../shared/slices/updates/schemas.js';
import { UpdateSchema } from '../../../shared/slices/updates/schemas.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { sendProblem } from '../../core/http/problems.js';
import type { UpdatesPort } from './module.js';
import { registerUpdatesRoutes } from './routes.js';

const origin = 'https://factory.example';
const owner = { cookie: 'factory_session=session-one' };
const change = { ...owner, origin, 'x-csrf-token': 'test-token' };

const known: UpdateDto = {
  kind: 'web',
  current: '0.3.1',
  latest: '0.4.0',
  available: true,
  releaseUrl: 'https://github.com/arolariu/software-factory/releases/tag/v0.4.0',
  command: 'bash scripts/update.sh v0.4.0',
  checkedAt: '2026-12-25T12:00:00.000Z',
};
const fresh: UpdateDto = { ...known, checkedAt: '2026-12-25T13:00:00.000Z' };

function stubPort() {
  return {
    read: vi.fn(() => known),
    checkNow: vi.fn(async () => fresh),
    offered: vi.fn(() => '0.4.0'),
    start: vi.fn(),
    stop: vi.fn(),
  } satisfies UpdatesPort;
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

async function open(updates: UpdatesPort): Promise<FastifyInstance> {
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  apps.push(app);
  app.setErrorHandler(sendProblem);
  registerUpdatesRoutes(app, {
    updates,
    guards: createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? { id: 'user-one' } : null),
      verifyCsrf: (sid, token) => sid === 'session-one' && token === 'test-token',
    }),
  });
  await app.ready();
  return app;
}

describe('the update routes', () => {
  it('refuse someone who is not signed in', async () => {
    const port = stubPort();
    const app = await open(port);

    expect((await app.inject('/api/updates')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/updates/check', headers: { origin } })).statusCode).toBe(401);
    expect(port.read).not.toHaveBeenCalled();
    expect(port.checkNow).not.toHaveBeenCalled();
  });

  it('tell the owner what is known without asking GitHub', async () => {
    const port = stubPort();
    const app = await open(port);

    const reply = await app.inject({ url: '/api/updates', headers: owner });

    expect(reply.statusCode).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.json()).toEqual(known);
    expect(Value.Check(UpdateSchema, reply.json())).toBe(true);
    expect(port.checkNow).not.toHaveBeenCalled();
  });

  it('check on request, and only with the token', async () => {
    const port = stubPort();
    const app = await open(port);

    const refused = await app.inject({ method: 'POST', url: '/api/updates/check', headers: { ...owner, origin } });
    expect(refused.statusCode).toBe(403);
    expect(port.checkNow).not.toHaveBeenCalled();

    const reply = await app.inject({ method: 'POST', url: '/api/updates/check', headers: change });

    expect(reply.statusCode).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.json()).toEqual(fresh);
    expect(port.checkNow).toHaveBeenCalledTimes(1);
  });
});
