import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { ApiFailure } from '../../core/http/problems.js';
import { ArtifactStaleHeadError, BeforeDispatchFailure, ProviderFailure } from '../artifacts/module.js';
import type { githubPublication } from './github-publication.js';
import type { SnapshotTree } from './types.js';

export interface WriteReceipt {
  parent: string | null;
  source: string;
  digest: string;
  marker: string;
  authorHash: string;
}

export function treeDigest(tree: SnapshotTree) {
  return sha256Hex(canonicalJson(Object.fromEntries([...tree].map(([path, text]) => [path, sha256Hex(text)]))));
}

function message(marker: string) {
  return `Index repository information\n\nFactory-Operation: ${marker}`;
}

export function publication(git: ReturnType<typeof githubPublication>) {
  async function reconcile(receipt: WriteReceipt) {
    let head = await git.head();
    for (let depth = 0; head && head !== receipt.parent && depth < 32; depth++) {
      const entry = await git.commit(head);
      if (entry.parents.length > 1) return null;
      const parent = entry.parents[0] ?? null;
      if (parent === receipt.parent && sha256Hex(entry.author) === receipt.authorHash && entry.message === message(receipt.marker)) {
        return treeDigest(await git.readTree(head)) === receipt.digest ? head : null;
      }
      head = parent;
    }
    return null;
  }
  return {
    ...git, reconcile,
    async publish(receipt: WriteReceipt, files: SnapshotTree, previous: SnapshotTree,
      dispatch?: () => void, refused?: () => void, sourceRef?: string) {
      if (await git.head() !== receipt.parent || treeDigest(files) !== receipt.digest) throw new Error('HEAD_CHANGED');
      const head = await git.write(receipt.parent, receipt.source, files, message(receipt.marker), previous, dispatch, sourceRef).catch((error: unknown) => {
        if ((error instanceof Error && error.message === 'PUSH_REFUSED') ||
          error instanceof BeforeDispatchFailure || error instanceof ArtifactStaleHeadError ||
          (error instanceof ProviderFailure && [400, 401, 403, 404, 409, 422].includes(error.status)) ||
          (error instanceof ApiFailure && error.code === 'RATE_LIMITED' && error.effectState !== 'uncertain')) refused?.();
        throw error;
      });
      if (await reconcile(receipt) !== head) throw new Error('UNVERIFIED');
      return head;
    },
  };
}
