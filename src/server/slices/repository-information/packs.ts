import { lstat, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { maxLanguageBytes, maxPackStorageBytes } from '../../../shared/slices/repository-information/limits.js';
import type { PackPlanDto } from '../../../shared/slices/repository-information/schemas.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { languagePacks } from './catalog.js';
import { defaultRecipe, recipes } from './model-catalog.js';
import { checkPin, createDownload, discard, inventory, modelHosts, prepareStorage, publishBatch, verified } from './pack-download.js';
import type { Pack, PackFile } from './types.js';

interface Review {
  packs: Pack[];
  missing: PackFile[];
  digest: string;
  display: string;
  expires: number;
}

interface Transfer {
  controller: AbortController;
  waiters: number;
  bytes: number;
  download?: ReturnType<typeof createDownload>;
  result?: Promise<string>;
}

function catalog(release: readonly Pack[]) {
  const packs = new Map(release.map(pack => [pack, structuredClone(pack)]));
  const pins = new Map<string, PackFile>();
  const approved = new Set<string>();
  const ids = new Set<string>();
  for (const pack of packs.values()) {
    if (ids.has(pack.id) || ids.size >= 64) throw new Error('INVALID_PACK');
    ids.add(pack.id);
    if (pack.files.some(file => file.kind) && pack.files.reduce((n, file) => n + file.bytes, 0) > 600 * 1024 ** 2) {
      throw new Error('PACK_FULL');
    }
    for (const file of pack.files) {
      checkPin(file);
      const prior = pins.get(file.sha256);
      const shared = prior?.kind && file.kind && prior.name === file.name && prior.bytes === file.bytes && prior.license === file.license;
      if (prior && !shared && canonicalJson(prior) !== canonicalJson(file)) throw new Error('INVALID_PACK');
      approved.add(canonicalJson(file));
      pins.set(file.sha256, file);
    }
  }
  if (pins.size > 128) throw new Error('INVALID_PACK');
  return {
    pins,
    select(input: readonly Pack[]) {
      if (input.length > packs.size || new Set(input).size !== input.length) throw new Error('INVALID_PACK');
      return input.map(pack => {
        const selected = packs.get(pack);
        if (!selected) throw new Error('INVALID_PACK');
        return selected;
      }).sort((a, b) => a.id < b.id ? -1 : 1);
    },
    resolve(file: PackFile) {
      const pin = pins.get(file.sha256);
      if (!pin || !approved.has(canonicalJson(file))) throw new Error('INVALID_PACK');
      return pin;
    },
  };
}

async function inspect(packs: readonly Pack[], current: Awaited<ReturnType<typeof inventory>>, signal?: AbortSignal,
  supplied?: (sha256: string) => boolean, removal = false) {
  const unique = new Map<string, PackFile>();
  for (const pack of packs) for (const file of pack.files) unique.set(file.sha256, file);
  if ([...unique.values()].reduce((sum, file) => sum + file.bytes, 0) > maxPackStorageBytes) throw new Error('PACK_FULL');
  if ([...unique.values()].reduce((sum, file) => sum + (file.kind ? 0 : file.bytes), 0) > maxLanguageBytes) throw new Error('PACK_FULL');
  const files: PackPlanDto['files'] = [];
  let missingBytes = 0;
  for (const file of unique.values()) {
    const { name, source, license, bytes, revision, sha256 } = file;
    const path = current.paths.get(sha256);
    if (path && !removal) await verified(path, file, signal);
    // A concurrent approved transfer may have supplied this file after we joined the queue.
    const installed = !!path && !supplied?.(sha256);
    if (!installed) missingBytes += bytes;
    const packIds = packs.filter(pack => pack.files.some(entry => entry.sha256 === sha256)).map(pack => pack.id);
    files.push({ name, source, host: new URL(file.url).hostname, revision, license, bytes, packIds, installed });
  }
  const redirectHosts = [...unique.values()].some(file => file.kind) ? [...modelHosts] : undefined;
  const digest = sha256Hex(canonicalJson([packs, files, redirectHosts ?? []]));
  const view: PackPlanDto = {
    digest, packs: packs.map(({ id, label, version }) => ({ id, label, version })),
    ...(redirectHosts && { redirectHosts }),
    files, missingBytes, storageBytes: missingBytes,
  };
  return { view, files: [...unique.values()] };
}

/** Register interest before queuing, but only the writer can start a download. */
function transfers(root: string, fetcher: typeof fetch) {
  const pending = new Map<string, Transfer>();
  let active: Transfer | undefined;
  function start(transfer: Transfer) {
    let held = 0;
    for (const item of pending.values()) if (item.result) held += item.bytes;
    if (held + transfer.bytes > maxPackStorageBytes) throw new Error('PACK_FULL');
    if (transfer.download) return transfer.download;
    // A late waiter can outlive the initiator, but cannot extend the transfer's own deadline.
    const signal = AbortSignal.any([transfer.controller.signal, AbortSignal.timeout(240_000)]);
    transfer.download = createDownload(root, fetcher, signal);
    return transfer.download;
  }

  return (files: readonly PackFile[], signal: AbortSignal) => {
    const claims = new Map<string, Transfer>();
    const retired: Transfer[] = [];
    for (const { sha256, bytes } of files) {
      const item = pending.get(sha256) ?? { controller: new AbortController(), waiters: 0, bytes };
      item.waiters++;
      pending.set(sha256, item);
      claims.set(sha256, item);
    }
    return {
      staged: (file: PackFile) => !!claims.get(file.sha256)?.result,
      async acquire(file: PackFile, revalidate: () => Promise<void>, check: () => void) {
        signal.throwIfAborted();
        const item = claims.get(file.sha256)!;
        const existing = item.result;
        async function authorize<T>(send: () => Promise<T>) {
          try {
            signal.throwIfAborted();
            await revalidate();
            check();
            signal.throwIfAborted();
          } catch (error) {
            // Failed authority belongs to this writer, not to the shared transfer.
            if (!existing) delete item.result;
            throw error;
          }
          return send();
        }
        active = item;
        try {
          if (existing) return await authorize(() => existing);
          const download = start(item);
          item.result = download(file, authorize);
          return await item.result;
        } finally { active = undefined; }
      },
      release() {
        let interest: 'shared' | 'last' | undefined;
        for (const [key, item] of claims) {
          if (item === active) interest = item.waiters > 1 ? 'shared' : 'last';
          if (--item.waiters) continue;
          pending.delete(key);
          retired.push(item);
          if (signal.aborted) item.controller.abort(signal.reason);
        }
        claims.clear();
        return interest;
      },
      async clean() {
        for (const item of retired) {
          const path = await item.result?.catch(() => undefined);
          if (path) await discard(dirname(path));
        }
      },
    };
  };
}

/** Limit admission by plan, but dispatch and recheck every waiter's own approval. */
function writer(root: string, fetcher: typeof fetch) {
  const claim = transfers(root, fetcher);
  const jobs = new Map<string | symbol, number>();
  let tail = Promise.resolve();
  let writing: Promise<void>;
  return {
    busy: () => jobs.size > 0,
    run(review: Review | undefined, signal: AbortSignal,
      work: (signal: AbortSignal, files: ReturnType<typeof claim>) => Promise<void>) {
      signal.throwIfAborted();
      const key = review?.digest ?? Symbol();
      const count = jobs.get(key) ?? 0;
      if (count >= 8 || (!count && jobs.size >= 8)) throw new Error('PACK_BUSY');
      jobs.set(key, count + 1);
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      const files = claim(review?.missing ?? [], bounded);
      let started = false;
      const done = tail.then(async () => {
        try {
          bounded.throwIfAborted();
          started = true;
          writing = work(bounded, files);
          await writing;
          bounded.throwIfAborted();
        } finally {
          files.release();
          const remaining = jobs.get(key)! - 1;
          if (remaining) jobs.set(key, remaining);
          else jobs.delete(key);
          await files.clean();
        }
      });
      tail = done.catch(() => {});
      return new Promise<void>((resolve, reject) => {
        function cancel() {
          const interest = files.release();
          // A queued waiter can inherit the last claim on the writer's active stream.
          if (!started && interest === 'last') {
            const cancelled = () => reject(bounded.reason);
            void writing.then(cancelled, cancelled);
          } else if (!started || interest === 'shared') reject(bounded.reason);
        }
        bounded.addEventListener('abort', cancel, { once: true });
        void done.then(resolve, reject).finally(() => bounded.removeEventListener('abort', cancel));
      });
    },
  };
}

function requireApproval(review: Review | undefined, view: PackPlanDto): asserts review is Review {
  if (!review || Date.now() >= review.expires || canonicalJson(view) !== review.display) {
    throw new Error('PACK_REVIEW_CHANGED');
  }
}

/** The optional catalog is a server composition input, never part of a review or repository. */
export function packStore(root: string, fetcher: typeof fetch, release: readonly Pack[] = [...languagePacks, ...recipes]) {
  const authority = catalog(release);
  const reviews = new WeakMap<PackPlanDto, Review>();
  const live = new Map<string, number>();
  const queue = writer(root, fetcher);
  const acquired = new Map<string, number>();
  let sequence = 0;
  let ready: Promise<void> | undefined;
  let removing = false;

  async function scan(mode: 'read' | 'remove' = 'read') {
    await (ready ??= prepareStorage(root).catch(error => {
      ready = undefined;
      throw error;
    }));
    const current = await inventory(root, authority.pins);
    if (mode !== 'remove' && (current.bytes > maxPackStorageBytes || current.language > maxLanguageBytes)) throw new Error('PACK_FULL');
    return current;
  }

  async function plan(input: readonly Pack[]): Promise<PackPlanDto> {
    const packs = authority.select(input);
    const { view, files } = await inspect(packs, await scan());
    const missing = files.filter((_, i) => !view.files[i]!.installed);
    reviews.set(view, { packs, missing, digest: view.digest, display: canonicalJson(view), expires: Date.now() + 300_000 });
    return view;
  }

  async function storage() {
    const current = await scan('remove');
    const valid = new Set<string>();
    for (const [key, path] of current.paths) {
      try {
        await verified(path, authority.pins.get(key)!);
        valid.add(key);
      } catch (error) {
        if (!(error instanceof Error && error.message === 'INVALID_PACK')) throw error;
      }
    }
    return { bytes: current.bytes, language: current.language, valid, present: current.sizes,
      busy: (key: string) => queue.busy() || removing || live.has(key) };
  }

  async function removalPlan(pack: Pack) {
    const { view } = await inspect(authority.select([pack]), await scan('remove'), undefined, undefined, true);
    return view;
  }

  async function install(view: PackPlanDto, signal: AbortSignal, beforeFile?: (completed: number) => Promise<void>,
    checkOwner?: (phase: 'request' | 'publish') => void) {
    const review = reviews.get(view);
    requireApproval(review, view);
    if (removing) throw new Error('PACK_BUSY');
    const joined = sequence;
    try {
      await queue.run(review, signal, async (bounded, files) => {
        const current = await scan();
        const checked = await inspect(review.packs, current, bounded, key => (acquired.get(key) ?? 0) > joined);
        requireApproval(review, view);
        if (checked.view.digest !== review.digest) throw new Error('PACK_REVIEW_CHANGED');
        let completed = 0;
        async function revalidate() {
          if (beforeFile) await beforeFile(completed);
          for (const reused of checked.files) {
            const path = current.paths.get(reused.sha256);
            if (path) await verified(path, reused, bounded);
          }
        }
        function check() {
          requireApproval(review, view);
          checkOwner?.('request');
        }
        await publishBatch(root, { staged: files.staged, check: () => checkOwner?.('publish'), async acquire(file) {
          const bytes = await files.acquire(file, revalidate, check);
          completed++;
          return bytes;
        } }, checked.files, current, bounded);
        for (const { sha256 } of checked.files) {
          if (!current.paths.has(sha256)) acquired.set(sha256, ++sequence);
        }
      });
    } finally { reviews.delete(view); }
  }

  async function seed(input: readonly Pack[], source: string, signal: AbortSignal) {
    if (removing) throw new Error('PACK_BUSY');
    const packs = authority.select(input);
    await queue.run(undefined, signal, async bounded => {
      const current = await scan();
      const { files } = await inspect(packs, current, bounded);
      const extras: string[] = [];
      for (const recipe of recipes.filter(pack => input.includes(pack))) {
        await verified(join(source, 'LICENSE.txt'), recipe.notice, bounded);
        extras.push('LICENSE.txt');
        const metadata = join(source, 'assets.json');
        if (recipe === defaultRecipe && await lstat(metadata, { throwIfNoEntry: false })) {
          await verified(metadata, { bytes: 1011, sha256: 'fbdac4c1249bd587500f4b6c953c1ffa6e93bb60846fd00682ab562cf403e8d6' }, bounded);
          extras.push('assets.json');
        }
      }
      await publishBatch(root, { source, extras }, files, current, bounded);
      sequence++;
    });
  }

  async function lease(file: PackFile, signal?: AbortSignal, read = true) {
    const pin = authority.resolve(file);
    if (removing) throw new Error('PACK_BUSY');
    const key = pin.sha256;
    live.set(key, (live.get(key) ?? 0) + 1);
    let held = true;
    function release() {
      if (!held) return;
      held = false;
      const count = live.get(key)! - 1;
      if (count) live.set(key, count);
      else live.delete(key);
    }
    try {
      const path = (await scan()).paths.get(key);
      if (!path) throw new Error('PACK_MISSING');
      const bytes = Buffer.alloc(read ? pin.bytes : 0);
      await verified(path, pin, signal, read ? bytes : undefined);
      signal?.throwIfAborted();
      return { bytes, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async function removeIdle(keys: string[], review?: { packs: Pack[]; digest: string; check(removed: number): void }) {
    if (queue.busy() || removing || keys.some(key => live.has(key))) throw new Error('PACK_BUSY');
    removing = true;
    try {
      const current = await scan('remove');
      if (review) {
        const { view } = await inspect(review.packs, current, undefined, undefined, true);
        if (view.digest !== review.digest) throw new Error('PACK_REVIEW_CHANGED');
      }
      const { paths } = current;
      let removed = 0;
      for (const key of keys) {
        const path = paths.get(key);
        if (!path) continue;
        review?.check(removed);
        await unlink(path);
        sequence++;
        removed++;
        paths.delete(key);
        const folder = dirname(path);
        if (![...paths.values()].some(entry => dirname(entry) === folder)) {
          review?.check(removed);
          await rmdir(folder);
        }
      }
    } finally { removing = false; }
  }

  async function remove(file: PackFile) {
    await removeIdle([authority.resolve(file).sha256]);
  }
  async function removeReviewed(pack: Pack, digest: string, check: (removed: number) => void) {
    const packs = authority.select([pack]);
    await removeIdle(packs[0]!.files.map(file => file.sha256), { packs, digest, check });
  }

  return { plan, install, seed, lease, remove, storage, removalPlan, removeReviewed, revision: () => sequence };
}
