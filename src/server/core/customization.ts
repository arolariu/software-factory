import type { Requester } from '../../shared/core/types.js';
import type { CustomizationAuditSink } from './security/customization-audit.js';

/** Who a customization belongs to: Software Factory ships `builtin` ones, and the owner creates the rest. */
export type CustomizationOrigin = 'builtin' | 'owner';

/** Who wrote a customization version: the owner, or a Software Factory release that seeded it. */
export type CustomizationAuthor = 'owner' | 'release';

/** Whether the bytes of a stored file are returned as UTF-8 `text` or as `base64`. */
export type FileEncoding = 'text' | 'base64';

/** Where a new customization version comes from. */
export interface RevisionProvenance {
  author: CustomizationAuthor;
  /** Release that seeded the version, or `null` when the owner wrote it. */
  sourceRelease: string | null;
  note: string | null;
  /** Creation time in epoch milliseconds. */
  at: number;
}

/** Dependencies shared by the agent, skill, MCP server and plugin stores. */
export interface CustomizationStoreDeps {
  /** Asserts that `requester` is the singleton instance owner, throwing `ApiFailure('ACCESS_DENIED')` otherwise. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}
