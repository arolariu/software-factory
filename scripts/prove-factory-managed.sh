#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$root"

if command -v node >/dev/null 2>&1; then
  node_bin="node"
elif command -v node.exe >/dev/null 2>&1; then
  node_bin="node.exe"
else
  printf 'Expected Node 24.x, found: missing\n' >&2
  exit 1
fi

node_version="$("$node_bin" -v 2>/dev/null | tr -d '\r' || true)"
if [[ ! "$node_version" =~ ^v24\. ]]; then
  printf 'Expected Node 24.x, found: %s\n' "${node_version:-missing}" >&2
  exit 1
fi

use_dist=false
if [[ "${1:-}" == "--dist" ]]; then
  use_dist=true
  shift
elif [[ "${FACTORY_USE_DIST:-}" == "1" || ! -d "$root/src/server" ]]; then
  use_dist=true
fi

node_args=(--input-type=module)
if [[ "$use_dist" == "true" ]]; then
  if [[ ! -f "$root/dist/server/slices/runs/runtimes/factory-managed/workspace/workspace.js" || \
        ! -f "$root/dist/server/slices/runs/runtimes/factory-managed/git-exec.js" || \
        ! -f "$root/dist/server/slices/runs/runtimes/factory-managed/permission-guard/guard.js" || \
        ! -f "$root/dist/server/slices/runs/runtimes/factory-managed/sessions/supervisor.js" ]]; then
    printf 'dist/ build output missing; running npm run build...\n'
    if command -v npm >/dev/null 2>&1; then
      npm run build
    elif command -v npm.cmd >/dev/null 2>&1; then
      npm.cmd run build
    else
      printf 'npm is required to build dist/\n' >&2
      exit 1
    fi
  fi
  mode_dir="dist"
  mode_ext=".js"
else
  mode_dir="src"
  mode_ext=".ts"
  ts_loader_url="$("$node_bin" --input-type=commonjs -e 'const { resolve } = require("node:path"); const { pathToFileURL } = require("node:url"); process.stdout.write(pathToFileURL(resolve("scripts/ts-loader.mjs")).href);')"
  node_args+=(--import "$ts_loader_url")
fi

scratch="$(mktemp -d "$root/.prove-factory-managed.XXXXXX")"
scratch_name="$(basename -- "$scratch")"

cleanup() {
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

"$node_bin" "${node_args[@]}" - "$scratch_name" "$mode_dir" "$mode_ext" <<'EOF'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import SQLite from 'better-sqlite3';

const repoRoot = process.cwd();
const scratchName = process.argv[2];
const modeDir = process.argv[3];
const modeExt = process.argv[4];
assert.ok(scratchName && !scratchName.includes('/') && !scratchName.includes('\\'), 'Invalid scratch directory name.');
const scratchRoot = resolve(repoRoot, scratchName);

function importModule(relativeStem) {
  return import(pathToFileURL(resolve(repoRoot, modeDir, `${relativeStem}${modeExt}`)).href);
}

const { probeGit } = await importModule('server/slices/runs/runtimes/factory-managed/git-exec');
const { createGitWorkspacePort, runBranchName } = await importModule('server/slices/runs/runtimes/factory-managed/workspace/workspace');
const { createPermissionGuard } = await importModule('server/slices/runs/runtimes/factory-managed/permission-guard/guard');
const { createLocalSessionSupervisor } = await importModule('server/slices/runs/runtimes/factory-managed/sessions/supervisor');
const { migrate } = await importModule('server/core/persistence/migrations');
const { createRunStore } = await importModule('server/slices/runs/store/store');
const { createActivityEventBus } = await importModule('server/slices/runs/activity/bus');
const { createActivityIngest } = await importModule('server/slices/runs/activity/ingest');
const { inspectCatalogWithSdk } = await importModule('server/slices/identity/copilot-catalog');

function runBareGit(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      ...extraEnv,
    },
  });
}

// 1. Verify git >= 2.38 via probeGit()
const gitProbe = await probeGit({ force: true });
assert.equal(gitProbe.available, true, `Expected git >= 2.38, got version=${gitProbe.version ?? 'none'} reason=${gitProbe.reasonCode ?? 'none'}`);
assert.equal(gitProbe.reasonCode, null);
console.log(`[ok] probeGit(): git ${gitProbe.version} (>= 2.38)`);

// 2. Seed a disposable local bare Git repo with an initial commit on main
const bareRepoDir = join(scratchRoot, 'origin.git');
const seedDir = join(scratchRoot, 'seed');
const workspacesRoot = join(scratchRoot, 'workspaces');
mkdirSync(bareRepoDir, { recursive: true });
mkdirSync(seedDir, { recursive: true });
mkdirSync(workspacesRoot, { recursive: true });

runBareGit(bareRepoDir, ['init', '--bare', '--initial-branch=main']);
runBareGit(seedDir, ['init', '--initial-branch=main']);
writeFileSync(join(seedDir, 'README.md'), '# Disposable Proof Repo\n', 'utf8');
writeFileSync(join(seedDir, 'hello.txt'), 'initial\n', 'utf8');
runBareGit(seedDir, ['add', '-A']);
runBareGit(seedDir, ['commit', '-m', 'Initial commit'], {
  GIT_AUTHOR_NAME: 'Seed User',
  GIT_AUTHOR_EMAIL: 'seed@example.test',
  GIT_COMMITTER_NAME: 'Seed User',
  GIT_COMMITTER_EMAIL: 'seed@example.test',
});
runBareGit(seedDir, ['remote', 'add', 'origin', bareRepoDir]);
runBareGit(seedDir, ['push', '-u', 'origin', 'main']);

// 3. Clone into temp workspace and create factory/issue-1-<id>
const runId = 'proof-run-0001';
const branchName = runBranchName(1, runId);
assert.match(branchName, /^factory\/issue-1-[a-zA-Z0-9_-]+$/);

const workspace = createGitWorkspacePort({ workspacesRoot, allowLocalRemotes: true });
const localAuth = { username: 'x-access-token', token: 'local-proof-unused' };
const ws = await workspace.ensureWorkspace({
  runId,
  remoteUrl: bareRepoDir,
  defaultBranch: 'main',
  branchName,
  auth: localAuth,
});
assert.equal(ws.diverged, false);
assert.equal(ws.headSha, ws.baseSha);
const currentBranch = runBareGit(ws.workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
assert.equal(currentBranch, branchName);
console.log(`[ok] createGitWorkspacePort: cloned disposable bare repo onto ${branchName}`);

// 4. Verify createPermissionGuard denies unsafe operations and approves safe workspace actions
const guard = createPermissionGuard(ws.workspacePath);
const deniedCases = [
  ['write path escape', { kind: 'write', path: '../outside.txt' }],
  ['read path escape', { kind: 'read', path: '../outside.txt' }],
  ['write .git/config', { kind: 'write', path: '.git/config' }],
  ['read .git/config', { kind: 'read', path: '.git/config' }],
  ['write .github/workflows/ci.yml', { kind: 'write', path: '.github/workflows/ci.yml' }],
  ['mcp request', { kind: 'mcp' }],
  ['url request', { kind: 'url' }],
  ['shell git push', { kind: 'shell', fullCommandText: 'git push origin main' }],
];
for (const [label, request] of deniedCases) {
  const result = guard(request);
  assert.equal(result.kind, 'reject', `Expected guard to reject: ${label}`);
  assert.ok(typeof result.feedback === 'string' && result.feedback.length > 0, `Expected rejection feedback: ${label}`);
}

const approvedCases = [
  ['workspace write', { kind: 'write', path: 'hello.txt' }],
  ['workspace read', { kind: 'read', path: 'hello.txt' }],
  ['shell node -e check', { kind: 'shell', fullCommandText: "node -e 'console.log(1 + 1)'" }],
];
for (const [label, request] of approvedCases) {
  const result = guard(request);
  assert.equal(result.kind, 'approve-once', `Expected guard to approve-once: ${label}`);
}
console.log(`[ok] createPermissionGuard: denied ${deniedCases.length} forbidden requests and approved ${approvedCases.length} workspace checks`);

// 5. Verify commitAll (owner author + Software-Factory-Run trailer) and push without --force
writeFileSync(join(ws.workspacePath, 'hello.txt'), 'updated by offline proof\n', 'utf8');
const commit = await workspace.commitAll({
  workspacePath: ws.workspacePath,
  message: 'Apply disposable workspace proof edit',
  authorName: 'Factory Proof Owner',
  authorEmail: 'owner@example.test',
  runId,
});
assert.ok(commit !== null, 'Expected commitAll() to produce a commit.');
assert.ok(commit.files.some((file) => file.path === 'hello.txt'), 'Expected hello.txt in committed files.');

const authorLine = runBareGit(ws.workspacePath, ['log', '-1', '--format=%an <%ae>']).trim();
assert.equal(authorLine, 'Factory Proof Owner <owner@example.test>');
const commitBody = runBareGit(ws.workspacePath, ['log', '-1', '--format=%B']);
assert.ok(commitBody.includes(`Software-Factory-Run: ${runId}`), 'Expected Software-Factory-Run trailer in commit message.');

const pushed = await workspace.push({
  workspacePath: ws.workspacePath,
  branchName,
  expectedSha: commit.sha,
  auth: localAuth,
});
assert.equal(pushed.sha, commit.sha);

const remoteRefSha = runBareGit(scratchRoot, ['--git-dir', bareRepoDir, 'rev-parse', `refs/heads/${branchName}`]).trim();
assert.equal(remoteRefSha, commit.sha, 'Expected bare remote branch to match pushed commit SHA.');
await assert.rejects(
  workspace.push({
    workspacePath: ws.workspacePath,
    branchName,
    expectedSha: ws.baseSha,
    auth: localAuth,
  }),
  'Expected non-fast-forward push to fail without --force.',
);
console.log(`[ok] commitAll + push: owner-authored commit with Software-Factory-Run trailer pushed without --force to ${branchName}`);

// 6. Optional live SDK verification when COPILOT_TOKEN or GITHUB_TOKEN is provided
const liveToken = (process.env.COPILOT_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();
if (liveToken.length === 0) {
  await workspace.cleanup(ws.workspacePath);
  console.log('[pass] Offline workspace + permission-guard proof passed.');
  console.log('To also run live @github/copilot-sdk session verification, re-run with COPILOT_TOKEN (or GITHUB_TOKEN) set in the environment.');
  process.exit(0);
}

console.log('[live] Token detected in environment; running live @github/copilot-sdk local session proof...');

async function resolveLiveModel(token) {
  const configured = (process.env.COPILOT_MODEL ?? '').trim();
  if (configured.length > 0) return configured;
  try {
    const catalog = await inspectCatalogWithSdk(token);
    const enabled = (catalog.models ?? []).find((entry) => entry.policy === 'enabled')?.id;
    if (enabled) return enabled;
  } catch {
    // Fall back to a lightweight default model if catalog lookup is unavailable.
  }
  return 'gpt-5-mini';
}

const model = await resolveLiveModel(liveToken);
const db = new SQLite(':memory:');
try {
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('identity','owner','github','github.com','1');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','1','1','https://github.com/owner/proof');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','owner','identity',1);
  `);
  const store = createRunStore(db);
  const liveRunId = store.createRun({
    requesterId: 'owner',
    connectionId: 'conn',
    repoId: 'repo',
    identityId: 'identity',
    connectionGeneration: 1,
    copilotAccountId: 'copilot',
    repoOwner: 'owner',
    repoName: 'proof',
    providerRepoId: '1',
    defaultBranch: 'main',
    requesterLogin: 'owner',
    requesterGithubId: '1',
    workItemKey: '1',
    parentIssueNumber: 1,
    title: 'Live local SDK proof',
    issueUrl: 'https://github.com/owner/proof/issues/1',
    workMode: 'factory_managed',
    planner: { model, reasoningEffort: null },
    implementer: { model, reasoningEffort: null },
    reviewer: { model, reasoningEffort: null, sameFamily: true },
    merger: { model, reasoningEffort: null },
  });
  const sessionRow = store.addSession({
    runId: liveRunId,
    pieceId: null,
    role: 'planner',
    workMode: 'factory_managed',
    model,
    reasoningEffort: null,
    sessionId: null,
    headSha: commit.sha,
    pendingTurnId: null,
  });
  store.addLocalTurn({
    sessionRowId: sessionRow.id,
    runId: liveRunId,
    passKind: 'planner_initial',
    baseSha: commit.sha,
  });

  const supervisor = createLocalSessionSupervisor({
    store,
    activityIngest: createActivityIngest({ store, bus: createActivityEventBus() }),
    turnTimeoutMs: 120_000,
  });

  const liveProofFile = join(ws.workspacePath, 'live-proof.txt');
  const prompt = [
    `Workspace root (canonical absolute path): ${ws.workspacePath}`,
    `Create or update ${liveProofFile} with the exact single line: live-sdk-ok`,
    'Then run the shell command: node -e "console.log(2 + 2)"',
    'Do not modify any files outside the workspace or inside .git or .github/workflows.',
  ].join('\n');

  supervisor.enqueue({
    runId: liveRunId,
    sessionRowId: sessionRow.id,
    pieceId: null,
    passKind: 'planner_initial',
    workspacePath: ws.workspacePath,
    model,
    reasoningEffort: null,
    prompt,
    promptSummary: 'Create live-proof.txt and run node check',
    copilotToken: async () => liveToken,
  });

  const deadline = Date.now() + 130_000;
  let pollDelayMs = 100;
  while (supervisor.isLive(sessionRow.id) && Date.now() < deadline) {
    await delay(pollDelayMs);
    pollDelayMs = Math.min(500, Math.round(pollDelayMs * 1.5));
  }
  if (supervisor.isLive(sessionRow.id)) {
    await supervisor.abortAll();
    throw new Error('Live local Copilot SDK session timed out.');
  }

  const turn = store.localTurn(sessionRow.id);
  assert.ok(turn !== undefined && turn.status === 'completed', `Live local session did not complete cleanly (status=${turn?.status ?? 'missing'}, category=${turn?.failureCategory ?? 'none'}, code=${turn?.errorCode ?? 'none'}).`);

  assert.equal(existsSync(liveProofFile), true, 'Expected live session to create live-proof.txt inside workspace.');
  const content = readFileSync(liveProofFile, 'utf8').trim();
  assert.ok(content.includes('live-sdk-ok'), 'Expected live-proof.txt to contain live-sdk-ok.');

  const activityEvents = store.activityEvents(liveRunId, { sessionRowId: sessionRow.id, limit: 200 });
  assert.ok(activityEvents.length > 0, 'Expected redacted local session activity events to be recorded.');
  assert.equal(JSON.stringify(activityEvents).includes(liveToken), false, 'Live token MUST never appear in persisted activity events.');

  const validation = await workspace.validateChanges(ws.workspacePath);
  assert.equal(validation.ok, true, 'Expected workspace changes from live session to pass validation.');

  const updatedSession = store.sessions(liveRunId).find((row) => row.id === sessionRow.id);
  const aiCredits = updatedSession?.usage?.aiCredits ?? null;
  const premiumRequests = updatedSession?.usage?.premiumRequests ?? null;
  const activityCategories = store.activity(liveRunId, 50).map((item) => `${item.kind}:${item.label}`);

  console.log(`[ok] live @github/copilot-sdk session completed (model=${model}, events=${activityEvents.length}, toolCalls=${turn.toolCallCount})`);
  console.log(`[metrics] aiCredits=${aiCredits ?? 'unavailable'} premiumRequests=${premiumRequests ?? 'unavailable'}`);
  console.log(`[activity] ${activityCategories.length > 0 ? activityCategories.join(', ') : 'none'}`);

  await supervisor.abortAll();
} finally {
  if (db.open) db.close();
  await workspace.cleanup(ws.workspacePath);
}

console.log('[pass] Offline workspace + permission-guard + live SDK proof passed.');
EOF
