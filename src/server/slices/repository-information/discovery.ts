import { randomUUID } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { InformationDiscoveryDto, InformationPageDto, InformationSelectionDto, PackPlanDto } from '../../../shared/slices/repository-information/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { collectInventory, groupId } from './inventory.js';
import { policyVersion } from './policy.js';
import type { SourceObservation, SourcePin, SourceReader } from './types.js';

interface Binding {
  owner: Requester;
  id: string;
  key: string;
  generation: number;
  pin: SourcePin;
  head: string | null;
  host?: string;
  author?: string;
  writable?: boolean | undefined;
  session?: string | undefined;
  recipe?: string;
  settingsDigest?: string;
  formats?: readonly string[] | null;
}

type Observation = Pick<Binding, 'generation' | 'host' | 'author' | 'writable' | 'recipe' | 'settingsDigest'> &
  Partial<Pick<Binding, 'key' | 'pin' | 'head'>>;

interface Review {
  ownerId: string;
  connectionId: string;
  generation: number;
  binding: ReturnType<typeof identity>;
  session: string;
  fingerprint: string;
  retryDigest: string;
  scopeDigest: string;
  inventory: Awaited<ReturnType<typeof collectInventory>>;
  expires: number;
  shown: number;
  inspection?: number;
  approval?: { selection: string; digest: string; view: PackPlanDto };
}

function identity({ host, generation, author, writable, key, pin, head, recipe, settingsDigest,
  ref = pin?.ref }: Partial<Observation> & SourceObservation) {
  const access = generation === undefined ? undefined : sha256Hex(canonicalJson([host ?? 'local', generation, author ?? '', policyVersion]));
  return { access, writable, ref: ref && sha256Hex(ref), source: pin && sha256Hex(canonicalJson([key, pin])), head, recipe, settingsDigest };
}

export function bindingDigest(ctx: Binding) {
  return sha256Hex(canonicalJson([ctx.owner.id, ctx.id, identity(ctx)]));
}

function matches({ binding }: Review, observed: Review['binding']) {
  // An unread ref is unknown, not the same as an observed missing branch.
  return (observed.access === undefined || binding.access === observed.access) &&
    (observed.recipe === undefined || binding.recipe === observed.recipe) &&
    (observed.settingsDigest === undefined || binding.settingsDigest === observed.settingsDigest) &&
    (observed.writable === undefined || binding.writable === observed.writable) &&
    (observed.ref === undefined || binding.ref === observed.ref) &&
    (observed.source === undefined || binding.source === observed.source) &&
    (observed.head === undefined || binding.head === observed.head);
}

function validSelection(review: Review, selected: number[]) {
  return Array.isArray(selected) && selected.length > 0 && selected.length <= 5000 &&
    selected.every((position, i) => Number.isInteger(position) && position >= 0 && position < review.shown &&
      (i === 0 || position > selected[i - 1]!));
}

export function discoveryCache(readScope: (ctx: Binding) => { digest: string; groups: readonly string[] }) {
  const reviews = new Map<string, Review>();
  function current(ctx: Binding, fingerprint: string) {
    const review = reviews.get(fingerprint);
    if (!review || review.ownerId !== ctx.owner.id || review.connectionId !== ctx.id) throw new ApiFailure('ACTION_UNAVAILABLE');
    if (review.expires <= Date.now() || !matches(review, identity(ctx)) || review.session !== sha256Hex(ctx.session ?? '') ||
      review.scopeDigest !== readScope(ctx).digest) {
      reviews.delete(fingerprint);
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    return review;
  }

  async function create(ctx: Binding & { reader: SourceReader }, signal: AbortSignal) {
    const binding = identity(ctx);
    const { digest: scopeDigest, groups } = readScope(ctx);
    const inventory = await collectInventory(ctx.reader, ctx.pin, signal, undefined, ctx.formats);
    signal.throwIfAborted();
    if (scopeDigest !== readScope(ctx).digest) throw new ApiFailure('ACTION_UNAVAILABLE');
    const approved = new Set(groups);
    for (const group of inventory.groups) group.approved = approved.has(groupId(group));
    const session = sha256Hex(ctx.session ?? '');
    const retryDigest = sha256Hex(canonicalJson([ctx.owner.id, ctx.id, binding, session, inventory.digest, inventory.skipped]));
    // Equal inputs may reuse refused staging, never another review's lifetime or page cursor.
    const fingerprint = sha256Hex(canonicalJson([retryDigest, scopeDigest, randomUUID()]));
    const now = Date.now();
    const review = { ownerId: ctx.owner.id, connectionId: ctx.id, generation: ctx.generation, binding, session, inventory, fingerprint, retryDigest,
      scopeDigest, expires: now + 300_000, shown: 0 };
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
    invalidate(id: string) {
      for (const review of reviews.values()) if (review.connectionId === id) reviews.delete(review.fingerprint);
    },
    localFiles(owner: Requester, id: string, session: string | undefined, { discovery, selected }: InformationSelectionDto) {
      const review = reviews.get(discovery);
      if (!review || review.ownerId !== owner.id || review.connectionId !== id || review.session !== sha256Hex(session ?? '') ||
        review.expires <= Date.now() || !validSelection(review, selected)) return;
      const formats = new Set(selected.map(position => review.inventory.groups[position]!.format));
      if (!review.inventory.catalog.some(pack => formats.has(pack.id) && pack.files.length)) return;
      const inspection = review.inspection;
      return {
        generation: review.generation,
        inventory: review.inventory,
        confirm() {
          if (review.inspection !== inspection || reviews.get(discovery) !== review) throw new ApiFailure('ACTION_UNAVAILABLE');
        },
      };
    },
    retire(owner: Requester, id: string, { fresh, session }: { fresh?: Observation | SourceObservation; session?: string } = {}) {
      // Status and recovery observe revisions too, but are not tied to a review's session.
      const binding = fresh && identity(fresh);
      for (const review of reviews.values()) {
        if (session && review.session !== sha256Hex(session)) continue;
        if (review.ownerId === owner.id && review.connectionId === id && (!binding || !matches(review, binding))) {
          reviews.delete(review.fingerprint);
        }
      }
    },
    async discover(ctx: Binding & { reader: SourceReader; requiresModel?: boolean },
      signal: AbortSignal, page?: InformationPageDto): Promise<InformationDiscoveryDto> {
      const review = page ? current(ctx, page.fingerprint) : await create(ctx, signal);
      const { groups, skipped, oversized, detected } = review.inventory;
      const offset = page?.offset ?? 0;
      if (page && (!Number.isInteger(offset) || offset < 0 || offset % 100 || offset >= groups.length || offset > review.shown)) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const end = Math.min(offset + 100, groups.length);
      review.shown = Math.max(end, review.shown);
      const { generation, head, pin: { ref, commit } } = ctx;
      return {
        generation, head, source: { ref, commit }, fingerprint: review.fingerprint, skipped, detected,
        ...(oversized.count > 0 && { oversized: { ...oversized } }),
        nextOffset: end < groups.length ? end : null, groups: groups.slice(offset, end).map(group => {
          const pack = review.inventory.catalog.find(pack => pack.id === group.format)!;
          return { ...group, label: pack.label, requiresPack: ctx.requiresModel || pack.files.length > 0 };
        }),
      };
    },
    reviewed(ctx: Binding, { discovery, selected, action }: InformationSelectionDto) {
      const review = current(ctx, discovery);
      const inspection = review.inspection;
      if (!validSelection(review, selected)) throw new ApiFailure('INVALID_REQUEST');
      const groups = selected.map(position => groupId(review.inventory.groups[position]!));
      const selection = sha256Hex(canonicalJson([discovery, action, selected, review.scopeDigest]));
      return {
        inventory: review.inventory, retryDigest: review.retryDigest, scopeDigest: review.scopeDigest, groups,
        inspect(ticket: number) {
          if (ticket <= (review.inspection ?? 0)) throw new ApiFailure('ACTION_UNAVAILABLE');
          review.inspection = ticket;
          delete review.approval;
          return (fresh: Binding, view: PackPlanDto) => {
            if (review.inspection !== ticket || current(fresh, discovery) !== review) throw new ApiFailure('ACTION_UNAVAILABLE');
            const digest = sha256Hex(canonicalJson([selection, view.digest, randomUUID()]));
            review.approval = { selection, digest, view };
            return { ...view, digest };
          };
        },
        consume(digest: string) {
          const approval = review.approval;
          if (!approval || approval.selection !== selection || approval.digest !== digest) throw new ApiFailure('ACTION_UNAVAILABLE');
          delete review.approval;
          return approval.view;
        },
        confirm(fresh: Binding) {
          if (current(fresh, discovery) !== review || inspection !== review.inspection) throw new ApiFailure('ACTION_UNAVAILABLE');
        },
        check() {
          if (review.expires <= Date.now() || !reviews.has(discovery) || inspection !== review.inspection) {
            throw new Error('PACK_REVIEW_CHANGED');
          }
        },
      };
    },
  };
}
