import type { FastifyRequest } from 'fastify';

/**
 * Ends the connection once a body that nobody reads goes past the route's limit. After the reply, Node keeps reading
 * such a body and throws it away, so a stranger could send forever.
 */
export function limitUnreadBody({ raw, routeOptions }: FastifyRequest): void {
  if (raw.complete) return;
  let left = routeOptions.bodyLimit!;
  raw.on('data', (chunk: Buffer) => {
    left -= chunk.length;
    if (left < 0) raw.destroy();
  });
}
