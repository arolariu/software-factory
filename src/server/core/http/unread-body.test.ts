import { once } from 'node:events';
import { connect } from 'node:net';
import { pipeline } from 'node:stream/promises';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { limitUnreadBody } from './unread-body.js';

it('reads a refused upload up to the limit of its route, so that the browser sees the refusal', async () => {
  const app = Fastify();
  app.addHook('onSend', async (request) => limitUnreadBody(request));
  for (const bodyLimit of [1_000_000, 20_000_000]) {
    app.post(`/${bodyLimit}`, { bodyLimit, onRequest: async (_request, reply) => reply.code(401).send() }, () => 'saved');
  }
  const port = Number(new URL(await app.listen({ port: 0, host: '127.0.0.1' })).port);

  async function upload(path: string) {
    const socket = connect(port, '127.0.0.1');
    socket.write(`POST ${path} HTTP/1.1\r\nHost: factory\r\nTransfer-Encoding: chunked\r\n\r\n`);
    const reply = String(await once(socket, 'data'));
    const chunk = `10000\r\n${' '.repeat(65_536)}\r\n`;
    const accepted = await pipeline(function* () { for (let sent = 0; sent < 160; sent += 1) yield chunk; }, socket).then(() => true, () => false);
    return [reply.slice(0, 12), accepted];
  }
  try {
    expect(await upload('/1000000')).toEqual(['HTTP/1.1 401', false]);
    expect(await upload('/20000000')).toEqual(['HTTP/1.1 401', true]);
  } finally {
    await app.close();
  }
});
