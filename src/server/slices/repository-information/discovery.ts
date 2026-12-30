import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { InformationCommandDto, InformationDiscoveryDto, InformationPageDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { collectInventory, groupId } from './inventory.js';
import type { SourcePin, SourceReader } from './types.js';

interface Binding {
  owner: Requester;
  id: string;
  key: string;
  generation: number;
  pin: SourcePin;
  head: string | null;
}

interface Review {
  binding: string;
  fingerprint: string;
  retryDigest: string;
  scopeDigest: string;
  inventory: Awaited<ReturnType<typeof collectInventory>>;
  expires: number;
  shown: number;
}

export function bindingDigest({ owner, id, key, generation, pin, head }: Binding) {
  return sha256Hex(canonicalJson([owner.id, id, key, generation, pin, head]));
}

export function discoveryCache(readScope: (ctx: Binding) => { digest: string; groups: readonly string[] }) {
  const reviews = new Map<string, Review>();
  function current(ctx: Binding, fingerprint: string) {
    const review = reviews.get(fingerprint);
    if (!review || review.expires <= Date.now() || review.binding !== bindingDigest(ctx) || review.scopeDigest !== readScope(ctx).digest) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    return review;
  }

  async function create(ctx: Binding & { reader: SourceReader }, signal: AbortSignal) {
    const binding = bindingDigest(ctx);
    const { digest: scopeDigest, groups } = readScope(ctx);
    const inventory = await collectInventory(ctx.reader, ctx.pin, signal);
    signal.throwIfAborted();
    if (scopeDigest !== readScope(ctx).digest) throw new ApiFailure('ACTION_UNAVAILABLE');
    const approved = new Set(groups);
    for (const group of inventory.groups) group.approved = approved.has(groupId(group));
    const retryDigest = sha256Hex(canonicalJson([binding, inventory.digest, inventory.skipped]));
    // Equal inputs may reuse refused staging, never another review's lifetime or page cursor.
    const fingerprint = sha256Hex(canonicalJson([retryDigest, scopeDigest, randomUUID()]));
    const now = Date.now();
    const review = { binding, inventory, fingerprint, retryDigest, scopeDigest, expires: now + 300_000, shown: 0 };
    let files = inventory.files.length;
    for (const other of [...reviews.values()].reverse()) {
      if (other.expires <= now || files + other.inventory.files.length > 100_000) reviews.delete(other.fingerprint);
      else files += other.inventory.files.length;
    }
    if (reviews.size >= 8) reviews.delete(reviews.keys().next().value!);
    reviews.set(fingerprint, review);
    return review;
  }

  return {
    clear: () => reviews.clear(),
    async discover(ctx: Binding & { reader: SourceReader }, signal: AbortSignal, page?: InformationPageDto): Promise<InformationDiscoveryDto> {
      const review = page ? current(ctx, page.fingerprint) : await create(ctx, signal);
      const { groups, skipped, oversized } = review.inventory;
      const offset = page?.offset ?? 0;
      if (page && (!Number.isInteger(offset) || offset < 0 || offset % 100 || offset >= groups.length || offset > review.shown)) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const end = Math.min(offset + 100, groups.length);
      review.shown = Math.max(end, review.shown);
      const { generation, head, pin: { ref, commit } } = ctx;
      return {
        generation, head, source: { ref, commit }, fingerprint: review.fingerprint, skipped,
        ...(oversized.count > 0 && { oversized: { ...oversized } }),
        nextOffset: end < groups.length ? end : null, groups: groups.slice(offset, end).map(group => ({ ...group })),
      };
    },
    reviewed(ctx: Binding, { discovery, selected }: InformationCommandDto) {
      const review = current(ctx, discovery);
      if (!Array.isArray(selected) || !selected.length || selected.length > 5000 ||
        selected.some((position, i) => !Number.isInteger(position) || position < 0 || position >= review.shown ||
          (i > 0 && position <= selected[i - 1]!))) throw new ApiFailure('INVALID_REQUEST');
      const groups = selected.map(position => groupId(review.inventory.groups[position]!));
      return { inventory: review.inventory, retryDigest: review.retryDigest, scopeDigest: review.scopeDigest, groups };
    },
  };
}
