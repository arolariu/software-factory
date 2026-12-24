import type { onRequestAsyncHookHandler } from 'fastify';
import { isPageNavigation } from './navigation.js';
import { ApiFailure, sendProblem } from './problems.js';

const localNames = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * Answers only for the host in `publicOrigin`. Otherwise another site could point its own name at this server, and the
 * browser would let its pages read the replies. A page visit to another local name is sent to the right address.
 */
export function onlyForHost(publicOrigin: string): onRequestAsyncHookHandler {
  const { hostname, origin } = new URL(publicOrigin);
  return async (request, reply) => {
    const asked = URL.parse(`http://${request.headers.host}`)?.hostname ?? '';
    // Containers and load balancers check health by a local address.
    if (asked === hostname || request.routeOptions.url === '/healthz') return;
    if ([hostname, asked].every((name) => localNames.includes(name)) && isPageNavigation(request)) {
      return reply.redirect(`${origin}${request.url}`, 307);
    }
    return sendProblem(new ApiFailure('HOST_NOT_ALLOWED'), request, reply);
  };
}
