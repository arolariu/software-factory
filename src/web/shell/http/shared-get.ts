import type { Read } from './pending.js';

interface Flight {
  controller: AbortController;
  response: Promise<Response>;
  subscribers: number;
}

const pending = new Map<string, Flight>();
const sharedPath = /^\/api\/(?:me|connections|copilot\/accounts|runners|settings\/(?:agents|plugins|skills|mcp-servers)(?:\?archived=(?:true|false))?)$/;

export function canShareGet(path: string, init: RequestInit): boolean {
  return sharedPath.test(path) && (init.method ?? 'GET') === 'GET' &&
    Object.keys(init).every((key) => key === 'signal' || key === 'method');
}

/** Forget the previous authority before another request for the same URL can join it. */
export function retireReads() {
  for (const flight of pending.values()) flight.controller.abort();
  pending.clear();
}

export async function shareGet(path: string, signal: AbortSignal, read: Read<Response>): Promise<Response> {
  signal.throwIfAborted();
  let flight = pending.get(path);
  if (!flight) {
    const controller = new AbortController();
    const response = read(controller.signal).finally(() => {
      if (pending.get(path)?.controller === controller) pending.delete(path);
    });
    flight = { controller, response, subscribers: 0 };
    pending.set(path, flight);
  }
  flight.subscribers++;
  const lifetime = AbortSignal.any([signal, flight.controller.signal]);
  const cancelled = Promise.withResolvers<never>();
  const release = () => {
    if (--flight.subscribers === 0 && pending.get(path) === flight) {
      pending.delete(path);
      flight.controller.abort();
    }
  };
  const abort = () => {
    release();
    cancelled.reject(lifetime.reason);
  };
  lifetime.addEventListener('abort', abort, { once: true });
  try {
    const response = await Promise.race([flight.response, cancelled.promise]);
    lifetime.throwIfAborted();
    return flight.subscribers === 1 ? response : response.clone();
  } finally {
    lifetime.removeEventListener('abort', abort);
    if (!lifetime.aborted) release();
  }
}
