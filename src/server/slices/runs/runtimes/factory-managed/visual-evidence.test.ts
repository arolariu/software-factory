import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import sharp from 'sharp';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { validateVisualEvidence } from '../../instructions/visual-evidence-policy.js';
import { migrate } from '../../../../core/persistence/migrations.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createEffectsRunner, RunStopping } from '../../effects-runner.js';
import { createFakePorts, seedRun } from '../../fake-ports.js';
import { marker } from '../../instructions/shared-instructions.js';
import type { PhaseContext, WorkModeStrategy } from '../../phase.js';
import type { PullInfo } from '../../types.js';
import { toPullRequestHostPort } from './host-port.js';
import {
  publishStagedVisualEvidence,
  visualEvidenceStagingDir,
  type VisualEvidenceUploader,
} from './visual-evidence.js';

const databases: SQLite.Database[] = [];
const tempDirs: string[] = [];

let validPng: Buffer;
let validJpeg: Buffer;
let validWebp: Buffer;
let validGif: Buffer;

beforeAll(async () => {
  validPng = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 220, g: 30, b: 40, alpha: 1 } },
  }).png().toBuffer();
  validJpeg = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 180, b: 60 } },
  }).jpeg().toBuffer();
  validWebp = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 40, g: 90, b: 220, alpha: 1 } },
  }).webp().toBuffer();
  validGif = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 200, g: 160, b: 20, alpha: 1 } },
  }).gif().toBuffer();
});

afterEach(() => {
  while (databases.length > 0) {
    databases.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const unused = () => Promise.reject(new Error('Unused work mode method'));
const workMode: WorkModeStrategy = { start: unused, observe: unused, followUp: unused, retry: unused };

function setupFixture(initialBody = 'Closes #42\n\n## Summary\n\nAdds dark mode toggle.') {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  let clock = 1_000_000;
  const now = () => clock;
  const store = createRunStore(db, now);
  const effectsStore = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'factory_managed' });
  const effects = createEffectsRunner({ effects: effectsStore, store, now });
  const phaseCtx: PhaseContext = {
    run,
    ports,
    store,
    effects,
    workMode,
    now,
    newId: () => 'unused',
    signal: undefined,
  };
  const host = toPullRequestHostPort(ports.github);
  const pull: PullInfo = {
    number: 55,
    url: 'https://github.com/org/repo/pull/55',
    headSha: 'a'.repeat(40),
    headRef: 'factory/issue-42-run12345',
    headRepoId: 'repo-1',
    baseRef: 'main',
    state: 'open',
    merged: false,
    draft: true,
    authorLogin: 'alice',
    body: initialBody,
  };
  ports.state.pulls.push({
    ...pull,
    files: [],
    complete: true,
    closingIssueNumbers: [42],
  });
  const workspacePath = makeTempDir('sf-visual-ws-');
  const stagingPath = join(workspacePath, visualEvidenceStagingDir);
  const dotSfPath = join(workspacePath, '.software-factory');

  const uploadedKeys: string[] = [];
  let uploadSeq = 0;
  const uploader: VisualEvidenceUploader = {
    upload: vi.fn(async (req) => {
      uploadedKeys.push(req.key);
      uploadSeq += 1;
      const sha = String(uploadSeq).padStart(40, '0');
      return { url: `https://github.com/org/repo/raw/${sha}/attachments/${req.displayName}` };
    }),
  };

  const publicationId = 'session-1';

  return {
    db,
    store,
    effectsStore,
    ports,
    run,
    effects,
    phaseCtx,
    host,
    pull,
    publicationId,
    workspacePath,
    stagingPath,
    dotSfPath,
    uploader,
    uploadedKeys,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

function stageFiles(
  stagingPath: string,
  manifest: unknown,
  files: Record<string, Buffer | string> = {},
): void {
  mkdirSync(stagingPath, { recursive: true });
  if (manifest !== undefined) {
    writeFileSync(
      join(stagingPath, 'manifest.json'),
      typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2),
      'utf8',
    );
  }
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(stagingPath, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
}

describe('publishStagedVisualEvidence', () => {
  it('preserves the pinned same-origin image URLs in a Classic Git review', async () => {
    const f = setupFixture();
    stageFiles(f.stagingPath, {
      before: { path: 'old.png', alt: 'The empty issue list' },
      after: { path: 'new.png', alt: 'The populated issue list' },
    }, { 'old.png': validPng, 'new.png': validPng });
    const base = `/api/connectors/local/attachments/2eb7d656-ff15-4bd9-9bc6-55486dc05bef/${'a'.repeat(40)}/${'b'.repeat(40)}`;
    const result = await publishStagedVisualEvidence({ ...f,
      uploader: { upload: async ({ displayName }) => ({ url: `${base}/${(displayName === 'old.png' ? '1' : '2').repeat(64)}.png` }) },
    });
    expect(result.status).toBe('published');
    const body = f.ports.state.pulls[0]!.body!;
    expect(body).toContain(`${base}/${'1'.repeat(64)}.png`);
    expect(body).toContain(`${base}/${'2'.repeat(64)}.png`);
    expect(validateVisualEvidence(body, 'completion').valid).toBe(true);
  });

  it('returns { status: "none" } when staging directory does not exist and preserves sibling .software-factory files', async () => {
    const f = setupFixture();
    mkdirSync(f.dotSfPath, { recursive: true });
    writeFileSync(join(f.dotSfPath, 'keep.txt'), 'ok', 'utf8');

    const result = await publishStagedVisualEvidence({
      run: f.run,
      pull: f.pull,
      publicationId: f.publicationId,
      workspacePath: f.workspacePath,
      host: f.host,
      effects: f.effects,
      phaseCtx: f.phaseCtx,
      uploader: f.uploader,
    });

    expect(result).toEqual({ status: 'none' });
    expect(existsSync(join(f.dotSfPath, 'keep.txt'))).toBe(true);
    expect(f.uploader.upload).not.toHaveBeenCalled();
  });

  it('validates, uploads, neutralizes alt text, updates PR body through update_pull_body ledger, passes validateVisualEvidence, and cleans up staging', async () => {
    const f = setupFixture('Closes #42\n\n## Summary\n\nUpdated settings panel.');
    stageFiles(
      f.stagingPath,
      {
        before: { path: 'before.png', alt: 'Settings panel @admin <!-- inject --> [light]\nmode' },
        after: { path: 'nested/after.webp', alt: 'After: Settings panel <script>dark</script> mode' },
      },
      {
        'before.png': validPng,
        'nested/after.webp': validWebp,
      },
    );

    const result = await publishStagedVisualEvidence({
      run: f.run,
      pull: f.pull,
      publicationId: f.publicationId,
      workspacePath: f.workspacePath,
      host: f.host,
      effects: f.effects,
      phaseCtx: f.phaseCtx,
      uploader: f.uploader,
    });

    expect(result.status).toBe('published');
    if (result.status !== 'published') return;

    // Staging dir and empty parent .software-factory dir must be removed.
    expect(existsSync(f.stagingPath)).toBe(false);
    expect(existsSync(f.dotSfPath)).toBe(false);

    // Uploaded both images with validated MIME types.
    expect(f.uploader.upload).toHaveBeenCalledTimes(2);
    expect(f.uploader.upload).toHaveBeenNthCalledWith(1, expect.objectContaining({
      requesterId: f.run.requesterId,
      connectionId: f.run.connectionId,
      runId: f.run.id,
      mimeType: 'image/png',
      displayName: 'before.png',
    }));
    expect(f.uploader.upload).toHaveBeenNthCalledWith(2, expect.objectContaining({
      mimeType: 'image/webp',
      displayName: 'after.webp',
    }));

    // Sanitization & neutralization checks.
    expect(result.body).toContain('## Before and after');
    expect(result.body).toContain('@\u200badmin');
    expect(result.body).not.toMatch(/@(?!\u200b)/);
    expect(result.body).not.toContain('<!-- inject');
    expect(result.body).not.toContain('<script>');
    expect(result.body).toContain('## Summary');

    // Must pass completion visual evidence policy!
    const policy = validateVisualEvidence(result.body, 'completion');
    expect(policy.valid, JSON.stringify(policy.problems)).toBe(true);
    expect(policy.entries).toHaveLength(2);
    expect(policy.entries[0]?.label).toBe('before');
    expect(policy.entries[1]?.label).toBe('after');

    // PR body updated via update_pull_body ledger effect with deterministic content hash & marker.
    const storedPull = await f.host.pull(f.pull.number);
    expect(storedPull?.body).toBe(result.body);
    const sectionStart = result.body.indexOf('## Before and after');
    const markerIndex = result.body.lastIndexOf('<!-- software-factory ');
    const sectionBody = result.body.slice(sectionStart, markerIndex).trimEnd();
    const expectedHash = createHash('sha256')
      .update(`${f.publicationId}\0${sectionBody}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    const expectedSubject = `pull-body:55:${expectedHash}`;
    const bodyEffect = f.effectsStore.find(f.run.id, 'update_pull_body', expectedSubject);
    expect(bodyEffect).toBeDefined();
    expect(bodyEffect?.state).toBe('confirmed');
    expect(bodyEffect?.providerRef).toBe(expectedHash);
    expect(result.body).toContain(marker(f.run.id, expectedSubject));
  });

  it('replaces an existing ## Before and after section while preserving surrounding sections and code fences, and supports jpeg/gif', async () => {
    const f = setupFixture('');
    const oldMarker = marker(f.run.id, 'pull-body:55:0000000000000000');
    const initialBody = [
      '## Summary',
      'Example markdown in code fence:',
      '```md',
      '## Before and after',
      'Not a real section',
      '```',
      '',
      '## Before and after',
      '![Before: placeholder](BEFORE_SCREENSHOT_URL)',
      '![After: placeholder](AFTER_SCREENSHOT_URL)',
      '',
      '## Testing',
      '- All tests green',
      '',
      oldMarker,
    ].join('\n');
    f.pull.body = initialBody;
    f.ports.state.pulls[0]!.body = initialBody;
    // Keep a sibling file in .software-factory to verify parent is preserved when non-empty.
    mkdirSync(f.dotSfPath, { recursive: true });
    writeFileSync(join(f.dotSfPath, 'notes.txt'), 'keep', 'utf8');

    stageFiles(
      f.stagingPath,
      {
        before: { path: 'before.jpg', alt: 'Dialog before and after toggle (initial)' },
        after: { path: 'after.gif', alt: 'Dialog before and after toggle (updated)' },
      },
      {
        'before.jpg': validJpeg,
        'after.gif': validGif,
      },
    );

    const result = await publishStagedVisualEvidence({
      run: f.run,
      pull: f.pull,
      publicationId: f.publicationId,
      workspacePath: f.workspacePath,
      host: f.host,
      effects: f.effects,
      phaseCtx: f.phaseCtx,
      uploader: f.uploader,
    });

    expect(result.status).toBe('published');
    if (result.status !== 'published') return;
    expect(result.body).not.toContain('BEFORE_SCREENSHOT_URL');
    expect(result.body).not.toContain('AFTER_SCREENSHOT_URL');
    expect(result.body).toContain('Not a real section');
    expect(result.body).toContain('## Testing');
    expect(result.body).toContain('- All tests green');
    expect(result.body).not.toContain(oldMarker);
    expect(validateVisualEvidence(result.body, 'completion').valid).toBe(true);
    expect(existsSync(f.stagingPath)).toBe(false);
    expect(existsSync(join(f.dotSfPath, 'notes.txt'))).toBe(true);
  });

  it('Review Focus #5: rejects ../../ path traversal, absolute paths, and escaping symlinks while ALWAYS deleting staging dir', async () => {
    const outsideDir = makeTempDir('sf-outside-secret-');
    const secretFile = join(outsideDir, 'secret.png');
    writeFileSync(secretFile, validPng);

    // 1. Relative traversal ../../secret.png
    {
      const f = setupFixture();
      writeFileSync(join(f.workspacePath, 'secret.png'), validPng);
      stageFiles(
        f.stagingPath,
        {
          before: { path: '../../secret.png', alt: 'Before: leaked secret' },
          after: { path: 'after.png', alt: 'After: normal' },
        },
        { 'after.png': validPng },
      );

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: f.uploader,
      });

      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
      expect(existsSync(f.dotSfPath)).toBe(false);
      expect(f.uploader.upload).not.toHaveBeenCalled();
    }

    // 2. Absolute path
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: secretFile, alt: 'Before: absolute path' },
          after: { path: 'after.png', alt: 'After: normal' },
        },
        { 'after.png': validPng },
      );

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: f.uploader,
      });

      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
      expect(existsSync(secretFile)).toBe(true);
    }

    // 3. Directory symlink/junction inside staging escaping to outsideDir
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'escape/secret.png', alt: 'Before: symlinked dir' },
          after: { path: 'after.png', alt: 'After: normal' },
        },
        { 'after.png': validPng },
      );
      symlinkSync(outsideDir, join(f.stagingPath, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: f.uploader,
      });

      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
      expect(existsSync(secretFile)).toBe(true);
      expect(f.uploader.upload).not.toHaveBeenCalled();
    }

    // 4. Symlinked staging directory itself pointing outside
    {
      const f = setupFixture();
      mkdirSync(f.dotSfPath, { recursive: true });
      symlinkSync(outsideDir, f.stagingPath, process.platform === 'win32' ? 'junction' : 'dir');

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: f.uploader,
      });

      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
      expect(existsSync(secretFile)).toBe(true);
    }

    // 5. Direct file symlink escaping staging dir (when platform permits unprivileged file symlinks)
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: file symlink' },
          after: { path: 'after.png', alt: 'After: normal' },
        },
        { 'after.png': validPng },
      );
      let created = false;
      try {
        symlinkSync(secretFile, join(f.stagingPath, 'before.png'), 'file');
        created = true;
      } catch {
        // Windows without Developer Mode may disallow unprivileged file symlinks; junction test above covers symlink escape.
      }
      if (created) {
        const res = await publishStagedVisualEvidence({
          run: f.run,
          pull: f.pull,
          publicationId: f.publicationId,
          workspacePath: f.workspacePath,
          host: f.host,
          effects: f.effects,
          phaseCtx: f.phaseCtx,
          uploader: f.uploader,
        });
        expect(res.status).toBe('failed');
        expect(existsSync(f.stagingPath)).toBe(false);
        expect(existsSync(secretFile)).toBe(true);
      }
    }
  });

  it('Review Focus #5: rejects corrupt images, MIME mismatches, unsupported extensions, missing files, and unavailable/failing uploader while ALWAYS deleting staging dir', async () => {
    // 1. Corrupt PNG bytes
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: corrupt' },
          after: { path: 'after.png', alt: 'After: valid' },
        },
        {
          'before.png': Buffer.from('not a valid png at all'),
          'after.png': validPng,
        },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
      expect(f.uploader.upload).not.toHaveBeenCalled();
    }

    // 2. PNG bytes disguised with .jpg extension
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.jpg', alt: 'Before: mismatched type' },
          after: { path: 'after.png', alt: 'After: valid' },
        },
        {
          'before.jpg': validPng,
          'after.png': validPng,
        },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // 3. Unsupported extension (.svg)
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.svg', alt: 'Before: svg' },
          after: { path: 'after.png', alt: 'After: valid' },
        },
        {
          'before.svg': '<svg></svg>',
          'after.png': validPng,
        },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // 4. Null uploader (artifact branch unavailable)
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: panel' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        {
          'before.png': validPng,
          'after.png': validPng,
        },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: null,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // 5. Uploader throws (artifact branch drifted / upload error)
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: panel' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        {
          'before.png': validPng,
          'after.png': validPng,
        },
      );
      const failingUploader: VisualEvidenceUploader = {
        upload: vi.fn(async () => {
          throw new Error('ARTIFACT_BRANCH_DRIFTED');
        }),
      };
      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: f.publicationId,
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: failingUploader,
      });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.reason).toContain('ARTIFACT_BRANCH_DRIFTED');
      }
      expect(existsSync(f.stagingPath)).toBe(false);
    }
  });

  it('rejects invalid manifests (missing, malformed JSON, oversized, schema invalid, non-descriptive alt, bad uploader URL) and cleans up', async () => {
    // Missing manifest.json
    {
      const f = setupFixture();
      mkdirSync(f.stagingPath, { recursive: true });
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // Malformed JSON
    {
      const f = setupFixture();
      stageFiles(f.stagingPath, '{invalid json');
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // Oversized manifest (> 16 KiB)
    {
      const f = setupFixture();
      stageFiles(f.stagingPath, ' '.repeat(17_000));
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // Schema invalid (extra key / blank alt)
    {
      const f = setupFixture();
      stageFiles(f.stagingPath, { before: { path: 'a.png', alt: '   ' }, after: { path: 'b.png', alt: 'ok' } });
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // Non-descriptive alt text (only "Before" / "After" — fails validateVisualEvidence)
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before' },
          after: { path: 'after.png', alt: 'After' },
        },
        { 'before.png': validPng, 'after.png': validPng },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // Uploader returns unsafe non-http URL, malformed URL, or bad second URL
    for (const badUrl of ['javascript:alert(1)', 'not a url', 'http://']) {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: panel' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        { 'before.png': validPng, 'after.png': validPng },
      );
      const badUrlUploader: VisualEvidenceUploader = {
        upload: vi.fn(async () => ({ url: badUrl })),
      };
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: badUrlUploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // Valid before URL, invalid after URL
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: panel' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        { 'before.png': validPng, 'after.png': validPng },
      );
      let callCount = 0;
      const badSecondUrlUploader: VisualEvidenceUploader = {
        upload: vi.fn(async () => {
          callCount += 1;
          return { url: callCount === 1 ? 'https://github.com/org/repo/raw/aaa/before.png' : 'ftp://bad.example/after.png' };
        }),
      };
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: badSecondUrlUploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // Additional edge cases: missing file, directory path, dot path, 0-byte file, after-image failure, bracket-only alt, symlinked parent dir, manifest directory, empty body / section-only body / multiline HTML comment / unclosed fence
    {
      // Missing image file + failing after image
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: panel' },
          after: { path: 'missing.png', alt: 'After: panel' },
        },
        { 'before.png': validPng },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    {
      // Path points to staging dir itself ('.')
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: '.', alt: 'Before: dot' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        { 'after.png': validPng },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    {
      // Path points to a subdirectory inside staging
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'subdir', alt: 'Before: subdir' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        { 'after.png': validPng },
      );
      mkdirSync(join(f.stagingPath, 'subdir'), { recursive: true });
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    {
      // Empty 0-byte image file
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: 'Before: empty' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        { 'before.png': Buffer.alloc(0), 'after.png': validPng },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    {
      // Alt containing only stripped punctuation '[<>]'
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        {
          before: { path: 'before.png', alt: '[<>]' },
          after: { path: 'after.png', alt: 'After: panel' },
        },
        { 'before.png': validPng, 'after.png': validPng },
      );
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    {
      // manifest.json is a directory instead of a regular file
      const f = setupFixture();
      mkdirSync(join(f.stagingPath, 'manifest.json'), { recursive: true });
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    {
      // .software-factory parent directory itself is a symlink — must fail and remove the symlink without deleting target contents
      const f = setupFixture();
      const targetParent = makeTempDir('sf-fake-parent-');
      mkdirSync(join(targetParent, 'visual-evidence'), { recursive: true });
      symlinkSync(targetParent, f.dotSfPath, process.platform === 'win32' ? 'junction' : 'dir');
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      expect(existsSync(f.dotSfPath)).toBe(false);
      expect(existsSync(join(targetParent, 'visual-evidence'))).toBe(true);
    }

    {
      // Empty pull.body (absent) + replacement of section-only body with multiline HTML comment
      const f = setupFixture('');
      delete f.pull.body;
      delete f.ports.state.pulls[0]!.body;
      stageFiles(
        f.stagingPath,
        { before: { path: 'before.png', alt: 'Before: empty body' }, after: { path: 'after.png', alt: 'After: empty body' } },
        { 'before.png': validPng, 'after.png': validPng },
      );
      const res1 = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: 'session-empty', workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res1.status).toBe('published');

      // Body starting directly with ## Before and after (nothing before or after)
      f.pull.body = '## Before and after\nold content';
      f.ports.state.pulls[0]!.body = f.pull.body;
      stageFiles(
        f.stagingPath,
        { before: { path: 'before.png', alt: 'Before: top replace' }, after: { path: 'after.png', alt: 'After: top replace' } },
        { 'before.png': validPng, 'after.png': validPng },
      );
      const resTop = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: 'session-top', workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(resTop.status).toBe('published');
      if (resTop.status === 'published') {
        expect(resTop.body.startsWith('## Before and after')).toBe(true);
        expect(validateVisualEvidence(resTop.body, 'completion').valid).toBe(true);
      }

      // Body with multiline HTML comment and section at EOF
      const commentBody = '<!--\n## Before and after\nignored\n-->\r\n## Before and after\r\nold';
      f.pull.body = commentBody;
      f.ports.state.pulls[0]!.body = commentBody;
      stageFiles(
        f.stagingPath,
        { before: { path: 'before.png', alt: 'Before: eof replace' }, after: { path: 'after.png', alt: 'After: eof replace' } },
        { 'before.png': validPng, 'after.png': validPng },
      );
      const res2 = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: 'session-eof', workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res2.status).toBe('published');
      if (res2.status === 'published') {
        expect(validateVisualEvidence(res2.body, 'completion').valid).toBe(true);
      }

      // Unclosed HTML comment in pull.body hides appended section (closed by trailing marker) -> fails post-merge validation
      f.pull.body = '<!-- unclosed html comment';
      f.ports.state.pulls[0]!.body = f.pull.body;
      stageFiles(
        f.stagingPath,
        { before: { path: 'before.png', alt: 'Before: hidden' }, after: { path: 'after.png', alt: 'After: hidden' } },
        { 'before.png': validPng, 'after.png': validPng },
      );
      const res3 = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: 'session-unclosed', workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res3.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }
  }, 15_000);

  it('preserves staging dir on pending update_pull_body until retry publishes or fails, and cleans up on refused and RunStopping', async () => {
    // 1. Deferred (RATE_LIMITED) -> pending + scheduled, staging preserved, then retry publishes and cleans up
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        { before: { path: 'b.png', alt: 'Before: state' }, after: { path: 'a.png', alt: 'After: state' } },
        { 'b.png': validPng, 'a.png': validPng },
      );
      f.ports.fault('github.updatePull', 'refuse', 'RATE_LIMITED');
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res).toEqual({ status: 'pending' });
      expect(existsSync(f.stagingPath)).toBe(true);
      expect(f.store.run(f.run.id)?.nextPollAt).toBeGreaterThan(1_000_000);

      // Next tick retries with preserved staging dir -> publishes and removes staging dir.
      f.advanceClock(60_000);
      const retryRes = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(retryRes.status).toBe('published');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // 2. Uncertain (lost response) -> pending + staging preserved, then retry failure cleans up
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        { before: { path: 'b.png', alt: 'Before: state' }, after: { path: 'a.png', alt: 'After: state' } },
        { 'b.png': validPng, 'a.png': validPng },
      );
      f.ports.fault('github.updatePull', 'lose');
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res).toEqual({ status: 'pending' });
      expect(existsSync(f.stagingPath)).toBe(true);

      // Release the uncertain effect and fail the retry -> staging dir is cleaned up.
      for (const eff of f.effectsStore.unsettled(f.run.id)) {
        f.effectsStore.release(eff.id);
      }
      f.ports.fault('github.updatePull', 'refuse', 'ACCESS_DENIED');
      const retryFail = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(retryFail.status).toBe('failed');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // 3. Refused (ACCESS_DENIED) -> failed and staging cleaned up
    {
      const f = setupFixture();
      stageFiles(
        f.stagingPath,
        { before: { path: 'b.png', alt: 'Before: state' }, after: { path: 'a.png', alt: 'After: state' } },
        { 'b.png': validPng, 'a.png': validPng },
      );
      f.ports.fault('github.updatePull', 'refuse', 'ACCESS_DENIED');
      const res = await publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') expect(res.reason).toContain('ACCESS_DENIED');
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // 4. RunStopping propagates cleanly while still deleting staging dir
    {
      const f = setupFixture();
      f.store.transition(f.run.id, ['planning'], 'stopping');
      stageFiles(
        f.stagingPath,
        { before: { path: 'b.png', alt: 'Before: state' }, after: { path: 'a.png', alt: 'After: state' } },
        { 'b.png': validPng, 'a.png': validPng },
      );
      await expect(publishStagedVisualEvidence({
        run: f.run, pull: f.pull, publicationId: f.publicationId, workspacePath: f.workspacePath,
        host: f.host, effects: f.effects, phaseCtx: f.phaseCtx, uploader: f.uploader,
      })).rejects.toBeInstanceOf(RunStopping);
      expect(existsSync(f.stagingPath)).toBe(false);
    }
  });

  it('gives each remediation attempt a distinct publication identity while keeping same-attempt retries idempotent', async () => {
    const f = setupFixture('Closes #42\n\n## Summary\n\nAdds dark mode toggle.');
    // Deterministic uploader mimicking ArtifactStore content-keyed idempotency (identical URLs across attempts).
    const deterministicUploader: VisualEvidenceUploader = {
      upload: vi.fn(async (req) => {
        const digest = createHash('sha256').update(req.key, 'utf8').digest('hex').slice(0, 40);
        return { url: `https://github.com/org/repo/raw/${digest}/attachments/${req.displayName}` };
      }),
    };
    const updatePullSpy = vi.spyOn(f.host, 'updatePull');
    const manifest = {
      before: { path: 'before.png', alt: 'Before: light theme panel' },
      after: { path: 'after.png', alt: 'After: dark theme panel' },
    };

    // Attempt 1 publishes and confirms its update_pull_body effect.
    stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });
    const first = await publishStagedVisualEvidence({
      run: f.run,
      pull: f.pull,
      publicationId: 'session-attempt-1',
      workspacePath: f.workspacePath,
      host: f.host,
      effects: f.effects,
      phaseCtx: f.phaseCtx,
      uploader: deterministicUploader,
    });
    expect(first.status).toBe('published');
    expect(updatePullSpy).toHaveBeenCalledTimes(1);

    // Owner removes the ## Before and after section from the PR description.
    const bodyWithoutEvidence = 'Closes #42\n\n## Summary\n\nAdds dark mode toggle.';
    f.pull.body = bodyWithoutEvidence;
    f.ports.state.pulls[0]!.body = bodyWithoutEvidence;

    // (a) Retrying with the SAME publicationId + identical images/captions reuses the confirmed effect (no new updatePull).
    stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });
    const sameAttemptRetry = await publishStagedVisualEvidence({
      run: f.run,
      pull: f.pull,
      publicationId: 'session-attempt-1',
      workspacePath: f.workspacePath,
      host: f.host,
      effects: f.effects,
      phaseCtx: f.phaseCtx,
      uploader: deterministicUploader,
    });
    expect(sameAttemptRetry.status).toBe('published');
    expect(updatePullSpy).toHaveBeenCalledTimes(1);
    expect(f.ports.state.pulls[0]!.body).toBe(bodyWithoutEvidence);

    // (b) A second remediation attempt with a NEW publicationId and identical images/captions publishes fresh!
    stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });
    const secondAttempt = await publishStagedVisualEvidence({
      run: f.run,
      pull: f.pull,
      publicationId: 'session-attempt-2',
      workspacePath: f.workspacePath,
      host: f.host,
      effects: f.effects,
      phaseCtx: f.phaseCtx,
      uploader: deterministicUploader,
    });
    expect(secondAttempt.status).toBe('published');
    expect(updatePullSpy).toHaveBeenCalledTimes(2);
    expect(f.ports.state.pulls[0]!.body).toContain('## Before and after');
    expect(validateVisualEvidence(f.ports.state.pulls[0]!.body ?? '', 'completion').valid).toBe(true);
    expect(existsSync(f.stagingPath)).toBe(false);
  });

  it('fetches latest PR body before publishing: preserves concurrent summary edits, refuses concurrent visual-evidence edits, and refuses closed/missing PRs', async () => {
    const manifest = {
      before: { path: 'before.png', alt: 'Before: light theme panel' },
      after: { path: 'after.png', alt: 'After: dark theme panel' },
    };

    // (a) Owner edits PR summary while images are uploading -> owner edit is preserved in published body.
    {
      const f = setupFixture('Closes #42\n\n## Summary\n\nOriginal summary.');
      const concurrentSummaryUploader: VisualEvidenceUploader = {
        upload: vi.fn(async (req) => {
          f.ports.state.pulls[0]!.body = 'Closes #42\n\n## Summary\n\nOwner updated summary during upload.\n\n- [x] Verified manually';
          return { url: `https://github.com/org/repo/raw/${'1'.repeat(40)}/attachments/${req.displayName}` };
        }),
      };
      stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: 'session-summary-edit',
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: concurrentSummaryUploader,
      });

      expect(res.status).toBe('published');
      if (res.status !== 'published') return;
      expect(res.body).toContain('Owner updated summary during upload.');
      expect(res.body).toContain('- [x] Verified manually');
      expect(res.body).not.toContain('Original summary.');
      expect(res.body).toContain('## Before and after');
      expect(f.ports.state.pulls[0]!.body).toBe(res.body);
      expect(validateVisualEvidence(res.body, 'completion').valid).toBe(true);
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // (b1) Owner concurrently adds a ## Before and after section during upload -> fails without calling updatePull.
    {
      const f = setupFixture('Closes #42\n\n## Summary\n\nOriginal summary.');
      const ownerVisualBody = [
        'Closes #42',
        '',
        '## Summary',
        '',
        'Original summary.',
        '',
        '## Before and after',
        '',
        '![Before: owner capture](https://github.com/org/repo/raw/aaa/before.png)',
        '![After: owner capture](https://github.com/org/repo/raw/bbb/after.png)',
      ].join('\n');
      const concurrentVisualUploader: VisualEvidenceUploader = {
        upload: vi.fn(async (req) => {
          f.ports.state.pulls[0]!.body = ownerVisualBody;
          return { url: `https://github.com/org/repo/raw/${'2'.repeat(40)}/attachments/${req.displayName}` };
        }),
      };
      const updatePullSpy = vi.spyOn(f.host, 'updatePull');
      stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: 'session-concurrent-add',
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: concurrentVisualUploader,
      });

      expect(res).toEqual({
        status: 'failed',
        reason: 'Pull request description visual evidence was modified concurrently; review and recheck.',
      });
      expect(updatePullSpy).not.toHaveBeenCalled();
      expect(f.ports.state.pulls[0]!.body).toBe(ownerVisualBody);
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // (b2) Owner concurrently modifies an existing ## Before and after section during upload -> fails without calling updatePull.
    {
      const f = setupFixture('## Summary\n\nIntro.\n\n## Before and after\n\nPlaceholder');
      const ownerEditedBody = '## Summary\n\nIntro.\n\n## Before and after\n\nOwner replacement';
      const concurrentVisualUploader: VisualEvidenceUploader = {
        upload: vi.fn(async (req) => {
          f.ports.state.pulls[0]!.body = ownerEditedBody;
          return { url: `https://github.com/org/repo/raw/${'3'.repeat(40)}/attachments/${req.displayName}` };
        }),
      };
      const updatePullSpy = vi.spyOn(f.host, 'updatePull');
      stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: 'session-concurrent-edit',
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: concurrentVisualUploader,
      });

      expect(res).toEqual({
        status: 'failed',
        reason: 'Pull request description visual evidence was modified concurrently; review and recheck.',
      });
      expect(updatePullSpy).not.toHaveBeenCalled();
      expect(f.ports.state.pulls[0]!.body).toBe(ownerEditedBody);
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // (c1) PR closed during upload -> fails without calling updatePull.
    {
      const f = setupFixture();
      const closingUploader: VisualEvidenceUploader = {
        upload: vi.fn(async (req) => {
          f.ports.state.pulls[0]!.state = 'closed';
          return { url: `https://github.com/org/repo/raw/${'4'.repeat(40)}/attachments/${req.displayName}` };
        }),
      };
      const updatePullSpy = vi.spyOn(f.host, 'updatePull');
      stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: 'session-closed-pr',
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: closingUploader,
      });

      expect(res).toEqual({ status: 'failed', reason: 'Pull request is no longer open.' });
      expect(updatePullSpy).not.toHaveBeenCalled();
      expect(existsSync(f.stagingPath)).toBe(false);
    }

    // (c2) PR disappears (host.pull returns null) during upload -> fails without calling updatePull.
    {
      const f = setupFixture();
      const vanishingUploader: VisualEvidenceUploader = {
        upload: vi.fn(async (req) => {
          f.ports.state.pulls.length = 0;
          return { url: `https://github.com/org/repo/raw/${'5'.repeat(40)}/attachments/${req.displayName}` };
        }),
      };
      const updatePullSpy = vi.spyOn(f.host, 'updatePull');
      stageFiles(f.stagingPath, manifest, { 'before.png': validPng, 'after.png': validPng });

      const res = await publishStagedVisualEvidence({
        run: f.run,
        pull: f.pull,
        publicationId: 'session-missing-pr',
        workspacePath: f.workspacePath,
        host: f.host,
        effects: f.effects,
        phaseCtx: f.phaseCtx,
        uploader: vanishingUploader,
      });

      expect(res).toEqual({ status: 'failed', reason: 'Pull request is no longer open.' });
      expect(updatePullSpy).not.toHaveBeenCalled();
      expect(existsSync(f.stagingPath)).toBe(false);
    }
  });
});
