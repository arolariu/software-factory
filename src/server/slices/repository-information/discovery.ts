import type { Requester } from '../../../shared/core/types.js';
import type { InformationCommandDto, InformationDiscoveryDto, InformationPageDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { collectInventory } from './inventory.js';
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
  inventory: Awaited<ReturnType<typeof collectInventory>>;
  expires: number;
  shown: number;
}

function identity({ owner, id, key, generation, pin, head }: Binding) {
  return sha256Hex(canonicalJson([owner.id, id, key, generation, pin, head]));
}

export function discoveryCache() {
  const reviews = new Map<string, Review>();
  function current(ctx: Binding, fingerprint: string) {
    const review = reviews.get(identity(ctx));
    if (!review || review.expires <= Date.now() || review.fingerprint !== fingerprint) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    return review;
  }

  async function create(ctx: Binding & { reader: SourceReader }, signal: AbortSignal) {
    const binding = identity(ctx);
    const inventory = await collectInventory(ctx.reader, ctx.pin, signal);
    signal.throwIfAborted();
    const fingerprint = sha256Hex(canonicalJson([binding, inventory.digest, inventory.skipped]));
    const review = { binding, inventory, fingerprint, expires: Date.now() + 300_000, shown: 0 };
    reviews.delete(binding);
    let files = inventory.files.length;
    for (const other of [...reviews.values()].reverse()) {
      if (other.expires <= Date.now() || files + other.inventory.files.length > 100_000) reviews.delete(other.binding);
      else files += other.inventory.files.length;
    }
    if (reviews.size >= 8) reviews.delete(reviews.keys().next().value!);
    reviews.set(binding, review);
    return review;
  }

  return {
    clear: () => reviews.clear(),
    async discover(ctx: Binding & { reader: SourceReader }, signal: AbortSignal, page?: InformationPageDto): Promise<InformationDiscoveryDto> {
      const review = page ? current(ctx, page.fingerprint) : await create(ctx, signal);
      const { groups, skipped } = review.inventory;
      const offset = page?.offset ?? 0;
      if (page && (!Number.isInteger(offset) || offset < 0 || offset % 100 || offset >= groups.length || offset > review.shown)) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const end = Math.min(offset + 100, groups.length);
      review.shown = Math.max(end, review.shown);
      const { generation, head, pin: { ref, commit } } = ctx;
      return {
        generation, head, source: { ref, commit }, fingerprint: review.fingerprint, skipped,
        nextOffset: end < groups.length ? end : null, groups: groups.slice(offset, end).map(group => ({ ...group })),
      };
    },
    reviewed(ctx: Binding, { discovery, selected }: InformationCommandDto) {
      const review = current(ctx, discovery);
      if (!Array.isArray(selected) || !selected.length || selected.length > 5000 ||
        selected.some((position, i) => !Number.isInteger(position) || position < 0 || position >= review.shown ||
          (i > 0 && position <= selected[i - 1]!))) throw new ApiFailure('INVALID_REQUEST');
      return review.inventory;
    },
  };
}
