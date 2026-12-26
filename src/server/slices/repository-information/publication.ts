import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import type { githubPublication } from './github-publication.js';
import type { SnapshotTree } from './types.js';

interface WriteReceipt {
  parent: string | null;
  source: string;
  digest: string;
  marker: string;
  author: string;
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
      if (parent === receipt.parent && entry.author === receipt.author && entry.message === message(receipt.marker)) {
        return treeDigest(await git.readTree(head)) === receipt.digest ? head : null;
      }
      head = parent;
    }
    return null;
  }
  return {
    ...git, reconcile,
    async publish(receipt: WriteReceipt, files: SnapshotTree, previous: SnapshotTree) {
      if (await git.head() !== receipt.parent || treeDigest(files) !== receipt.digest) throw new Error('HEAD_CHANGED');
      const head = await git.write(receipt.parent, receipt.source, files, message(receipt.marker), previous);
      if (await reconcile(receipt) !== head) throw new Error('UNVERIFIED');
      return head;
    },
  };
}
