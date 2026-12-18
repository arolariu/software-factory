import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';
import { builtInSkills, type BuiltInSkill } from './builtins.js';
import { createSkillGenerator, type SkillGenerator, type SkillGeneratorOptions } from './generation.js';
import { createSkillStore, type SkillStore } from './store.js';

export {
  builtInSkills,
  loadBuiltInSkillFromPackage,
  loadBuiltInSkills,
  resolveBuiltInSkillsRoot,
  type BuiltInSkill,
} from './builtins.js';
export {
  invalidSkillHeaders,
  parseSkill,
  renameSkill,
  skillContentHash,
  SkillInvalid,
  skillLimits,
  skillNamePattern,
  type ParsedSkill,
  type SkillFileInput,
  type SkillFrontmatter,
  type StoredFile,
  type StoredSkillHeader,
} from './format.js';
export {
  buildSkillGenerationPrompt,
  createSkillGenerator,
  stripSkillMarkdownFence,
  type CopilotSkillGenerationEvent,
  type SkillGenerationClient,
  type SkillGenerator,
  type SkillGeneratorOptions,
} from './generation.js';
export {
  createSkillStore,
  type LatestSkillVersion,
  type SkillStore,
  type SkillStoreDeps,
} from './store.js';

/** Configuration dependencies for {@link createSkillsModule}. */
export interface SkillsModuleOptions {
  /** Open SQLite database backing `skills`, `skill_versions`, and `skill_files`. */
  readonly db: SQLite.Database;
  /** Owner authorization check invoked before reads and writes. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional release tag used to seed bundled built-in skills on construction. */
  readonly release?: string | undefined;
  /** Optional custom built-in skill list override for seeding. */
  readonly builtIns?: readonly BuiltInSkill[] | undefined;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
  /** Optional Copilot token resolver enabling AI `SKILL.md` proposal generation. */
  readonly generation?: SkillGeneratorOptions | undefined;
}

/** Public cross-slice domain module surface produced by {@link createSkillsModule}. */
export interface SkillsModule {
  readonly skills: SkillStore;
  readonly generate: SkillGenerator | undefined;
}

/** Constructs the `skills` domain module, optionally seeding bundled skills and wiring AI generation. */
export function createSkillsModule(options: SkillsModuleOptions): SkillsModule {
  const skills = createSkillStore(options.db, {
    assertOwner: options.assertOwner,
    clock: options.clock,
    newId: options.newId,
    audit: options.audit,
  });
  if (options.release !== undefined) {
    skills.seedBuiltIns(options.builtIns ?? builtInSkills, options.release);
  }
  const generate = options.generation ? createSkillGenerator(options.generation) : undefined;
  return { skills, generate };
}
