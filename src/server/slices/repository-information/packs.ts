import { rmdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { maxPackStorageBytes } from '../../../shared/slices/repository-information/limits.js';
import type { PackPlanDto } from '../../../shared/slices/repository-information/schemas.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { languagePacks } from './catalog.js';
import { checkPin, inventory, prepareStorage, publishBatch, verified } from './pack-download.js';
import type { Pack, PackFile } from './types.js';

interface Review {
  packs: Pack[];
  digest: string;
  key: string;
  display: string;
  expires: number;
}

interface Transfer {
  controller: AbortController;
  started: boolean;
  waiters: number;
  done: Promise<void>;
}

function catalog(release: readonly Pack[]) {
  const packs = new Map(release.map(pack => [pack, structuredClone(pack)]));
  const pins = new Map<string, PackFile>();
  const ids = new Set<string>();
  for (const pack of packs.values()) {
    if (ids.has(pack.id) || ids.size >= 64) throw new Error('INVALID_PACK');
    ids.add(pack.id);
    for (const file of pack.files) {
      checkPin(file);
      const prior = pins.get(file.sha256);
      if (prior && canonicalJson(prior) !== canonicalJson(file)) throw new Error('INVALID_PACK');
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
      if (!pin || canonicalJson(pin) !== canonicalJson(file)) throw new Error('INVALID_PACK');
      return pin;
    },
  };
}

async function inspect(packs: readonly Pack[], current: Awaited<ReturnType<typeof inventory>>, signal?: AbortSignal,
  supplied?: (sha256: string) => boolean) {
  const unique = new Map<string, PackFile>();
  for (const pack of packs) for (const file of pack.files) unique.set(file.sha256, file);
  if ([...unique.values()].reduce((sum, file) => sum + file.bytes, 0) > maxPackStorageBytes) throw new Error('PACK_FULL');
  const files: PackPlanDto['files'] = [];
  let missingBytes = 0;
  for (const file of unique.values()) {
    const { name, source, license, bytes, revision, sha256 } = file;
    const path = current.paths.get(sha256);
    if (path) await verified(path, file, signal);
    // A concurrent approved transfer may have supplied this file after we joined the queue.
    const installed = !!path && !supplied?.(sha256);
    if (!installed) missingBytes += bytes;
    const packIds = packs.filter(pack => pack.files.some(entry => entry.sha256 === sha256)).map(pack => pack.id);
    files.push({ name, source, revision, license, bytes, packIds, installed });
  }
  const digest = sha256Hex(canonicalJson([packs, files]));
  const view: PackPlanDto = {
    digest, packs: packs.map(({ id, label, version }) => ({ id, label, version })),
    files, missingBytes, storageBytes: missingBytes,
  };
  return { view, files: [...unique.values()] };
}

function wait(job: Transfer, signal: AbortSignal) {
  job.waiters++;
  return new Promise<void>((resolve, reject) => {
    function cancel() {
      job.waiters--;
      if (job.waiters === 0) job.controller.abort(signal.reason);
      if (job.waiters > 0 || !job.started) reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
    void job.done.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

/** One writer per instance. Only the last waiter may interrupt a shared transfer. */
function transfers() {
  const jobs = new Map<string | symbol, Transfer>();
  let tail = Promise.resolve();
  return {
    busy: () => jobs.size > 0,
    run(key: string | symbol, signal: AbortSignal, work: (signal: AbortSignal) => Promise<void>) {
      signal.throwIfAborted();
      const active = jobs.get(key);
      if (active) {
        if (active.waiters >= 8 || active.controller.signal.aborted) throw new Error('PACK_BUSY');
        return wait(active, signal);
      }
      if (jobs.size >= 8) throw new Error('PACK_BUSY');
      const controller = new AbortController();
      const bounded = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
      const done = tail.then(async () => {
        bounded.throwIfAborted();
        job.started = true;
        await work(bounded);
        bounded.throwIfAborted();
      }).finally(() => { jobs.delete(key); });
      tail = done.catch(() => {});
      const job = { controller, started: false, waiters: 0, done };
      jobs.set(key, job);
      return wait(job, signal);
    },
  };
}

function requireApproval(review: Review | undefined, view: PackPlanDto): asserts review is Review {
  if (!review || Date.now() >= review.expires || canonicalJson(view) !== review.display) {
    throw new Error('PACK_REVIEW_CHANGED');
  }
}

/** The optional catalog is a server composition input, never part of a review or repository. */
export function packStore(root: string, fetcher: typeof fetch, release: readonly Pack[] = languagePacks) {
  const authority = catalog(release);
  const reviews = new WeakMap<PackPlanDto, Review>();
  const live = new Map<string, number>();
  const queue = transfers();
  const acquired = new Map<string, number>();
  let sequence = 0;
  let ready: Promise<void> | undefined;
  let removing = false;

  async function scan() {
    await (ready ??= prepareStorage(root).catch(error => {
      ready = undefined;
      throw error;
    }));
    return inventory(root, authority.pins);
  }

  async function plan(input: readonly Pack[]): Promise<PackPlanDto> {
    const packs = authority.select(input);
    const { view, files } = await inspect(packs, await scan());
    const key = files.map((file, i) => `${file.sha256}:${view.files[i]!.installed}`).sort().join(',');
    reviews.set(view, { packs, digest: view.digest, key, display: canonicalJson(view), expires: Date.now() + 300_000 });
    return view;
  }

  async function install(view: PackPlanDto, signal: AbortSignal) {
    const review = reviews.get(view);
    requireApproval(review, view);
    if (removing) throw new Error('PACK_BUSY');
    const joined = sequence;
    try {
      await queue.run(review.key, signal, async bounded => {
        const current = await scan();
        const checked = await inspect(review.packs, current, bounded, key => (acquired.get(key) ?? 0) > joined);
        requireApproval(review, view);
        if (checked.view.digest !== review.digest) throw new Error('PACK_REVIEW_CHANGED');
        await publishBatch(root, { fetcher }, checked.files, current, bounded);
        for (const { sha256 } of checked.files) {
          if (!current.paths.has(sha256)) acquired.set(sha256, ++sequence);
        }
      });
    } finally { reviews.delete(view); }
  }

  async function seed(input: readonly Pack[], source: string, signal: AbortSignal) {
    if (removing) throw new Error('PACK_BUSY');
    const packs = authority.select(input);
    await queue.run(Symbol(), signal, async bounded => {
      const current = await scan();
      const { files } = await inspect(packs, current, bounded);
      await publishBatch(root, { source }, files, current, bounded);
    });
  }

  async function lease(file: PackFile, signal?: AbortSignal) {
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
      const bytes = await verified(path, pin, signal);
      signal?.throwIfAborted();
      return { bytes, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async function remove(file: PackFile) {
    const key = authority.resolve(file).sha256;
    if (queue.busy() || removing || live.has(key)) throw new Error('PACK_BUSY');
    removing = true;
    try {
      const { paths } = await scan();
      const path = paths.get(key);
      if (!path) return;
      await unlink(path);
      paths.delete(key);
      const folder = dirname(path);
      if (![...paths.values()].some(entry => dirname(entry) === folder)) await rmdir(folder);
    } finally { removing = false; }
  }

  return { plan, install, seed, lease, remove };
}
