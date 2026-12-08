#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop package tests failed: %s\n' "$1" >&2
  exit 1
}

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
cd "$repo"
scratch=$(mktemp -d "$PWD/.desktop-package-tests.XXXXXX")
cleanup() {
  chmod -R u+w "$scratch" 2>/dev/null || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT
revision=$(git rev-parse HEAD)
manifest=scripts/desktop-targets.json
runtime_tool=scripts/desktop-resource-manifest.mjs
checker=scripts/check-desktop-resources.sh

node --input-type=module <<'NODE' ||
import { readFileSync } from 'node:fs';
const root = JSON.parse(readFileSync('package.json', 'utf8'));
const service = JSON.parse(readFileSync(
  'node_modules/@wdio/tauri-service/package.json',
  'utf8',
));
const expected = {
  '@wdio/cli': '9.31.9',
  '@wdio/local-runner': '9.31.9',
  '@wdio/mocha-framework': '9.31.9',
  '@wdio/spec-reporter': '9.31.2',
};
for (const [name, version] of Object.entries(expected)) {
  if (root.devDependencies[name] !== version) {
    throw new Error(`${name} must be pinned to ${version}`);
  }
}
if (service.peerDependencies.webdriverio !== '^9.0.0') {
  throw new Error('The installed Tauri service no longer targets WebdriverIO 9');
}
NODE
  fail 'installed desktop E2E runner versions do not match @wdio/tauri-service'
grep -Fq \
  "FACTORY_DESKTOP_SMOKE_READY_FILE: resolve(profile, 'ready')" \
  tests/desktop/wdio.conf.ts ||
  fail 'installed-app E2E does not publish controlled portal readiness'
grep -Fq -- '    -A \' scripts/desktop-smoke-macos.sh ||
  fail 'macOS native smoke does not grant its isolated test binary Keychain access'
grep -Fq "'-A'," tests/desktop/wdio.conf.ts ||
  fail 'macOS installed-app E2E does not grant Keychain access'
! grep -Fq -- '-k "$keychain"' scripts/desktop-smoke-macos.sh ||
  fail 'macOS generic-password commands use an unsupported -k option'
grep -Fq 'desktop-test-macos-keyring.sh' .github/workflows/desktop-ci.yml ||
  fail 'macOS CI does not exercise native Keychain first-run creation'
grep -Fq 'desktop-test-macos-keyring.sh' \
  .github/workflows/desktop-release.yml ||
  fail 'macOS release does not exercise native Keychain first-run creation'
grep -Fq '  contents: read' .github/workflows/desktop-release.yml ||
  fail 'desktop release grants build jobs write access'
grep -Fq 'bash scripts/sign-desktop-release.sh' \
  .github/workflows/desktop-release.yml ||
  fail 'desktop release publishes packages before signing'
grep -Fq 'bash scripts/download-desktop-prior.sh' \
  .github/workflows/desktop-release.yml ||
  fail 'desktop release cannot exercise a prior verified package'
grep -Fq 'bash scripts/download-desktop-prior.sh' \
  .github/workflows/desktop-ci.yml ||
  fail 'desktop CI cannot exercise a prior verified package'
grep -Fq 'npm run desktop:e2e' .github/workflows/desktop-release.yml ||
  fail 'desktop release does not run installed-app E2E'
! grep -Fq 'Validate macOS package contract' \
  .github/workflows/desktop-release.yml ||
  fail 'desktop release replaces macOS native smoke with a static check'
grep -Fq 'publish-assets' .github/workflows/desktop-release.yml ||
  fail 'desktop release does not stage unique provenance assets'
grep -Fq 'FACTORY_DESKTOP_SMOKE_EVIDENCE: ${{ runner.temp }}/desktop-release/desktop-smoke.json' \
  .github/workflows/desktop-release.yml ||
  fail 'desktop release smoke evidence is uploaded outside the package artifact root'
grep -Fq 'needs.resolve.outputs.revision' \
  .github/workflows/desktop-release.yml ||
  fail 'desktop release builds are not bound to one resolved revision'
grep -Fq 'commits/$RELEASE_TAG' .github/workflows/desktop-release.yml ||
  fail 'desktop release does not recheck its tag before publication'
grep -Fq 'FACTORY_DESKTOP_E2E_EVIDENCE' \
  .github/workflows/desktop-release.yml ||
  fail 'desktop release does not request installed-app E2E evidence'
grep -Fq 'verify-desktop-release.sh" "$target" "$package" \' \
  scripts/download-desktop-prior.sh ||
  fail 'prior package verification output is not constrained to stderr/empty'
grep -Fq 'desktop-e2e.json' scripts/stage-desktop-release-assets.sh ||
  fail 'desktop release assembly does not validate installed-app E2E evidence'
grep -Fq 'desktop-resource-manifest.mjs' scripts/sign-desktop-release.sh ||
  fail 'macOS signing does not refresh signed runtime manifests'
grep -Fq -- '--lock "$repo/package-lock.json"' \
  scripts/sign-desktop-release.sh ||
  fail 'macOS signing expects a package lock removed from the staged runtime'
grep -Fq 'chmod -R u+w "$scratch/signed-root/Software Factory.app"' \
  scripts/sign-desktop-release.sh ||
  fail 'macOS signing does not make the extracted app writable'
grep -Fq 'xcrun notarytool submit' scripts/sign-desktop-release.sh ||
  fail 'macOS release package is not submitted for notarization'
grep -Fq 'apple-notarized' scripts/desktop-smoke-macos.sh ||
  fail 'macOS release smoke does not preserve the Developer ID signature'
grep -Fq 'com.apple.security.cs.allow-jit' \
  scripts/sign-desktop-release.sh ||
  fail 'macOS release signing omits the packaged Node JIT entitlement'
grep -Fq 'signtool' scripts/sign-desktop-release.sh ||
  fail 'Windows release package is not Authenticode signed'
grep -Fq 'gpg --batch --verify' scripts/sign-desktop-release.sh ||
  fail 'Linux release package has no detached GPG signature verification'
grep -Fq 'verify-desktop-release.sh' .github/workflows/desktop-release.yml ||
  fail 'desktop release does not independently reverify signed packages'
grep -Fq 'DESKTOP_RELEASE_WINDOWS_CERTIFICATE_THUMBPRINT' \
  scripts/verify-desktop-release.sh ||
  fail 'prior Windows package signer is not pinned'
grep -Fq 'DESKTOP_RELEASE_APPLE_TEAM_ID' scripts/verify-desktop-release.sh ||
  fail 'prior macOS package team is not pinned'

node --input-type=module - "$scratch/release-evidence" <<'NODE'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

const root = process.argv[2];
const revision = '1'.repeat(40);
const targets = [
  ['x86_64-unknown-linux-gnu', 'AppImage', 'gpg'],
  ['x86_64-pc-windows-msvc', 'msi', 'authenticode'],
  ['aarch64-apple-darwin', 'dmg', 'apple-notarized'],
];
const platforms = ['linux', 'windows', 'macos'];
for (const [index, [target, extension, method]] of targets.entries()) {
  const directory = path.join(root, target);
  const packagePath = path.join(directory, `Software Factory.${extension}`);
  const signedBytes = `signed ${target}`;
  mkdirSync(directory, { recursive: true });
  writeFileSync(packagePath, signedBytes);
  writeFileSync(
    path.join(directory, 'runtime-manifest.json'),
    `${JSON.stringify({ target, revision }, null, 2)}\n`,
  );
  writeFileSync(path.join(directory, 'resources.paths'), 'f ./bin/node\0');
  writeFileSync(path.join(directory, 'resources.sha256'), `${'0'.repeat(64)}  ./bin/node\n`);
  writeFileSync(path.join(directory, 'build-evidence.json'), `${JSON.stringify({
    schemaVersion: 1,
    mode: 'production',
    target,
    bundle: extension,
    revision,
    source: 'committed-git-archive',
    package: {
      name: path.basename(packagePath),
      sha256: '0'.repeat(64),
      bytes: 0,
    },
    runtime: target === 'x86_64-pc-windows-msvc'
      ? {
        msiProductCode: '{11111111-1111-5111-8111-111111111111}',
        msiPackageCode: '{22222222-2222-5222-8222-222222222222}',
        msiUpgradeCode: '{33333333-3333-5333-8333-333333333333}',
      }
      : {},
  }, null, 2)}\n`);
  if (method === 'gpg') {
    writeFileSync(`${packagePath}.asc`, 'signature');
    writeFileSync(
      path.join(directory, 'desktop-release-signing-public-key.asc'),
      'public key',
    );
  }
  const refresh = spawnSync(process.execPath, [
    'scripts/desktop-release-evidence.mjs',
    'refresh',
    '--target', target,
    '--package', packagePath,
    '--method', method,
  ]);
  if (refresh.status !== 0) {
    throw new Error(refresh.stderr.toString() || 'refresh failed');
  }
  const verify = () => spawnSync(process.execPath, [
    'scripts/desktop-release-evidence.mjs',
    'verify',
    '--target', target,
    '--package', packagePath,
  ]);
  if (verify().status !== 0) throw new Error('fresh release evidence did not verify');
  writeFileSync(packagePath, `tampered ${target}`);
  if (verify().status === 0) throw new Error('tampered release evidence was accepted');
  writeFileSync(packagePath, signedBytes);
  if (verify().status !== 0) throw new Error('restored release evidence did not verify');
  const release = JSON.parse(readFileSync(
    path.join(directory, 'release-signature.json'),
    'utf8',
  ));
  if (release.target !== target || release.method !== method || release.verified !== true) {
    throw new Error('release signature evidence is incomplete');
  }
  const cases = {
    clean_install: { status: 'pass' },
    exact_package_digest: {
      status: 'pass',
      sha256: release.package.sha256,
    },
    exact_installed_resources: { status: 'pass' },
    first_launch: {
      status: 'pass',
      appPid: 101,
      guardianPid: 102,
      nodePid: 103,
      proxyPort: 43123,
      sidecarPort: 43122,
      webviewProcesses: target === 'x86_64-pc-windows-msvc' ? 1 : 0,
    },
    native_webview_fastify_portal: {
      status: 'pass',
      domReadyMarker: true,
      readyOrigin: 'http://127.0.0.1:43123/',
    },
    ordinary_browser_rejection: { status: 'pass', httpStatus: 404 },
    direct_sidecar_rejection: { status: 'pass', httpStatus: 404 },
    process_hierarchy: {
      status: 'pass',
      guardians: 1,
      nodes: 1,
      webviews: target === 'x86_64-pc-windows-msvc' ? 1 : 0,
    },
    second_launch_rejection: { status: 'pass' },
    normal_close: { status: 'pass' },
    forced_native_exit: { status: 'pass' },
    unexpected_sidecar_exit: { status: 'pass' },
    cleanup: {
      status: 'pass',
      listeners: 0,
      orphans: 0,
      activeLocks: 0,
      postCloseRelaunchAcquired: true,
    },
    restart_persistence: { status: 'pass' },
    missing_key_fail_closed: {
      status: 'pass',
      keyRecreated: false,
      vaultMutated: false,
    },
    upgrade: {
      status: 'not-applicable',
      applicable: false,
      priorProductCode: null,
      priorRemoved: null,
    },
    uninstall: {
      status: 'pass',
      filesAbsent: true,
      registrationAbsent: target === 'x86_64-pc-windows-msvc' ? true : null,
      productCode: target === 'x86_64-pc-windows-msvc'
        ? '{11111111-1111-5111-8111-111111111111}'
        : null,
    },
  };
  const windows = target === 'x86_64-pc-windows-msvc';
  const processRows = [
    {
      label: 'current',
      role: 'app',
      pid: 101,
      startIdentity: 'start-101',
      executable: windows ? 'C:\\Factory\\software-factory.exe' : '/factory/software-factory',
    },
    {
      label: 'current',
      role: 'guardian',
      pid: 102,
      startIdentity: 'start-102',
      executable: windows
        ? 'C:\\Factory\\factory-desktop-guardian.exe'
        : '/factory/factory-desktop-guardian',
    },
    {
      label: 'current',
      role: 'node',
      pid: 103,
      startIdentity: 'start-103',
      executable: windows ? 'C:\\Factory\\node.exe' : '/factory/bin/node',
    },
  ];
  if (windows) {
    processRows.push({
      label: 'current',
      role: 'webview',
      pid: 104,
      startIdentity: 'start-104',
      executable: 'C:\\WebView2\\msedgewebview2.exe',
    });
  }
  const buildEvidencePath = path.join(directory, 'build-evidence.json');
  const buildEvidenceSha256 = createHash('sha256')
    .update(readFileSync(buildEvidencePath))
    .digest('hex');
  const smokePackage = {
    name: release.package.name,
    sha256: release.package.sha256,
  };
  writeFileSync(path.join(directory, 'desktop-smoke.json'), `${JSON.stringify({
    schemaVersion: 2,
    kind: 'desktop-smoke',
    mode: 'production',
    target,
    package: smokePackage,
    priorPackage: null,
    startedAt: '2026-12-08T10:00:00.000Z',
    finishedAt: '2026-12-08T10:00:01.000Z',
    elapsedMs: 1000,
    provenance: {
      script: `desktop-smoke-${platforms[index]}.sh`,
      revision,
      buildEvidenceSha256,
      priorBuildEvidenceSha256: null,
      msi: windows ? {
        productCode: '{11111111-1111-5111-8111-111111111111}',
        packageCode: '{22222222-2222-5222-8222-222222222222}',
        upgradeCode: '{33333333-3333-5333-8333-333333333333}',
      } : null,
      priorMsi: null,
    },
    processes: processRows,
    cases,
  }, null, 2)}\n`);
  const journeys = [
    'renders_the_packaged_Fastify_origin',
    'reaches_health_through_the_native_proxy',
    'keeps_the_channel_out_of_page_state',
    'reports_expected_api_errors',
    'stays_on_the_factory_origin_for_unapproved_navigation',
    'rejects_native_capability_access',
    'supervises_guardian_and_node_children',
  ];
  writeFileSync(path.join(directory, 'desktop-e2e.json'), `${JSON.stringify({
    schemaVersion: 1,
    kind: 'desktop-e2e',
    revision,
    target,
    mode: 'e2e',
    package: release.package,
    status: 'pass',
    journeys: journeys.map((name) => ({ name, status: 'pass' })),
    processExit: {
      status: 'pass',
      processes: [
        { pid: 101, startIdentity: 'start-101', executable: 'software-factory.exe' },
        { pid: 102, startIdentity: 'start-102', executable: 'factory-desktop-guardian.exe' },
        { pid: 103, startIdentity: 'start-103', executable: 'node.exe' },
      ],
    },
    startedAt: '2026-12-08T10:00:00.000Z',
    finishedAt: '2026-12-08T10:00:01.000Z',
  }, null, 2)}\n`);
  const e2eBuildEvidencePath = path.join(
    directory,
    'desktop-e2e-build-evidence.json',
  );
  writeFileSync(e2eBuildEvidencePath, `${JSON.stringify({
    mode: 'e2e',
    target,
    revision,
    package: release.package,
  }, null, 2)}\n`);
  const e2eVerify = spawnSync(process.execPath, [
    'scripts/desktop-e2e-evidence.mjs',
    'verify',
    '--target', target,
    '--revision', revision,
    '--evidence', path.join(directory, 'desktop-e2e.json'),
    '--build-evidence', e2eBuildEvidencePath,
  ]);
  if (e2eVerify.status !== 0) {
    throw new Error(e2eVerify.stderr.toString() || 'E2E evidence was rejected');
  }
  const e2ePath = path.join(directory, 'desktop-e2e.json');
  const e2eEvidence = JSON.parse(readFileSync(e2ePath, 'utf8'));
  e2eEvidence.journeys[0].status = 'skipped';
  writeFileSync(e2ePath, `${JSON.stringify(e2eEvidence, null, 2)}\n`);
  if (spawnSync(process.execPath, [
    'scripts/desktop-e2e-evidence.mjs',
    'verify',
    '--target', target,
    '--revision', revision,
    '--evidence', e2ePath,
    '--build-evidence', e2eBuildEvidencePath,
  ]).status === 0) {
    throw new Error('Skipped E2E evidence was accepted');
  }
  e2eEvidence.journeys[0].status = 'pass';
  writeFileSync(e2ePath, `${JSON.stringify(e2eEvidence, null, 2)}\n`);
  cpSync(
    directory,
    path.join(root, 'artifacts', `release-${platforms[index]}`),
    { recursive: true },
  );
}
NODE
if ! bash scripts/stage-desktop-release-assets.sh \
  "$scratch/release-evidence/artifacts" \
  "$scratch/release-evidence/publish-assets" \
  '1111111111111111111111111111111111111111' \
  > "$scratch/release-stage.log" 2>&1; then
  cat "$scratch/release-stage.log" >&2
  fail 'desktop release asset staging rejected complete signed evidence'
fi
node --input-type=module - \
  "$scratch/release-evidence/artifacts/release-linux/desktop-smoke.json" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const evidence = JSON.parse(readFileSync(process.argv[2], 'utf8'));
delete evidence.cases.cleanup;
writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
NODE
if bash scripts/stage-desktop-release-assets.sh \
  "$scratch/release-evidence/artifacts" \
  "$scratch/release-evidence/publish-assets" \
  '1111111111111111111111111111111111111111' \
  > "$scratch/incomplete-release.log" 2>&1; then
  fail 'desktop release asset staging accepted incomplete smoke evidence'
fi

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) target=x86_64-unknown-linux-gnu ;;
  MINGW*:x86_64) target=x86_64-pc-windows-msvc ;;
  Darwin:arm64) target=aarch64-apple-darwin ;;
  *) fail 'tests require Linux x64, Windows x64 or macOS arm64' ;;
esac

IFS='|' read -r node_executable sqlite_prebuild copilot_package bundle < <(
  node --input-type=module - "$manifest" "$target" <<'NODE'
import { readFileSync } from 'node:fs';
const [path, target] = process.argv.slice(2);
const row = JSON.parse(readFileSync(path, 'utf8')).find(
  (candidate) => candidate.target === target,
);
if (!row) throw new Error(`Missing ${target}`);
process.stdout.write(
  `${[row.nodeExecutable, row.sqlitePrebuild, row.copilotPackage, row.bundle].join('|')}\n`,
);
NODE
)

runtime="$scratch/runtime"
mkdir -p -- \
  "$runtime/dist/web/assets" \
  "$runtime/dist/server/management" \
  "$runtime/dist/server/persistence" \
  "$runtime/licenses/node" \
  "$runtime/licenses/packages" \
  "$runtime/node_modules/better-sqlite3/prebuilds" \
  "$runtime/node_modules/@github/copilot-sdk" \
  "$runtime/node_modules/@github/${copilot_package#@github/}" \
  "$runtime/node_modules/root-optional" \
  "$runtime/node_modules/recursive-optional"

cp -- src/server/persistence/*.sql "$runtime/dist/server/persistence/"
printf '<!doctype html><main>factory</main>\n' > "$runtime/dist/web/index.html"
printf 'globalThis.packageTest = true;\n' > "$runtime/dist/web/assets/app.js"
printf 'export async function runDesktopSidecar() {}\n' \
  > "$runtime/dist/server/management/desktop-sidecar.js"
printf 'export {};\n' > "$runtime/dist/server/main.js"
printf 'export {};\n' > "$runtime/dist/server/persistence/open.js"
printf 'export {};\n' > "$runtime/dist/server/persistence/migrations.js"
printf '{"revision":"%s","builtAt":"2026-01-02T03:04:05.000Z","runUrl":null}\n' \
  "$revision" > "$runtime/dist/build.json"
printf 'Node test license\n' > "$runtime/licenses/node/LICENSE"

cat > "$runtime/package.json" <<'JSON'
{
  "name": "software-factory",
  "version": "0.1.0",
  "type": "module",
  "dependencies": {
    "@github/copilot-sdk": "1.0.34",
    "better-sqlite3": "13.2.0"
  },
  "optionalDependencies": {
    "root-optional": "1.0.0"
  },
  "devDependencies": {
    "dompurify": "3.4.18",
    "vitest": "5.1.1"
  }
}
JSON
cat > "$runtime/node_modules/better-sqlite3/package.json" <<'JSON'
{"name":"better-sqlite3","version":"13.2.0","license":"MIT","optionalDependencies":{"recursive-optional":"2.0.0"}}
JSON
printf "const redacted = { password: '<TOKEN>' };\\nconst help = { client_secret: 'example' };\\nconst secret = configured.providerSecret;\\nconst schema = { secretValue: BufferSource };\\nconst options={connectionString:e,disableTracking:true};\\nconst prefix='github_pat_gho_ghp_ghu_ghs_ghr_';\\nconst db={connectionString:'postgres://postgres@localhost/postgres'};\\nconst scannerExamples = { password: \\\"password='<PASSWORD>'\\\", clientSecret: \\\"client_secret='<CLIENT_SECRET>'\\\", authorization: \\\"Authorization: 'Bearer \${AUTH_TOKEN}'\\\", connection: \\\"connectionString='postgres://factory:change-me@localhost/factory'\\\" };\\n" \
  > "$runtime/node_modules/better-sqlite3/README.md"
printf 'e.ProgressToken=e.createMessageConnection=e.NullLogger;const definition={"$type":"RegexToken","regex":"/[A-Za-z0-9_]+/" };password=requestCurrentURL;token=StringPrototypeSlice;const keyOptions={passphrase:passphrase??null};password=$GITHUB_TOKEN;const token = await tokenForAccount();const key = sha256Hex(payload);const options = {gitHubToken:token,token:current};const {access_token:token,refresh_token:refresh}=body;const schema={secret:nonempty};const syntax={invalid_key:"invalid_key",POINT_KEY:"point"};const accessToken=string(payload["access_token"]);const output={refreshToken:refreshed === undefined ? previous : refreshed};const error={token:`merge ${t}`};const lexerError={token:"<TOKEN>"};const warning=`token: `+value;const next=`text`;const label = enabled ? "Disable repository authorization" : "Enable repository authorization";declare function build(token: IToken): string;\\n' \
  > "$runtime/node_modules/better-sqlite3/scanner-source.js"
node --input-type=module - "$runtime/node_modules/better-sqlite3/scanner-diagnostics.bin" <<'NODE'
import { writeFileSync } from 'node:fs';
writeFileSync(
  process.argv[2],
  Buffer.concat([
    Buffer.from('wsse:Password\0\0\0http://schemas.xmlsoap.org/ws/2005/02/trust'),
    Buffer.from('\0\0PKeyAuth AuthToken="\0\0\0PKeyAuth Context="'),
    Buffer.from('\0password:<PASSWORD>\0secret=$TOKEN\0'),
    Buffer.concat([Buffer.from('Engine token: integrity='), Buffer.from([0xc0, 0x0b])]),
    Buffer.concat([Buffer.from('\0token='), Buffer.from([0x80]), Buffer.from([0])]),
  ]),
);
NODE
mkdir -p -- "$runtime/node_modules/better-sqlite3/docs"
printf '```sh\ncurl localhost:8080/auth?username=admin&password="<PASSWORD>"\n```\n' \
  > "$runtime/node_modules/better-sqlite3/docs/TypeScript.md"
cat > "$runtime/node_modules/better-sqlite3/docs/credential-placeholders.md" <<'EOF'
password = "change-me"
password = "example"
password = "[REDACTED]"
password = "<PASSWORD>"
password = "EXAMPLE"
password = "process.env.PASSWORD"
client_secret = "your-token"
client_secret = "YOUR-TOKEN"
client_secret = "<client-secret>"
Authorization: Bearer my-token
Authorization: bearer my-token
Authorization: Token <token>
Authorization: Basic ********
Authorization: Bearer <token>
token = "${TOKEN}"
token = "$TOKEN"
token = "PLACEHOLDER"
token = "my-token"
token = "********"
apiKey = "<API_KEY>"
token = "<TOKEN>"
password = "<PASSWORD>"
token = "${TOKEN:-placeholder}"
token = "${TOKEN:-$FALLBACK}"
client_secret = "${CLIENT_SECRET:-your-token}"
connectionString = "postgres://factory:change-me@localhost/factory?token=${TOKEN}&client_secret=your-token"
https://example.test/callback?token=********&client_secret=${CLIENT_SECRET}
EOF
mkdir -p -- "$runtime/node_modules/better-sqlite3/schemas"
cat > "$runtime/node_modules/better-sqlite3/schemas/credential.schema.json" <<'EOF'
{
  "api-key": "<API_KEY>",
  "token": "<TOKEN>"
}
EOF
mkdir -p -- "$runtime/node_modules/dompurify"
cat > "$runtime/node_modules/@github/copilot-sdk/package.json" <<JSON
{"name":"@github/copilot-sdk","version":"1.0.34","license":"MIT","dependencies":{"dompurify":"3.4.18"},"optionalDependencies":{"$copilot_package":"1.0.34"}}
JSON
cat > "$runtime/node_modules/dompurify/package.json" <<'JSON'
{"name":"dompurify","version":"3.4.18","license":"MPL-2.0"}
JSON
printf '{"name":"recursive-optional","version":"2.0.0","license":"MIT"}\n' \
  > "$runtime/node_modules/recursive-optional/package.json"
mkdir -p -- \
  "$runtime/licenses/packages/node_modules/better-sqlite3" \
  "$runtime/licenses/packages/node_modules/@github/copilot-sdk" \
  "$runtime/licenses/packages/node_modules/dompurify" \
  "$runtime/licenses/packages/node_modules/@github/${copilot_package#@github/}" \
  "$runtime/licenses/packages/node_modules/root-optional" \
  "$runtime/licenses/packages/node_modules/recursive-optional"
printf 'MIT\n' > "$runtime/licenses/packages/node_modules/better-sqlite3/LICENSE"
printf 'MIT\n' > "$runtime/licenses/packages/node_modules/@github/copilot-sdk/LICENSE"
printf 'MPL-2.0\n' > "$runtime/licenses/packages/node_modules/dompurify/LICENSE"
printf 'MIT\n' \
  > "$runtime/licenses/packages/node_modules/@github/${copilot_package#@github/}/LICENSE"
printf 'MIT\n' > "$runtime/licenses/packages/node_modules/root-optional/LICENSE"
printf 'MIT\n' > "$runtime/licenses/packages/node_modules/recursive-optional/LICENSE"

case "$target" in
  x86_64-pc-windows-msvc)
    platform=win32
    arch=x64
    guardian=factory-desktop-guardian.exe
    copilot_executables=(
      'prebuilds/win32-x64/copilot-runtime.exe'
      'plugins/computer-use/computer-use-mcp.exe'
      'plugins/computer-use/CopilotComputerUse.exe'
      'ripgrep/bin/win32-x64/rg.exe'
      'tgrep/bin/win32-x64/tgrep.exe'
    )
    copilot_os=win32
    ;;
  x86_64-unknown-linux-gnu)
    platform=linux
    arch=x64
    guardian=factory-desktop-guardian
    copilot_executables=(
      'prebuilds/linux-x64/copilot-runtime'
      'ripgrep/bin/linux-x64/rg'
      'tgrep/bin/linux-x64/tgrep'
    )
    copilot_os=linux
    ;;
  aarch64-apple-darwin)
    platform=darwin
    arch=arm64
    guardian=factory-desktop-guardian
    copilot_executables=(
      'prebuilds/darwin-arm64/copilot-runtime'
      'plugins/computer-use/computer-use-mcp'
      'plugins/computer-use/Copilot Computer Use.app/Contents/MacOS/Copilot Computer Use'
      'ripgrep/bin/darwin-arm64/rg'
      'tgrep/bin/darwin-arm64/tgrep'
    )
    copilot_os=darwin
    ;;
esac
koffi_package="@koromix/koffi-$copilot_os-$arch"
koffi_target_directory="${copilot_os}_${arch}"
mkdir -p -- \
  "$runtime/node_modules/@koromix/${koffi_package#@koromix/}/$koffi_target_directory" \
  "$runtime/licenses/packages/node_modules/@koromix/${koffi_package#@koromix/}"
cat > "$runtime/node_modules/@koromix/${koffi_package#@koromix/}/package.json" <<JSON
{"name":"$koffi_package","version":"3.3.6","license":"MIT","os":["$copilot_os"],"cpu":["$arch"]}
JSON
printf 'MIT\n' \
  > "$runtime/licenses/packages/node_modules/@koromix/${koffi_package#@koromix/}/LICENSE"
cat > "$runtime/node_modules/better-sqlite3/package.json" <<JSON
{"name":"better-sqlite3","version":"13.2.0","license":"MIT","optionalDependencies":{"recursive-optional":"2.0.0","$koffi_package":"3.3.6"}}
JSON
root_libc=
[[ $copilot_os != linux ]] || root_libc=',"libc":["glibc"]'
printf '{"name":"root-optional","version":"1.0.0","license":"MIT","os":["%s"],"cpu":["%s"]%s}\n' \
  "$copilot_os" "$arch" "$root_libc" \
  > "$runtime/node_modules/root-optional/package.json"
cat > "$runtime/node_modules/@github/${copilot_package#@github/}/package.json" <<JSON
{"name":"$copilot_package","version":"1.0.34","license":"MIT","os":["$copilot_os"],"cpu":["$arch"]}
JSON

cat > "$scratch/fixture.rs" <<RUST
fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        print!("factory-desktop-guardian 0.1.0");
    } else {
        print!("v24.22.3:$platform:$arch");
    }
}
RUST
cat > "$scratch/wrong-node.rs" <<RUST
fn main() {
    print!("v24.22.3:wrong-platform:$arch");
}
RUST
cat > "$scratch/wrong-guardian.rs" <<RUST
fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        print!("factory-desktop-guardian 9.9.9");
    } else {
        print!("v24.22.3:$platform:$arch");
    }
}
RUST
cat > "$scratch/native-fixture.rs" <<'RUST'
#[unsafe(no_mangle)]
pub extern "C" fn factory_package_test() -> u32 {
    42
}
RUST
fake_executable="$scratch/fake-executable"
wrong_node="$scratch/wrong-node"
wrong_guardian="$scratch/wrong-guardian"
native_fixture="$scratch/native-fixture"
if [[ $target == x86_64-pc-windows-msvc ]]; then
  fake_executable+=.exe
  wrong_node+=.exe
  wrong_guardian+=.exe
  native_fixture+=.dll
elif [[ $target == aarch64-apple-darwin ]]; then
  native_fixture+=.dylib
else
  native_fixture+=.so
fi
rustc "$scratch/fixture.rs" -o "$fake_executable"
rustc "$scratch/wrong-node.rs" -o "$wrong_node"
rustc "$scratch/wrong-guardian.rs" -o "$wrong_guardian"
rustc --crate-type cdylib "$scratch/native-fixture.rs" -o "$native_fixture"
node --input-type=module - "$scratch/other-format.node" "$target" <<'NODE'
import { writeFileSync } from 'node:fs';
const [output, target] = process.argv.slice(2);
const arch = target === 'aarch64-apple-darwin'
  ? 0xaa64
  : target === 'x86_64-pc-windows-msvc'
    ? 0x3e
    : 0x8664;
let bytes;
if (target === 'x86_64-pc-windows-msvc' || target === 'aarch64-apple-darwin') {
  bytes = Buffer.alloc(80);
  bytes.set([0x7f, 0x45, 0x4c, 0x46], 0);
  bytes[4] = 2;
  bytes[5] = 1;
  bytes[6] = 1;
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(target === 'aarch64-apple-darwin' ? 183 : 62, 18);
  bytes.writeUInt16LE(64, 52);
} else {
  bytes = Buffer.alloc(128);
  bytes[0] = 0x4d;
  bytes[1] = 0x5a;
  bytes.writeUInt32LE(64, 0x3c);
  bytes.write('PE\0\0', 64, 'ascii');
  bytes.writeUInt16LE(arch, 68);
}
writeFileSync(output, bytes);
NODE
other_format="$scratch/other-format.node"

mkdir -p -- "$(dirname -- "$runtime/$node_executable")"
cp -- "$fake_executable" "$runtime/$node_executable"
chmod +x "$runtime/$node_executable" 2>/dev/null || true
cp -- "$fake_executable" "$runtime/$guardian"
chmod +x "$runtime/$guardian" 2>/dev/null || true
cp -- "$fake_executable" "$runtime/node_modules/better-sqlite3/prebuilds/$sqlite_prebuild"
cp -- "$native_fixture" \
  "$runtime/node_modules/@koromix/${koffi_package#@koromix/}/$koffi_target_directory/koffi.node"
for executable in "${copilot_executables[@]}"; do
  mkdir -p -- "$(dirname -- "$runtime/node_modules/@github/${copilot_package#@github/}/$executable")"
  cp -- "$fake_executable" \
    "$runtime/node_modules/@github/${copilot_package#@github/}/$executable"
  chmod +x \
    "$runtime/node_modules/@github/${copilot_package#@github/}/$executable" \
    2>/dev/null || true
done

create_manifest() {
  node "$runtime_tool" create \
    --root "$1" \
    --target "$target" \
    --revision "$revision" \
    --built-at '2026-01-02T03:04:05.000Z' \
    --lock "$scratch/production-lock.json"
}

assert_rejects() {
  local name=$1 expected=$2
  shift 2
  if "$@" > "$scratch/$name.log" 2>&1; then
    fail "$name was accepted"
  fi
  if ! grep -Fq "$expected" "$scratch/$name.log"; then
    cat "$scratch/$name.log" >&2
    fail "$name did not report: $expected (see $scratch/$name.log)"
  fi
}

assert_accepts() {
  local name=$1
  shift
  if ! "$@" > "$scratch/$name.log" 2>&1; then
    cat "$scratch/$name.log" >&2
    fail "$name was rejected"
  fi
}

[[ ! -e scripts/package-windows-sidecar.sh ]] ||
  fail 'obsolete Windows packager remains'
[[ ! -e scripts/check-windows-resources.sh ]] ||
  fail 'obsolete Windows resource checker remains'
[[ ! -e scripts/windows-package-smoke.sh ]] ||
  fail 'obsolete Windows package smoke remains'
[[ ! -e scripts/windows-install-smoke.sh ]] ||
  fail 'obsolete Windows install smoke remains'
for smoke_script in \
  scripts/desktop-package-smoke.sh \
  scripts/desktop-smoke-linux.sh \
  scripts/desktop-smoke-windows.sh \
  scripts/desktop-smoke-macos.sh
do
  [[ -e $smoke_script ]] || fail "missing native smoke script $smoke_script"
  bash -n "$smoke_script"
done
for smoke_script in \
  scripts/desktop-smoke-linux.sh \
  scripts/desktop-smoke-windows.sh \
  scripts/desktop-smoke-macos.sh
do
  grep -Fq 'scan_evidence_logs' "$smoke_script" ||
    fail "$smoke_script does not scan logs for 64-byte channel values"
  grep -Fq 'scan_known_key_material' "$smoke_script" ||
    fail "$smoke_script does not scan logs for known vault-key material"
  grep -Fq 'process_identity' "$smoke_script" ||
    fail "$smoke_script does not retain process start identities"
  grep -Fq 'record_process_tree' "$smoke_script" ||
    fail "$smoke_script does not retain observed process trees"
  grep -Fq 'stop_process_identity' "$smoke_script" ||
    fail "$smoke_script can kill an unvalidated reused process ID"
done
for smoke_script in scripts/desktop-smoke-linux.sh scripts/desktop-smoke-macos.sh; do
  grep -Fq '[[ -s $marker ]]' "$smoke_script" ||
    fail "$smoke_script treats window visibility as DOM readiness"
  grep -Fq 'probe_one_process()' "$smoke_script" ||
    fail "$smoke_script uses fatal process assertions while polling readiness"
  grep -Fq 'probe_one_port()' "$smoke_script" ||
    fail "$smoke_script uses fatal port assertions while polling readiness"
  grep -Fq 'cleanup started from exit status' "$smoke_script" ||
    fail "$smoke_script does not report its original cleanup status"
done
! grep -Fq 'ps -o comm= -p' scripts/desktop-smoke-linux.sh ||
  fail 'Linux smoke uses the truncated Linux process comm field'
grep -Fq 'readlink -f -- "/proc/$1/exe"' scripts/desktop-smoke-linux.sh ||
  fail 'Linux smoke does not resolve native process names from /proc'
grep -Fq 'tail -n 100 "$smoke/$label-app.log"' \
  scripts/desktop-smoke-linux.sh ||
  fail 'Linux smoke hides captured application output on readiness failure'
grep -Fq 'tail -n 100 "$smoke/$label-app.log"' \
  scripts/desktop-smoke-macos.sh ||
  fail 'macOS smoke hides captured application output on readiness failure'
for smoke_script in scripts/desktop-smoke-linux.sh scripts/desktop-smoke-macos.sh; do
  if [[ $(grep -Fc -- '--max-time 10' "$smoke_script") -lt 2 ]]; then
    fail "$smoke_script has unbounded loopback HTTP probes"
  fi
  grep -Fq 'ready_marker=$marker' "$smoke_script" ||
    fail "$smoke_script does not retain the current readiness marker"
done
grep -Fq 'chmod -R u+w "$smoke"' scripts/desktop-smoke-linux.sh ||
  fail 'Linux smoke cannot remove the frozen extracted AppImage tree'
grep -Fq 'chmod -R u+w "$smoke"' scripts/desktop-smoke-macos.sh ||
  fail 'macOS smoke cannot remove the frozen extracted DMG tree'
grep -Fq 'chmod -R u+w "$install/Software Factory.app"' \
  .github/workflows/desktop-ci.yml ||
  fail 'macOS E2E does not make the extracted application writable'
grep -Fq 'security create-keychain' .github/workflows/desktop-ci.yml ||
  fail 'macOS installed-app E2E does not provision an unlocked Keychain'
grep -Fq 'seed_key_store_entry "$selected_profile"' \
  scripts/desktop-smoke-macos.sh ||
  fail 'macOS installed smoke does not preseed its ephemeral vault key'
grep -Fq 'FACTORY_DESKTOP_E2E_KEYCHAIN' tests/desktop/wdio.conf.ts ||
  fail 'macOS installed-app E2E does not use the prepared Keychain'
grep -Fq "FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS: '1'" \
  tests/desktop/wdio.conf.ts ||
  fail 'installed-app E2E hides native backend startup errors'
grep -Fq 'installed_product_code=' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not track the ProductCode of the installed MSI'
grep -Fq "const nativeModule = /" scripts/desktop-resource-manifest.mjs ||
  fail 'native module files are classified as command executables'
grep -Fq 'ProtectedData' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not explicitly decrypt the protected vault key for scanning'
grep -Fq 'software-factory/desktop-vault/v1' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not use the DPAPI vault-key entropy'
grep -Fq 'RedirectStandardOutput' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not capture native output'
grep -Fq 'RedirectStandardError' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not capture backend output'
grep -Fq '[IO.File]::WriteAllText($PidFile, $process.Id.ToString())' \
  scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke can block on the long-lived application stdout pipe'
! grep -Fq 'Write-Output $process.Id' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke reads the application PID from inherited stdout'
grep -Fq 'FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not enable native backend log capture'
grep -Fq 'product_registration_absent' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not verify uninstall registration removal'
grep -Fq 'installed_files_absent' scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not verify installed file removal'
if grep -Eq 'listeners: 0|orphans: 0|activeLocks: 0' \
  scripts/desktop-smoke-{linux,windows,macos}.sh; then
  fail 'native smoke emits hardcoded cleanup zeroes'
fi
grep -Fq 'desktop-smoke-evidence.mjs' scripts/desktop-package-smoke.sh ||
  fail 'smoke dispatcher does not use the shared evidence validator'
grep -Fq 'factory-dom-ready' src/web/main.ts ||
  fail 'portal does not publish mounted readiness through the controlled origin'
if grep -Fq '.on_page_load' src-tauri/app/src/main.rs; then
  fail 'native app treats a generic page-load event as portal readiness'
fi
grep -Fq 'validate_e2e_profile' tests/desktop/wdio.conf.ts ||
  fail 'E2E profile path is not explicitly validated'
grep -Fq '.factory-desktop-e2e-owner' tests/desktop/wdio.conf.ts ||
  fail 'E2E cleanup does not prove profile ownership'
assert_accepts native-smoke-static \
  bash scripts/desktop-package-smoke.sh --static-check
node --input-type=module - \
  "$repo/scripts/desktop-smoke-evidence.mjs" \
  "$target" <<'NODE'
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const [modulePath, target] = process.argv.slice(2);
const { validateSmokeEvidence } = await import(pathToFileURL(modulePath));
const packageSha256 = 'a'.repeat(64);
const buildEvidenceSha256 = 'b'.repeat(64);
const windows = target === 'x86_64-pc-windows-msvc';
const processRows = [
  {
    label: 'current',
    role: 'app',
    pid: 101,
    startIdentity: 'start-101',
    executable: windows ? 'C:\\Factory\\software-factory.exe' : '/factory/software-factory',
  },
  {
    label: 'current',
    role: 'guardian',
    pid: 102,
    startIdentity: 'start-102',
    executable: windows ? 'C:\\Factory\\factory-desktop-guardian.exe' : '/factory/factory-desktop-guardian',
  },
  {
    label: 'current',
    role: 'node',
    pid: 103,
    startIdentity: 'start-103',
    executable: windows ? 'C:\\Factory\\node.exe' : '/factory/bin/node',
  },
];
if (windows) {
  processRows.push({
    label: 'current',
    role: 'webview',
    pid: 104,
    startIdentity: 'start-104',
    executable: 'C:\\WebView2\\msedgewebview2.exe',
  });
}
const evidence = {
  schemaVersion: 2,
  kind: 'desktop-smoke',
  target,
  mode: 'production',
  package: { name: 'Software Factory.msi', sha256: packageSha256 },
  priorPackage: null,
  startedAt: '2026-12-06T10:00:00.000Z',
  finishedAt: '2026-12-06T10:00:01.000Z',
  elapsedMs: 1000,
  provenance: {
    script: `desktop-smoke-${windows ? 'windows' : target.includes('linux') ? 'linux' : 'macos'}.sh`,
    revision: 'c'.repeat(40),
    buildEvidenceSha256,
    priorBuildEvidenceSha256: null,
    msi: windows ? {
      productCode: '{11111111-1111-5111-8111-111111111111}',
      packageCode: '{22222222-2222-5222-8222-222222222222}',
      upgradeCode: '{33333333-3333-5333-8333-333333333333}',
    } : null,
    priorMsi: null,
  },
  processes: processRows,
  cases: {
    clean_install: { status: 'pass' },
    exact_package_digest: { status: 'pass', sha256: packageSha256 },
    exact_installed_resources: { status: 'pass' },
    first_launch: {
      status: 'pass',
      appPid: 101,
      guardianPid: 102,
      nodePid: 103,
      proxyPort: 43123,
      sidecarPort: 43122,
      webviewProcesses: windows ? 1 : 0,
    },
    native_webview_fastify_portal: {
      status: 'pass',
      domReadyMarker: true,
      readyOrigin: 'http://127.0.0.1:43123/',
    },
    ordinary_browser_rejection: { status: 'pass', httpStatus: 404 },
    direct_sidecar_rejection: { status: 'pass', httpStatus: 404 },
    process_hierarchy: {
      status: 'pass',
      guardians: 1,
      nodes: 1,
      webviews: windows ? 1 : 0,
    },
    second_launch_rejection: { status: 'pass' },
    normal_close: { status: 'pass' },
    forced_native_exit: { status: 'pass' },
    unexpected_sidecar_exit: { status: 'pass' },
    cleanup: {
      status: 'pass',
      listeners: 0,
      orphans: 0,
      activeLocks: 0,
      postCloseRelaunchAcquired: true,
    },
    restart_persistence: { status: 'pass' },
    missing_key_fail_closed: {
      status: 'pass',
      keyRecreated: false,
      vaultMutated: false,
    },
    upgrade: {
      status: 'not-applicable',
      applicable: false,
      priorProductCode: null,
      priorRemoved: null,
    },
    uninstall: {
      status: 'pass',
      filesAbsent: true,
      registrationAbsent: windows ? true : null,
      productCode: windows
        ? '{11111111-1111-5111-8111-111111111111}'
        : null,
    },
  },
};
const expectations = {
  target,
  mode: 'production',
  package: evidence.package,
  priorPackage: null,
  buildEvidenceSha256,
  priorBuildEvidenceSha256: null,
};
validateSmokeEvidence(evidence, expectations);
const reject = (name, mutate) => {
  const candidate = structuredClone(evidence);
  mutate(candidate);
  assert.throws(
    () => validateSmokeEvidence(candidate, expectations),
    undefined,
    name,
  );
};
reject('unknown field', (value) => { value.unexpected = true; });
reject('wrong target', (value) => { value.target = 'wrong-target'; });
reject('wrong mode', (value) => { value.mode = 'e2e'; });
reject('wrong digest', (value) => { value.package.sha256 = 'd'.repeat(64); });
reject('wrong process role', (value) => { value.processes[1].role = 'descendant'; });
reject('wrong process count', (value) => { value.cases.process_hierarchy.nodes = 2; });
reject('missing process identity', (value) => { value.processes[0].startIdentity = ''; });
reject('fabricated lock release', (value) => { value.cases.cleanup.postCloseRelaunchAcquired = false; });
NODE
bash -n scripts/package-desktop-sidecar.sh
bash -n "$checker"
grep -Fq 'export PATH="$(dirname -- "$packaged_node"):$PATH"' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not put the pinned Node on PATH'
grep -Fq -- '--e2e' scripts/package-desktop-sidecar.sh ||
  fail 'packager has no explicit E2E mode'
grep -Fq 'vite.desktop-e2e.config.ts' scripts/package-desktop-sidecar.sh ||
  fail 'E2E packager does not select the dedicated Vite build'
grep -Fq -- '--features desktop-e2e' scripts/package-desktop-sidecar.sh ||
  fail 'E2E packager does not compile the desktop-e2e feature'
grep -Fq 'The production portal contains WebdriverIO E2E markers' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not reject WDIO markers in production dist'
grep -Fq 'The E2E portal is missing the WebdriverIO frontend plugin' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not require the E2E frontend plugin'
grep -Fq '/desktop-e2e.ts' vite.desktop-e2e.config.ts ||
  fail 'E2E Vite entry is not isolated from the production entry'
grep -Fq "import '@wdio/tauri-plugin'" src/web/desktop-e2e.ts ||
  fail 'E2E frontend does not import the WDIO plugin'
grep -Fq '"desktop:e2e": "node scripts/run-desktop-e2e.mjs"' \
  package.json ||
  fail 'installed-app E2E does not clean up after the WDIO launcher exits'
grep -Fq 'FACTORY_DESKTOP_E2E_TASK_ROOT' scripts/run-desktop-e2e.mjs ||
  fail 'installed-app E2E does not pass its owned task root to WDIO'
if grep -Fq '@wdio/tauri-plugin' src/web/main.ts; then
  fail 'production frontend imports the WDIO plugin'
fi
grep -Fq \
  'FACTORY_DESKTOP_APP must name an installed desktop executable' \
  tests/desktop/wdio.conf.ts ||
  fail 'WDIO config accepts a default application path'
for journey in \
  renders_the_packaged_Fastify_origin \
  reaches_health_through_the_native_proxy \
  keeps_the_channel_out_of_page_state \
  reports_expected_api_errors \
  stays_on_the_factory_origin_for_unapproved_navigation \
  rejects_native_capability_access \
  supervises_guardian_and_node_children
do
  grep -Fq "$journey" tests/desktop/specs/installed-app.e2e.ts ||
    fail "installed-app E2E omits $journey"
done
grep -Fq 'startIdentity' tests/desktop/specs/installed-app.e2e.ts ||
  fail 'installed-app E2E checks PID liveness without creation identity'
first_product_code=$(
  node "$runtime_tool" msi-product-code --revision "$revision" --mode production
)
second_product_code=$(
  node "$runtime_tool" msi-product-code --revision "$revision" --mode production
)
e2e_product_code=$(
  node "$runtime_tool" msi-product-code --revision "$revision" --mode e2e
)
first_package_code=$(
  node "$runtime_tool" msi-package-code --revision "$revision" --mode production
)
e2e_package_code=$(
  node "$runtime_tool" msi-package-code --revision "$revision" --mode e2e
)
first_upgrade_code=$(
  node "$runtime_tool" msi-upgrade-code --mode production
)
second_upgrade_code=$(
  node "$runtime_tool" msi-upgrade-code --mode production
)
e2e_upgrade_code=$(
  node "$runtime_tool" msi-upgrade-code --mode e2e
)
[[ $first_product_code == "$second_product_code" &&
   $first_product_code != "$e2e_product_code" &&
   $first_package_code != "$e2e_package_code" &&
   $first_upgrade_code == "$second_upgrade_code" &&
   $first_upgrade_code != "$e2e_upgrade_code" &&
   $first_product_code =~ ^\{[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$ ]] ||
  fail 'MSI product code is not deterministic UUID-shaped'
grep -Fq 'Id="__FACTORY_PRODUCT_CODE__"' \
  src-tauri/app/windows/msi-per-user.wxs ||
  fail 'WiX template does not use the deterministic product-code placeholder'
grep -Fq 'Id="__FACTORY_PACKAGE_CODE__"' \
  src-tauri/app/windows/msi-per-user.wxs ||
  fail 'WiX template does not use the deterministic package-code placeholder'
grep -Fq '<Property Id="ALLUSERS" Value="2" Secure="yes" />' \
  src-tauri/app/windows/msi-per-user.wxs ||
  fail 'WiX template does not select per-user registration'
grep -Fq '<Property Id="MSIINSTALLPERUSER" Value="1" Secure="yes" />' \
  src-tauri/app/windows/msi-per-user.wxs ||
  fail 'WiX template does not force per-user MSI installation'
grep -Fq 'InstallPrivileges="limited"' \
  src-tauri/app/windows/msi-per-user.wxs ||
  fail 'WiX template requests elevated MSI privileges'
grep -Fq "'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'" \
  scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke ignores the MSI ARP registration hive used by elevated test tokens'
grep -Fq "HKCU:\\Software\\arolariu\\Software Factory" \
  scripts/desktop-smoke-windows.sh ||
  fail 'Windows smoke does not verify the redirected per-user product registration'
grep -Fq 'msi-product-code --revision' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not derive the MSI product code'
grep -Fq 'msi-upgrade-code --mode' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not derive the MSI upgrade identity by build mode'
grep -Fq 'msiUpgradeCode' scripts/package-desktop-sidecar.sh ||
  fail 'package evidence omits the mode-specific MSI upgrade identity'
grep -Fq 'copilot-sdk-*; do' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not prune non-target Copilot SDK optional packages'
grep -Fq 'better-sqlite3/deps' scripts/package-desktop-sidecar.sh ||
  fail 'packager retains better-sqlite3 build-only scripts and sources'
grep -Fq 'koffi_target_directory="${node_platform}_${node_arch}"' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not pin the staged Koffi ABI directory'
grep -Fq 'chmod a-x {} +' scripts/package-desktop-sidecar.sh ||
  fail 'packager retains executable bits from dependency CLI scripts'
grep -Fq 'chmod a+x "$stage/node_modules/$copilot_package/' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not restore pinned Copilot executable bits'
if grep -Eq 'chmod[^|;&]* -- ' scripts/package-desktop-sidecar.sh; then
  fail 'packager uses GNU-only chmod option terminators'
fi
grep -Fq 'wix-resources' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not replace random Tauri resource IDs'
grep -Fq -- "-iname '*.md'" scripts/package-desktop-sidecar.sh ||
  fail 'packager does not prune production dependency documentation'
cp src-tauri/app/windows/msi-per-user.wxs "$scratch/prepared.wxs"
node "$runtime_tool" prepare-wix-template \
  --input "$scratch/prepared.wxs" \
  --product-code "$first_product_code" \
  --package-code "$first_package_code"
grep -Fq "Id=\"$first_product_code\"" "$scratch/prepared.wxs" ||
  fail 'WiX product code was not applied'
if grep -Fq '{{resources}}' "$scratch/prepared.wxs" ||
  grep -Fq 'resource_file_ids' "$scratch/prepared.wxs"; then
  fail 'WiX default random resource generation was not removed'
fi
grep -Fq "Package Id=\"$first_package_code\"" "$scratch/prepared.wxs" ||
  fail 'WiX package code was not applied'
if [[ $target == x86_64-pc-windows-msvc ]]; then
  grep -Fq 'summary.Property(12)' scripts/package-desktop-sidecar.sh ||
    fail 'MSI summary timestamps are not normalized'
fi
grep -Fq 'normalize-mtimes' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not normalize resource file times'
grep -Fq -- '--no-bundle' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not normalize the native executable before bundling'
grep -Fq 'node_modules/@tauri-apps/cli/tauri.js bundle' \
  scripts/package-desktop-sidecar.sh ||
  fail 'Tauri bundle runs without a bundle-only build step'
grep -Fq -- '--no-binary-patching' scripts/package-desktop-sidecar.sh ||
  fail 'Tauri can change executable metadata during bundling'
grep -Fq 'cp -- package.json package-lock.json "$stage/"' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not stage the production lockfile for npm ci'
grep -Fq 'find "$stage/node_modules" -depth -type d -name .bin' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not prune nested npm binary links'
grep -Fq -- "-name '*.test.*'" scripts/package-desktop-sidecar.sh ||
  fail 'packager does not prune package test declarations'
if grep -Eq 'mapfile|readarray|-maxdepth|-mindepth' \
  scripts/package-desktop-sidecar.sh; then
  fail 'packager requires GNU-only Bash or find features'
fi
if grep -Fq 'platform_config="$build/src-tauri/app/tauri.$(' \
  scripts/package-desktop-sidecar.sh; then
  fail 'packager requires nested command substitution unsupported by macOS Bash'
fi
if grep -Fq 'tauri_feature_args=()' scripts/package-desktop-sidecar.sh; then
  fail 'packager expands an empty array with macOS Bash nounset enabled'
fi
for dependency in gnome-keyring libsecret-tools xdotool; do
  grep -Fq "$dependency" .github/workflows/desktop-ci.yml ||
    fail "Linux native CI omits $dependency"
done
grep -Fq 'dbus-run-session -- bash -c' .github/workflows/desktop-ci.yml ||
  fail 'Linux installed-app E2E does not start a private Secret Service session'
grep -Fq 'dbus-run-session -- bash -c' \
  .github/workflows/desktop-release.yml ||
  fail 'Linux release E2E does not start a private Secret Service session'
! grep -Fq "if: runner.os != 'macOS'" .github/workflows/desktop-ci.yml ||
  fail 'macOS installed-DMG smoke is excluded from the native matrix'
! grep -Fq 'Check macOS smoke contract' .github/workflows/desktop-ci.yml ||
  fail 'macOS native smoke is replaced by a static-only check'
! grep -Fq 'spctl --assess' scripts/desktop-smoke-macos.sh ||
  fail 'macOS CI smoke requires release Gatekeeper signing'
grep -Fq 'codesign --force --deep --sign -' scripts/desktop-smoke-macos.sh ||
  fail 'macOS CI smoke does not ad-hoc sign its installed test copy'
! grep -Fq 'HOME="$selected_profile/home"' scripts/desktop-smoke-macos.sh ||
  fail 'macOS smoke hides the user keychain behind an isolated HOME'
grep -Fq "if (process.platform === 'linux')" tests/desktop/wdio.conf.ts ||
  fail 'WDIO applies Linux HOME isolation to macOS Keychain access'
grep -Fq 'mktemp -d "$repo/.factory-desktop-package.XXXXXX"' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager scratch path is not bounded for Windows WiX'
grep -Fq 'find "$stage" -depth -type d -empty -delete' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not remove non-portable empty resource directories'
if [[ $target == x86_64-pc-windows-msvc ]]; then
  grep -Fq 'System32/tar.exe' scripts/package-desktop-sidecar.sh ||
    fail 'packager does not use native Windows ZIP extraction'
fi
node "$runtime_tool" validate-icons --app src-tauri/app
node "$runtime_tool" validate-targets
node "$runtime_tool" target --target "$target" |
  node -e '
    let source = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { source += chunk; });
    process.stdin.on("end", () => {
      const row = JSON.parse(source);
      if (!Array.isArray(row.copilotExecutables) || !row.copilotExecutables.length) {
        throw new Error("selected desktop target omits Copilot executable paths");
      }
    });
  '
node --input-type=module - <<'NODE'
import { readFileSync } from 'node:fs';
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
for (const [path, libc] of [
  ['node_modules/@github/copilot-sdk-linux-arm64', 'glibc'],
  ['node_modules/@github/copilot-sdk-linux-x64', 'glibc'],
  ['node_modules/@github/copilot-sdk-linuxmusl-arm64', 'musl'],
  ['node_modules/@github/copilot-sdk-linuxmusl-x64', 'musl'],
]) {
  const actual = lock.packages[path]?.libc;
  if (JSON.stringify(actual) !== JSON.stringify([libc])) {
    throw new Error(`${path} omits its published ${libc} libc constraint`);
  }
}
NODE
[[ -s src-tauri/app/windows/LICENSE-tauri-bundler-MIT.md ]] ||
  fail 'derived WiX template license notice is missing'

node --input-type=module - <<'NODE'
import { readFileSync } from 'node:fs';
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const base = read('src-tauri/app/tauri.conf.json');
const windows = read('src-tauri/app/tauri.windows.conf.json');
const macos = read('src-tauri/app/tauri.macos.conf.json');
const linux = read('src-tauri/app/tauri.linux.conf.json');
if (JSON.stringify(base.bundle.icon) !== JSON.stringify([
  'icons/32x32.png',
  'icons/128x128.png',
  'icons/128x128@2x.png',
  'icons/icon.icns',
  'icons/icon.ico',
])) throw new Error('Tauri icon set is incomplete');
if (JSON.stringify(linux.bundle.targets) !== JSON.stringify(['appimage'])) {
  throw new Error('Linux bundle target changed');
}
if (JSON.stringify(windows.bundle.targets) !== JSON.stringify(['msi'])) {
  throw new Error('Windows bundle target changed');
}
if (windows.bundle.windows?.wix?.upgradeCode !== 'd170233e-c048-5c19-9bc4-8fe8196b1eb9') {
  throw new Error('Windows MSI upgrade code is not stable');
}
if (!windows.bundle.windows?.wix?.template?.includes('per-user')) {
  throw new Error('Windows MSI is not explicitly per-user');
}
if (JSON.stringify(macos.bundle.targets) !== JSON.stringify(['dmg'])) {
  throw new Error('macOS bundle target changed');
}
if (macos.bundle.macOS?.hardenedRuntime !== true
  || macos.bundle.macOS?.minimumSystemVersion !== '11') {
  throw new Error('macOS security or minimum version changed');
}
NODE

cat > "$scratch/production-lock.json" <<JSON
{
  "name": "software-factory",
  "version": "0.1.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "software-factory",
      "version": "0.1.0",
      "dependencies": {
        "@github/copilot-sdk": "1.0.34",
        "better-sqlite3": "13.2.0"
      },
      "optionalDependencies": {
        "root-optional": "1.0.0"
      }
    },
    "node_modules/@github/copilot-sdk": {
      "version": "1.0.34",
      "license": "MIT",
      "dependencies": {
        "dompurify": "3.4.18"
      },
      "optionalDependencies": {
        "$copilot_package": "1.0.34"
      }
    },
    "node_modules/@github/${copilot_package#@github/}": {
      "version": "1.0.34",
      "license": "MIT",
      "optional": true,
      "os": ["$copilot_os"],
      "cpu": ["$arch"]
    },
    "node_modules/better-sqlite3": {
      "version": "13.2.0",
      "license": "MIT",
      "optionalDependencies": {
        "recursive-optional": "2.0.0",
        "$koffi_package": "3.3.6"
      }
    },
    "node_modules/@koromix/${koffi_package#@koromix/}": {
      "version": "3.3.6",
      "license": "MIT",
      "optional": true,
      "os": ["$copilot_os"],
      "cpu": ["$arch"]
    },
    "node_modules/dompurify": {
      "version": "3.4.18",
      "license": "MPL-2.0"
    },
    "node_modules/recursive-optional": {
      "version": "2.0.0",
      "license": "MIT"
    },
    "node_modules/root-optional": {
      "version": "1.0.0",
      "license": "MIT",
      "optional": true,
      "os": ["$copilot_os"],
      "cpu": ["$arch"]$root_libc
    }
  }
}
JSON
cp -a -- "$runtime" "$scratch/unmanifested-runtime"
create_manifest "$runtime"
node --input-type=module - "$runtime/runtime-manifest.json" "$copilot_os" "$arch" <<'NODE'
import { readFileSync } from 'node:fs';
const [file, platform, arch] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(file, 'utf8'));
const expected = new Map([
  ['recursive-optional', { os: undefined, cpu: undefined, libc: undefined }],
  ['root-optional', {
    os: [platform],
    cpu: [arch],
    libc: platform === 'linux' ? ['glibc'] : undefined,
  }],
]);
for (const [name, constraints] of expected) {
  const item = manifest.productionPackages.find((candidate) => candidate.name === name);
  if (!item) throw new Error(`optional production dependency missing: ${name}`);
  for (const field of ['os', 'cpu', 'libc']) {
    if (JSON.stringify(item[field]) !== JSON.stringify(constraints[field])) {
      throw new Error(`${name} ${field} constraints were not retained`);
    }
  }
}
NODE
bash "$checker" "$runtime" "$target" "$revision"
node "$runtime_tool" normalize-mtimes \
  --root "$runtime" \
  --epoch 1767527045
node "$runtime_tool" normalize-mtimes \
  --root "$runtime/$node_executable" \
  --epoch 1767527045
node --input-type=module - "$scratch/synthetic.msi" <<'NODE'
import { writeFileSync } from 'node:fs';
const bytes = Buffer.alloc(1536, 0xff);
const magic = Buffer.from('D0CF11E0A1B11AE1', 'hex');
magic.copy(bytes);
bytes.writeUInt16LE(0x003e, 24);
bytes.writeUInt16LE(0x0003, 26);
bytes.writeUInt16LE(0xfffe, 28);
bytes.writeUInt16LE(9, 30);
bytes.writeUInt16LE(6, 32);
bytes.writeUInt32LE(1, 44);
bytes.writeUInt32LE(1, 48);
bytes.writeUInt32LE(0, 76);
bytes.writeUInt32LE(0xFFFFFFFD, 512);
bytes.writeUInt32LE(0xFFFFFFFE, 516);
const name = 'Root Entry';
let offset = 1024;
for (let index = 0; index < name.length; index += 1) {
  bytes.writeUInt16LE(name.charCodeAt(index), offset + (index * 2));
}
bytes.writeUInt16LE((name.length + 1) * 2, offset + 64);
bytes[offset + 66] = 5;
bytes[offset + 67] = 0;
bytes.writeUInt32LE(0xFFFFFFFE, offset + 116);
bytes.writeBigUInt64LE(1n, offset + 100);
bytes.writeBigUInt64LE(2n, offset + 108);
writeFileSync(process.argv[2], bytes);
NODE
node "$runtime_tool" normalize-msi-compound \
  --input "$scratch/synthetic.msi" \
  --epoch 1767527045
node --input-type=module - "$scratch/synthetic.msi" <<'NODE'
import { readFileSync } from 'node:fs';
const bytes = readFileSync(process.argv[2]);
const expected = 1767527045n * 10_000_000n + 116444736000000000n;
if (bytes.readBigUInt64LE(1024 + 100) !== expected
  || bytes.readBigUInt64LE(1024 + 108) !== expected) {
  throw new Error('compound timestamps were not normalized');
}
NODE
node --input-type=module - "$scratch/synthetic.AppImage" "$scratch/synthetic.dmg" <<'NODE'
import { writeFileSync } from 'node:fs';
const appImage = Buffer.alloc(4096);
appImage.write('hsqs', 16, 'ascii');
appImage.writeUInt32LE(0xdeadbeef, 16 + 8);
const squash = 64;
appImage.write('hsqs', squash, 'ascii');
appImage.writeUInt32LE(1, squash + 4);
appImage.writeUInt32LE(1, squash + 8);
appImage.writeUInt32LE(131072, squash + 12);
appImage.writeUInt32LE(0xffffffff, squash + 16);
appImage.writeUInt16LE(1, squash + 20);
appImage.writeUInt16LE(17, squash + 22);
appImage.writeUInt16LE(0, squash + 24);
appImage.writeUInt16LE(1, squash + 26);
appImage.writeUInt16LE(4, squash + 28);
appImage.writeUInt16LE(0, squash + 30);
appImage.writeBigUInt64LE(1n << 16n, squash + 32);
appImage.writeBigUInt64LE(BigInt(appImage.length - squash), squash + 40);
appImage.writeBigUInt64LE(0xffffffffffffffffn, squash + 48);
appImage.writeBigUInt64LE(0xffffffffffffffffn, squash + 56);
appImage.writeBigUInt64LE(96n, squash + 64);
appImage.writeBigUInt64LE(96n, squash + 72);
appImage.writeBigUInt64LE(0xffffffffffffffffn, squash + 80);
appImage.writeBigUInt64LE(0xffffffffffffffffn, squash + 88);
appImage.write('hsqs', 1024, 'ascii');
appImage.writeUInt32LE(0xfeedface, 1024 + 8);
const dmg = Buffer.alloc(1024, 0);
const trailer = dmg.length - 512;
dmg.write('koly', trailer, 'ascii');
dmg.writeUInt32BE(4, trailer + 4);
dmg.writeUInt32BE(512, trailer + 8);
dmg.writeUInt32BE(1, trailer + 56);
dmg.writeUInt32BE(1, trailer + 60);
dmg.fill(0xa5, trailer + 64, trailer + 80);
dmg.fill(0xa5, trailer + 232, trailer + 352);
dmg.fill(0x5a, trailer + 504, trailer + 512);
writeFileSync(process.argv[2], appImage);
writeFileSync(process.argv[3], dmg);
NODE
node "$runtime_tool" normalize-bundle \
  --input "$scratch/synthetic.AppImage" \
  --format appimage \
  --epoch 1767527045
node "$runtime_tool" normalize-bundle \
  --input "$scratch/synthetic.dmg" \
  --format dmg \
  --epoch 1767527045
node --input-type=module - "$scratch/synthetic.AppImage" "$scratch/synthetic.dmg" <<'NODE'
import { readFileSync, statSync } from 'node:fs';
const appImage = readFileSync(process.argv[2]);
const dmg = readFileSync(process.argv[3]);
const appImageOffset = appImage.indexOf(Buffer.from('hsqs', 'ascii'));
if (appImageOffset !== 16
  || appImage.readUInt32LE(64 + 8) !== 1767527045
  || appImage.readUInt32LE(1024 + 8) !== 0xfeedface) {
  throw new Error('AppImage creation time was not normalized');
}
const trailer = dmg.length - 512;
if (dmg.subarray(trailer + 64, trailer + 80).some((value) => value !== 0)
  || dmg.subarray(trailer + 232, trailer + 352).some((value) => value !== 0)
  || dmg.subarray(trailer + 504, trailer + 512).some((value) => value !== 0)) {
  throw new Error('DMG reserved metadata was not normalized');
}
for (const file of process.argv.slice(2)) {
  if (Math.floor(statSync(file).mtimeMs / 1000) !== 1767527045) {
    throw new Error(`bundle mtime was not normalized for ${file}`);
  }
}
NODE
mkdir -p -- "$scratch/pinned-tools"
printf 'pinned rustc\n' > "$scratch/pinned-tools/rustc"
printf 'pinned cargo\n' > "$scratch/pinned-tools/cargo"
ambient_output=$(
  RUSTFLAGS='-C target-feature=+avx512f' \
  CARGO_ENCODED_RUSTFLAGS='-Ctarget-feature=+avx512f' \
  CARGO_HOME="$scratch/ambient-cargo-home" \
  RUSTUP_HOME="$scratch/ambient-rustup-home" \
  HOME="$scratch/ambient-home" \
  USERPROFILE="$scratch/ambient-profile" \
  APPDATA="$scratch/ambient-appdata" \
  LOCALAPPDATA="$scratch/ambient-local-appdata" \
  XDG_CONFIG_HOME="$scratch/ambient-xdg-config" \
  XDG_CACHE_HOME="$scratch/ambient-xdg-cache" \
  XDG_DATA_HOME="$scratch/ambient-xdg-data" \
  XDG_STATE_HOME="$scratch/ambient-xdg-state" \
  BUILD_RUN_URL='https://ambient.invalid/run/1' \
  NODE_OPTIONS='--trace-warnings' \
  NPM_CONFIG_USERCONFIG="$scratch/ambient.npmrc" \
  NPM_CONFIG_CACHE="$scratch/ambient-cache" \
    node "$runtime_tool" run-clean \
      --epoch 1767527045 \
      --revision "$revision" \
      --built-at '2026-01-02T03:04:05.000Z' \
      --scratch "$scratch/build-scratch" \
      --build "$scratch/build-source" \
      --target "$target" \
      --cwd "$scratch" \
      --npm-user-config "$scratch/clean.npmrc" \
      --npm-cache "$scratch/clean-cache" \
      --rustc "$scratch/pinned-tools/rustc" \
      --cargo "$scratch/pinned-tools/cargo" \
      -- node -e '
        process.stdout.write(JSON.stringify({
          rustFlags: process.env.RUSTFLAGS,
          encoded: process.env.CARGO_ENCODED_RUSTFLAGS ?? null,
          runUrl: process.env.BUILD_RUN_URL,
          nodeOptions: process.env.NODE_OPTIONS ?? null,
          sourceDateEpoch: process.env.SOURCE_DATE_EPOCH,
          revision: process.env.BUILD_REVISION,
          builtAt: process.env.BUILD_TIMESTAMP,
          npmUserConfig: process.env.NPM_CONFIG_USERCONFIG,
          npmCache: process.env.NPM_CONFIG_CACHE,
          arFlags: process.env.ARFLAGS ?? null,
          home: process.env.HOME ?? null,
          userProfile: process.env.USERPROFILE ?? null,
          appData: process.env.APPDATA ?? null,
          localAppData: process.env.LOCALAPPDATA ?? null,
          cargoHome: process.env.CARGO_HOME ?? null,
          rustupHome: process.env.RUSTUP_HOME ?? null,
          xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
          xdgCacheHome: process.env.XDG_CACHE_HOME ?? null,
          xdgDataHome: process.env.XDG_DATA_HOME ?? null,
          xdgStateHome: process.env.XDG_STATE_HOME ?? null,
          rustc: process.env.RUSTC ?? null,
          cargo: process.env.CARGO ?? null,
          cargoOffline: process.env.CARGO_NET_OFFLINE ?? null,
        }));
      '
)
darwin_ar_flags=$(
  node "$runtime_tool" run-clean \
    --epoch 1767527045 \
    --revision "$revision" \
    --built-at '2026-01-02T03:04:05.000Z' \
    --scratch "$scratch/darwin-build-scratch" \
    --build "$scratch/build-source" \
    --target aarch64-apple-darwin \
    --cwd "$scratch" \
    -- node -e 'process.stdout.write(process.env.ARFLAGS ?? "")'
)
[[ -z $darwin_ar_flags ]] ||
  fail "macOS clean build receives incompatible ARFLAGS $darwin_ar_flags"
node --input-type=module - "$ambient_output" "$scratch" <<'NODE'
import path from 'node:path';
const value = JSON.parse(process.argv[2]);
const scratch = process.argv[3];
if (value.rustFlags.includes('avx512')
  || value.encoded !== null
  || value.runUrl !== ''
  || value.nodeOptions !== null
  || value.sourceDateEpoch !== '1767527045'
  || value.revision.length !== 40
  || value.builtAt !== '2026-01-02T03:04:05.000Z'
  || !value.npmUserConfig.endsWith('clean.npmrc')
  || !value.npmCache.endsWith('clean-cache')) {
  throw new Error(`ambient build state leaked: ${JSON.stringify(value)}`);
}
const isolatedHomes = [
  value.home,
  value.userProfile,
  value.appData,
  value.localAppData,
  value.cargoHome,
  value.rustupHome,
  value.xdgConfigHome,
  value.xdgCacheHome,
  value.xdgDataHome,
  value.xdgStateHome,
];
if (isolatedHomes.some((item) => !item
  || !item.startsWith(path.resolve(scratch, 'build-scratch'))
  || item.includes('ambient-'))) {
  throw new Error(`ambient home/config leaked: ${JSON.stringify(value)}`);
}
if (value.rustc !== path.resolve(scratch, 'pinned-tools', 'rustc')
  || value.cargo !== path.resolve(scratch, 'pinned-tools', 'cargo')) {
  throw new Error(`pinned Rust tools were not explicit: ${JSON.stringify(value)}`);
}
if (value.cargoOffline !== 'true') {
  throw new Error(`Cargo was not forced offline: ${JSON.stringify(value)}`);
}
if (process.platform === 'win32'
  && (!value.rustFlags.includes('-C link-arg=/Brepro')
    || value.arFlags !== null)) {
  throw new Error('Windows Rust linking flags are not deterministic');
}
NODE
node --input-type=module - "$runtime" <<'NODE'
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2];
const visit = (directory) => {
  for (const name of readdirSync(directory)) {
    const full = join(directory, name);
    if (statSync(full).isDirectory()) visit(full);
    else if (Math.floor(statSync(full).mtimeMs / 1000) !== 1767527045) {
      throw new Error(`mtime was not normalized for ${full}`);
    }
  }
};
visit(root);
NODE
mkdir -p -- \
  "$scratch/cargo-cache/registry/cache/test-index" \
  "$scratch/cargo-cache/registry/src/test-index/example-crate-1.2.3"
printf 'name = "example-crate"\nversion = "1.2.3"\n' \
  > "$scratch/cargo-cache/registry/src/test-index/example-crate-1.2.3/Cargo.toml"
tar -czf "$scratch/cargo-cache/registry/cache/test-index/example-crate-1.2.3.crate" \
  -C "$scratch/cargo-cache/registry/src/test-index" example-crate-1.2.3
node --input-type=module - \
  "$scratch/cargo-vendor.lock" \
  "$scratch/cargo-cache/registry/cache/test-index/example-crate-1.2.3.crate" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const [lock, archive] = process.argv.slice(2);
const checksum = createHash('sha256').update(readFileSync(archive)).digest('hex');
writeFileSync(
  lock,
  [
    'version = 4',
    '',
    '[[package]]',
    'name = "example-crate"',
    'version = "1.2.3"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    `checksum = "${checksum}"`,
    '',
  ].join('\r\n'),
);
NODE
node "$runtime_tool" vendor-cargo \
  --lock "$scratch/cargo-vendor.lock" \
  --cache "$scratch/cargo-cache" \
  --output "$scratch/cargo-vendor"
cmp \
  "$scratch/cargo-cache/registry/src/test-index/example-crate-1.2.3/Cargo.toml" \
  "$scratch/cargo-vendor/example-crate-1.2.3/Cargo.toml" ||
  fail 'Cargo vendor cache was not copied exactly'
cat > "$scratch/fetch-retry.mjs" <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
let attempts = 0;
globalThis.fetch = async () => {
  attempts += 1;
  writeFileSync(process.env.DESKTOP_TEST_FETCH_COUNT, String(attempts));
  if (attempts < 3) throw new TypeError('fetch failed');
  return new Response(readFileSync(process.env.DESKTOP_TEST_FETCH_ARCHIVE));
};
EOF
fetch_retry_url=$(
  node -e 'process.stdout.write(require("node:url").pathToFileURL(process.argv[1]).href)' \
    "$scratch/fetch-retry.mjs"
)
DESKTOP_TEST_FETCH_ARCHIVE="$scratch/cargo-cache/registry/cache/test-index/example-crate-1.2.3.crate" \
DESKTOP_TEST_FETCH_COUNT="$scratch/fetch-attempts" \
  node --import "$fetch_retry_url" "$runtime_tool" vendor-cargo \
    --lock "$scratch/cargo-vendor.lock" \
    --output "$scratch/cargo-vendor-retry"
[[ $(cat "$scratch/fetch-attempts") == 3 ]] ||
  fail 'Cargo package downloads did not retry thrown fetch failures'
cmp \
  "$scratch/cargo-cache/registry/src/test-index/example-crate-1.2.3/Cargo.toml" \
  "$scratch/cargo-vendor-retry/example-crate-1.2.3/Cargo.toml" ||
  fail 'Cargo vendor retry did not materialize the locked crate'
node "$runtime_tool" wix-resources \
  --root "$runtime" \
  --output "$scratch/resources-a.wxs"
node "$runtime_tool" wix-resources \
  --root "$runtime" \
  --output "$scratch/resources-b.wxs"
cmp "$scratch/resources-a.wxs" "$scratch/resources-b.wxs" ||
  fail 'generated WiX resource fragments are not deterministic'
grep -Fq 'ComponentGroup Id="FactoryDesktopResources"' \
  "$scratch/resources-a.wxs" ||
  fail 'generated WiX resource fragment is incomplete'
if grep -Fq 'Source="../../target/' "$scratch/resources-a.wxs"; then
  fail 'generated WiX sources depend on Candle working directory'
fi
node --input-type=module - \
  "$scratch/resources-a.wxs" \
  src-tauri/app/windows/msi-per-user.wxs <<'NODE'
import { readFileSync } from 'node:fs';

for (const file of process.argv.slice(2)) {
  const source = readFileSync(file, 'utf8');
  const components = [...source.matchAll(
    /<Component\b[^>]*>([\s\S]*?)<\/Component>/g,
  )];
  const invalid = components.filter((component) => (
    component[1].match(/<(?:File|Shortcut)\b/)
    && (
      /<File\b[^>]*KeyPath="yes"/.test(component[1])
      || !/<RegistryValue\b[^>]*Root="HKCU"[^>]*KeyPath="yes"/.test(component[1])
    )
  ));
  if (invalid.length) {
    throw new Error(
      `${file} contains ${invalid.length} per-user file component(s) without HKCU key paths`,
    );
  }
}
const resources = readFileSync(process.argv[2], 'utf8');
const directories = new Set(
  [...resources.matchAll(/<Directory\b[^>]*\bId="([^"]+)"/g)].map((match) => match[1]),
);
const removals = new Set(
  [...resources.matchAll(/<RemoveFolder\b[^>]*\bDirectory="([^"]+)"/g)]
    .map((match) => match[1]),
);
const withoutRemoval = [...directories].filter((directory) => !removals.has(directory));
if (withoutRemoval.length) {
  throw new Error(
    `generated WiX fragment has ${withoutRemoval.length} user-profile directories without removal records`,
  );
}
NODE

case_dir="$scratch/cases"
mkdir -- "$case_dir"
reset_case() {
  local name=$1
  rm -rf -- "$case_dir/$name"
  cp -a -- "$runtime" "$case_dir/$name"
  printf '%s\n' "$case_dir/$name"
}

case_root=$(reset_case missing-index)
rm -- "$case_root/dist/web/index.html"
assert_rejects missing-index 'missing dist/web/index.html' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-node)
cp -- "$wrong_node" "$case_root/$node_executable"
assert_rejects wrong-node 'packaged Node runtime' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-node-format)
cp -- "$other_format" "$case_root/$node_executable"
assert_rejects wrong-node-format 'binary format mismatch' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-sqlite)
rm -- "$case_root/node_modules/better-sqlite3/prebuilds/$sqlite_prebuild"
printf 'wrong' > "$case_root/node_modules/better-sqlite3/prebuilds/wrong.node"
assert_rejects wrong-sqlite 'better-sqlite3 prebuild' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-sqlite-format)
cp -- "$other_format" \
  "$case_root/node_modules/better-sqlite3/prebuilds/$sqlite_prebuild"
assert_rejects wrong-sqlite-format 'binary format mismatch' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-native-module-format)
cp -- "$other_format" "$case_root/node_modules/dompurify/rogue.node"
assert_rejects wrong-native-module-format 'binary format mismatch' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-sqlite-package-version)
node --input-type=module - \
  "$case_root/node_modules/better-sqlite3/package.json" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const value = JSON.parse(readFileSync(file, 'utf8'));
value.version = '13.2.1';
writeFileSync(file, `${JSON.stringify(value)}\n`);
NODE
assert_rejects wrong-sqlite-package-version 'better-sqlite3 package version' \
  bash "$checker" "$case_root" "$target" "$revision"

for forbidden in \
  '.env' \
  '.envrc' \
  'npm-debug.log.123' \
  'data.sqlite' \
  'data.sqlite3' \
  'credentials.sqlite-wal' \
  'private.key' \
  'private.pem' \
  'certificate.pfx' \
  'signing.p12' \
  'signing/client.pvk' \
  'certificates/device.mobileprovision' \
  'types/index.tst.ts' \
  'proofs/output.json' \
  'proof/output.txt' \
  'web/app.js.map'
do
  case_name="forbidden-$(printf '%s' "$forbidden" | tr '/.' '--')"
  case_root=$(reset_case "$case_name")
  mkdir -p -- "$(dirname -- "$case_root/$forbidden")"
  printf 'forbidden\n' > "$case_root/$forbidden"
  assert_rejects "$case_name" 'forbidden resource' \
    bash "$checker" "$case_root" "$target" "$revision"
done

case_root=$(reset_case development-dependency)
mkdir -p -- "$case_root/node_modules/vitest"
printf '{"name":"vitest","version":"5.1.1","license":"MIT"}\n' \
  > "$case_root/node_modules/vitest/package.json"
assert_rejects development-dependency 'development dependency' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case unowned-module-tree)
mkdir -p -- "$case_root/node_modules/unowned"
printf 'module side effect\n' > "$case_root/node_modules/unowned/index.js"
assert_rejects unowned-module-tree 'unowned node_modules entry' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case installed-name-mismatch)
node --input-type=module - \
  "$case_root/node_modules/dompurify/package.json" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const value = JSON.parse(readFileSync(file, 'utf8'));
value.name = 'not-dompurify';
writeFileSync(file, `${JSON.stringify(value)}\n`);
NODE
assert_rejects installed-name-mismatch 'installed package name mismatch' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case installed-version-mismatch)
node --input-type=module - \
  "$case_root/node_modules/dompurify/package.json" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const value = JSON.parse(readFileSync(file, 'utf8'));
value.version = '3.4.19';
writeFileSync(file, `${JSON.stringify(value)}\n`);
NODE
assert_rejects installed-version-mismatch 'installed package version mismatch' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root="$scratch/inventory-create-mismatch"
cp -a -- "$scratch/unmanifested-runtime" "$case_root"
mkdir -p -- "$case_root/node_modules/unowned"
printf 'module side effect\n' > "$case_root/node_modules/unowned/index.js"
assert_rejects inventory-create-mismatch 'unowned node_modules entry' \
  node "$runtime_tool" create \
    --root "$case_root" \
    --target "$target" \
    --revision "$revision" \
    --built-at '2026-01-02T03:04:05.000Z' \
    --lock "$scratch/production-lock.json"

case_root="$scratch/installed-constraint-mismatch"
cp -a -- "$scratch/unmanifested-runtime" "$case_root"
node --input-type=module - \
  "$case_root/node_modules/root-optional/package.json" "$copilot_os" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const [file, platform] = process.argv.slice(2);
const value = JSON.parse(readFileSync(file, 'utf8'));
value.libc = [platform === 'linux' ? 'musl' : 'glibc'];
writeFileSync(file, `${JSON.stringify(value)}\n`);
NODE
assert_rejects installed-constraint-mismatch \
  'installed package platform constraints mismatch' \
  node "$runtime_tool" create \
    --root "$case_root" \
    --target "$target" \
    --revision "$revision" \
    --built-at '2026-01-02T03:04:05.000Z' \
    --lock "$scratch/production-lock.json"

case_root="$scratch/lock-libc-mismatch"
cp -a -- "$scratch/unmanifested-runtime" "$case_root"
cp -- "$scratch/production-lock.json" "$scratch/libc-mismatch-lock.json"
mkdir -p -- \
  "$case_root/node_modules/libc-mismatch" \
  "$case_root/licenses/packages/node_modules/libc-mismatch"
printf 'module\n' > "$case_root/node_modules/libc-mismatch/index.js"
printf 'MIT\n' > "$case_root/licenses/packages/node_modules/libc-mismatch/LICENSE"
node --input-type=module - \
  "$case_root/node_modules/better-sqlite3/package.json" \
  "$case_root/node_modules/libc-mismatch/package.json" \
  "$scratch/libc-mismatch-lock.json" \
  "$copilot_os" "$arch" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const [parentFile, packageFile, lockFile, platform, arch] = process.argv.slice(2);
const parent = JSON.parse(readFileSync(parentFile, 'utf8'));
parent.optionalDependencies ??= {};
parent.optionalDependencies['libc-mismatch'] = '1.0.0';
writeFileSync(parentFile, `${JSON.stringify(parent)}\n`);
const libc = platform === 'linux' ? 'musl' : 'glibc';
const metadata = {
  name: 'libc-mismatch',
  version: '1.0.0',
  license: 'MIT',
  os: [platform],
  cpu: [arch],
  libc: [libc],
};
writeFileSync(packageFile, `${JSON.stringify(metadata)}\n`);
const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
lock.packages['node_modules/better-sqlite3'].optionalDependencies ??= {};
lock.packages['node_modules/better-sqlite3'].optionalDependencies['libc-mismatch'] = '1.0.0';
lock.packages['node_modules/libc-mismatch'] = {
  version: '1.0.0',
  license: 'MIT',
  optional: true,
  os: [platform],
  cpu: [arch],
  libc: [libc],
};
writeFileSync(lockFile, `${JSON.stringify(lock)}\n`);
NODE
assert_rejects lock-libc-mismatch 'unowned node_modules entry' \
  node "$runtime_tool" create \
    --root "$case_root" \
    --target "$target" \
    --revision "$revision" \
    --built-at '2026-01-02T03:04:05.000Z' \
    --lock "$scratch/libc-mismatch-lock.json"

case_root="$scratch/missing-optional-lock-entry"
cp -a -- "$scratch/unmanifested-runtime" "$case_root"
node --input-type=module - \
  "$case_root/node_modules/better-sqlite3/package.json" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const value = JSON.parse(readFileSync(file, 'utf8'));
value.optionalDependencies['missing-optional'] = '1.0.0';
writeFileSync(file, `${JSON.stringify(value)}\n`);
NODE
assert_rejects missing-optional-lock-entry \
  'installed package optional dependencies mismatch' \
  node "$runtime_tool" create \
    --root "$case_root" \
    --target "$target" \
    --revision "$revision" \
    --built-at '2026-01-02T03:04:05.000Z' \
    --lock "$scratch/production-lock.json"

case_root=$(reset_case other-copilot)
mkdir -p -- "$case_root/node_modules/@github/copilot-sdk-other-platform"
printf '{"name":"@github/copilot-sdk-other-platform","version":"1.0.34","license":"MIT"}\n' \
  > "$case_root/node_modules/@github/copilot-sdk-other-platform/package.json"
assert_rejects other-copilot 'Copilot SDK package' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case missing-guardian)
rm -- "$case_root/$guardian"
assert_rejects missing-guardian 'factory-desktop-guardian' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-guardian-version)
cp -- "$wrong_guardian" "$case_root/$guardian"
assert_rejects wrong-guardian-version 'factory-desktop-guardian version' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case changed-resource)
printf '\nchanged\n' >> "$case_root/dist/web/index.html"
assert_rejects changed-resource 'resource hash mismatch' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case changed-stage-after-tauri)
node "$runtime_tool" freeze-stage --root "$case_root"
stage_fingerprint=$(node "$runtime_tool" stage-fingerprint --root "$case_root")
node "$runtime_tool" verify-stage \
  --root "$case_root" \
  --fingerprint "$stage_fingerprint"
chmod u+w "$case_root/dist/web/index.html"
printf '\nchanged by a Tauri phase\n' >> "$case_root/dist/web/index.html"
assert_rejects changed-stage-after-tauri 'staged resources changed' \
  node "$runtime_tool" verify-stage \
    --root "$case_root" \
    --fingerprint "$stage_fingerprint"

case_root=$(reset_case undeclared-executable)
rogue="$case_root/rogue"
[[ $target != x86_64-pc-windows-msvc ]] || rogue+=.exe
cp -- "$fake_executable" "$rogue"
chmod +x "$rogue" 2>/dev/null || true
assert_rejects undeclared-executable 'undeclared executable' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case foreign-koffi-abi)
mkdir -p -- \
  "$case_root/node_modules/@koromix/${koffi_package#@koromix/}/foreign"
cp -- "$native_fixture" \
  "$case_root/node_modules/@koromix/${koffi_package#@koromix/}/foreign/koffi.node"
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_rejects foreign-koffi-abi 'Koffi native module ABI' \
  create_manifest "$case_root"

case_root=$(reset_case secret)
printf 'ghp_abcdefghijklmnopqrstuvwxyz1234567890\n' > "$case_root/token.txt"
assert_rejects secret 'credential-like content' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case private-key)
cat > "$case_root/dist/web/private-key.txt" <<'EOF'
-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASC
-----END PRIVATE KEY-----
EOF
assert_rejects private-key 'credential-like content' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case binary-secret)
node --input-type=module - "$case_root/embedded.bin" <<'NODE'
import { writeFileSync } from 'node:fs';
writeFileSync(
  process.argv[2],
  Buffer.concat([
    Buffer.from([0x00, 0xff, 0x7f, 0x00]),
    Buffer.from('CLIENT_SECRET=abcdefghijklmnopqrstuvwxyz1234567890'),
    Buffer.from([0x00, 0x01]),
  ]),
);
NODE
assert_rejects binary-secret 'credential-like content' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case native-binary-diagnostic)
cp -- "$native_fixture" \
  "$case_root/dist/web/native-diagnostic${native_fixture##*native-fixture}"
printf '\0expired access token: go to refresh tokens because its lifetime is complete\0access token: requires validation before the authentication operation expires\0Reports where the sandbox proxy password: the credential store directory and the entry identifier within it, derived from the runtime configuration.\0token: À\0Authorization: Basic À\0(access token=%%@, expiresOn=%%@)\0-----BEGIN PRIVATE KEY-----native_tls::impat\0' \
  >> "$case_root/dist/web/native-diagnostic${native_fixture##*native-fixture}"
node --input-type=module - \
  "$case_root/dist/web/native-diagnostic${native_fixture##*native-fixture}" <<'NODE'
import { appendFileSync } from 'node:fs';
appendFileSync(
  process.argv[2],
  Buffer.concat([
    Buffer.from(
      "\0passphrase:password for '[sudo"
      + '\0Proxy-Authorization:draining_407_bodyproxy'
      + '\0'
      + String.raw`JSONBearer-passwordpassword=:\u002f\u002f:\u002F\u002FSystem`,
    ),
    Buffer.from('\0token='),
    Buffer.from([0xc0, 0x00]),
    Buffer.from(
      '\0refreshToken:error:\0'
      + '\0password:persistence:\0'
      + '\0refreshToken:context:error:\0'
      + '\0ghs_passBashEditGrepGlob127\0',
    ),
  ]),
);
NODE
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_accepts native-binary-diagnostic-create \
  create_manifest "$case_root"
assert_accepts native-binary-diagnostic-check \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case native-binary-string-literal)
cp -- "$native_fixture" \
  "$case_root/dist/web/native-string-literal${native_fixture##*native-fixture}"
printf '\0token = "String"\0' \
  >> "$case_root/dist/web/native-string-literal${native_fixture##*native-fixture}"
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_rejects native-binary-string-literal 'credential-like content' \
  create_manifest "$case_root"

case_root=$(reset_case native-binary-secret)
cp -- "$native_fixture" \
  "$case_root/dist/web/native-secret${native_fixture##*native-fixture}"
printf '\0CLIENT_SECRET=abcdefghijklmnopqrstuvwxyz1234567890\0client_secret: blue moon secret\0' \
  >> "$case_root/dist/web/native-secret${native_fixture##*native-fixture}"
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_rejects native-binary-secret 'credential-like content' \
  create_manifest "$case_root"

while IFS='~' read -r case_name relative content; do
  case_root=$(reset_case "$case_name")
  mkdir -p -- "$(dirname -- "$case_root/dist/web/$relative")"
  printf '%s\n' "$content" > "$case_root/dist/web/$relative"
  rm -f -- \
    "$case_root/runtime-manifest.json" \
    "$case_root/resources.paths" \
    "$case_root/resources.sha256"
  assert_rejects "$case_name" 'credential-like content' \
    create_manifest "$case_root"
done <<'EOF'
readme-short-token~README.md~token=abc
readme-inline-token~README.md~Documentation says "token=abc".
readme-code-token~README.md~Documentation: `token=abc`
readme-literal-word~README.md~token=literal
scanner-line-short-token~scanner-example.txt~const scannerExample = true; token=abc
header-authorization-bearer~authorization.txt~Header Authorization: Bearer abc
header-authorization-basic~authorization.txt~Authorization: Basic abc
header-password~authorization.txt~Header password: abc
authorization-bearer-unquoted~authorization.txt~Authorization: Bearer abc
authorization-bearer-quoted~authorization.txt~Authorization = "Bearer abc"
authorization-bearer-payload-quoted~authorization.txt~Authorization: Bearer "abc"
authorization-basic-case-insensitive~authorization.txt~aUtHoRiZaTiOn: bAsIc YQ==
authorization-basic-payload-quoted~authorization.txt~Authorization: Basic 'YQ=='
authorization-token~authorization.txt~AUTHORIZATION: TOKEN abc
curl-authorization-double-quoted~curl.txt~curl -H "Authorization: Bearer abc" https://example.test
curl-authorization-single-quoted~curl.txt~curl --header 'Authorization: Basic YQ==' https://example.test
short-password-field~secret.txt~password=abc
short-token-any~secret.txt~token:any
short-passphrase-field~secret.txt~passphrase=abc
short-client-secret-field~secret.txt~client_secret=abc
short-secret-value-field~secret.txt~secret_value=abc
angle-shaped-real-token~secret.txt~token="<actual-credential>"
short-access-token-field~secret.txt~access_token=abc
short-auth-token-field~secret.txt~auth_token=abc
short-refresh-token-field~secret.txt~refresh_token=abc
short-api-token-field~secret.txt~api_token=abc
short-api-key-field~secret.txt~api_key=abc
short-access-key-field~secret.txt~access_key=abc
short-secret-key-field~secret.txt~secret_key=abc
short-private-key-field~secret.txt~private_key=abc
short-encryption-key-field~secret.txt~encryption_key=abc
metadata-wrapped-token~metadata.js~{ token: "abc", type: "String" }
metadata-string-token~metadata.js~{ token: "String", type: "String" }
quoted-string-token~metadata.js~const token = "String";
quoted-buffer-token~metadata.js~const token = "BufferSource";
prefixed-secret-access-key~secret.txt~AWS_SECRET_ACCESS_KEY=k42
credential-type-description-literal~dynamic.txt~Expected { token: "non-empty string" }
credential-description-map-literal~schema.json~{"env":"Authentication from the environment.","api_key":"Authentication from an API key credential.","token":"Authentication from a GitHub token."}
oauth-token-description-literal~schema.json~{"token":"The request completed with a token-backed OAuth provider."}
json-description-literal-example~schema.json~{"description":"Documentation example showing a real production token=abc for comparison only."}
prose-token-literal~metadata.txt~binding off-loopback without a connection token: any reachable client can connect
token-time-description-literal~metadata.md~The runtime validates the token: validation time counts against this lifetime, so requests remain bounded.
sqlite-token-description-literal~metadata.c~Token: A token from the input.
parser-token-description-literal~metadata.ts~test the lexed token: return FALSE when not a match
prose-password-literal~metadata.txt~Reports where the sandbox proxy password: the credential store directory
quoted-jsdoc-password-literal~metadata.js~/** Reports where the sandbox proxy password: "the credential store directory". */
full-prose-password-literal~metadata.md~Reports where the sandbox proxy password: the credential store directory and the entry identifier within it. Both are derived from configuration.
short-literal-dynamic-shape~dynamic.txt~token=a1
shell-default-literal~fallback.txt~token="${TOKEN:-abc}"
parenthesized-nullish-literal~fallback.txt~token = (primary ?? "abc")
parenthesized-or-literal~fallback.txt~token = (primary || "blue moon 42!")
nested-parenthesized-fallback~fallback.txt~token = ((primary ?? "${FALLBACK:-abc}") || fallback)
logical-or-literal~fallback.txt~token = process.env.TOKEN || abc
logical-nullish-literal~fallback.txt~token = currentToken ?? "abc"
logical-or-word-literal~fallback.txt~token = left || literal
logical-nullish-word-literal~fallback.txt~token = left ?? literal
angle-wrapped-url-real-query~url.txt~<https://example.test/callback?token=abc>
url-real-userinfo-placeholder-query~url.txt~https://user:abc@example.test/resource?token=${TOKEN}
url-placeholder-userinfo-real-query~url.txt~https://user:${PASSWORD}@example.test/resource?token=abc
url-placeholder-query-real-client-secret~url.txt~https://example.test/resource?token=<TOKEN>&client_secret=abc
EOF

case_root=$(reset_case line-comment-token-description)
cat > "$case_root/dist/web/generated-parser.js" <<'EOF'
// test the lexed token: return FALSE when not a match, otherwise return token
EOF
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_accepts line-comment-token-description-create \
  create_manifest "$case_root"
assert_accepts line-comment-token-description-check \
  bash "$checker" "$case_root" "$target" "$revision"

while IFS='~' read -r case_name relative content; do
  case_root=$(reset_case "$case_name")
  mkdir -p -- "$(dirname -- "$case_root/dist/web/$relative")"
  printf '%s\n' "$content" > "$case_root/dist/web/$relative"
  rm -f -- \
    "$case_root/runtime-manifest.json" \
    "$case_root/resources.paths" \
    "$case_root/resources.sha256"
  assert_accepts "$case_name-create" create_manifest "$case_root"
  assert_accepts "$case_name-check" \
    bash "$checker" "$case_root" "$target" "$revision"
done <<'EOF'
cache-key~cache-key.txt~cache_key=abc
camel-cache-key~cache-key.txt~cacheKey=abc
label-key~label-key.txt~label_key=abc
camel-label-key~label-key.txt~labelKey=abc
sort-key~sort-key.txt~sort_key=abc
camel-sort-key~sort-key.txt~sortKey=abc
await-expression~dynamic.js~const token = await tokenForAccount();
powershell-token-command~dynamic.txt~$token = Get-AzAccessToken @params
native-dollar-marker-password~dynamic.txt~password=$À
null-pointer-expression~dynamic.cc~HANDLE token = nullptr;
token-call-expression~dynamic.js~const token = tokenForAccount();
authorization-scheme-only~dynamic.md~the `Authorization: Bearer` header format
provider-reference~dynamic.js~const client_secret = configured.providerSecret;
property-reference~dynamic.js~const access_token = options.accessToken;
dynamic-or-expression~dynamic.js~const token = currentToken || fallbackToken;
dynamic-nullish-expression~dynamic.js~const token = currentToken ?? fallbackToken;
logical-eof-expression~dynamic.js~const token = lexer.lex() || EOF;
parenthesized-dynamic-or-expression~dynamic.js~const token = (currentToken || fallbackToken);
parenthesized-dynamic-nullish-expression~dynamic.js~const token = ((currentToken) ?? fallbackToken);
nested-dynamic-fallback~dynamic.js~const token = ((await tokenForAccount()) ?? fallbackToken);
object-dynamic-index-expression~dynamic.js~consume({ token: i[0], value: i[1] });
property-dynamic-expression~dynamic.js~this.token = value;
object-void-expression~dynamic.js~this.result = { token: void 0 };
object-await-expression~dynamic.js~this.result = { token: await tokenForAccount() };
declared-dynamic-expression~dynamic.js~let token = void 0; token = last;
declared-index-expression~dynamic.js~var token = array[i];
declared-class-expression~dynamic.js~var Token = class Token { method() {} };
client-secret-arrow-expression~dynamic.js~handlers = { saveStaticClientSecret: async (params) => params.clientSecret };
nested-client-secret-arrow-expression~dynamic.js~handlers = { previous: { value: 1 }, saveStaticClientSecret: async (params) => params.clientSecret };
ternary-nullish-expression~dynamic.js~const refresh_token = refreshed === undefined ? previousToken ?? null : refreshed;
token-comparison-expression~dynamic.js~if (context.token === "function") consume();
token-arrow-expression~dynamic.js~const predicate = token => Boolean(token);
parser-token-label~dynamic.js~const parserLabel = `got '${value}'`; throw Error(`token: ` + terminal);
proxy-authorization-diagnostic-label~dynamic.txt~Proxy-Authorization: :
token-format-placeholder~dynamic.txt~token=%s
token-format-type-placeholder~dynamic.txt~token="%T"
hex-token-format-placeholder~dynamic.txt~token=0x%08lX
minified-parser-token-label~dynamic.js~throw new Error("token: "+H);switch(state){case 1:break}
parser-token-metadata~dynamic.js~throw Object.assign(new Error(), { token: '->>-', line: 1, loc: {}, expected: [] });
credential-type-declaration~dynamic.ts~interface Credential { token: string; }
credential-union-declaration~dynamic.ts~interface Credential { readonly token: string | undefined; }
credential-type-alias~dynamic.ts~export type Token = Item | Other;
credential-reference-type-declaration~dynamic.ts~interface Credential { token: Token | null | undefined; }
credential-parameter-type~dynamic.ts~declare function render(token: Tokens.Text | Tokens.Escape): string;
credential-type-description~dynamic.txt~Expected { token: non-empty string }
credential-enum-member~dynamic.js~const AUTHENTICATION = { NONE: 0, USERNAME_PASSWORD: 2, NO_ACCEPTABLE: 255 };
credential-k-enum-member~dynamic.js~const URL_CONTEXT = { kProtocol: 4, kPassword: 5, kPathname: 6 };
parser-token-constant~dynamic.js~const TOKEN = 1;
generated-argon2-converter~dynamic.js~const converters = { Argon2Params: { associatedData: 'BufferSource', secretValue: 'BufferSource' } };
jsdoc-credential-description~dynamic.js~/** Reports where the sandbox keeps its password: the credential store directory and entry identifier. */
block-comment-token-description~dynamic.c~/* Token: A token from the input. */
block-comment-token-label~dynamic.c~/* Token: */
escaped-c-format-token~dynamic.c~const char *message = "unrecognized token: \"%s\"";
jsdoc-token-description~dynamic.js~/** The runtime validates the token: validation time counts against this bounded lifetime after startup completes. */
json-schema-credential-description~dynamic.json~{"description":"Reports where the sandbox proxy password: the credential store directory and the entry identifier within it, derived from runtime configuration for a \`${secret:reference}\` marker."}
enum-credential-descriptions~schema.json~{"x-enumDescriptions":{"api-key":"Authentication from an API key credential.","token":"The request completed with a token-backed OAuth provider."}}
minified-boolean-credential-capability~dynamic.js~const formats = { int32: { type: "number" }, password: !0, binary: !0 };
buffer-dynamic-expression~dynamic.js~const private_key = Buffer.from(privateKey);
secret-metadata-name~dynamic.js~const selectSecret = 'SELECT secret FROM records';
token-metadata-name~dynamic.js~const selectToken = 'SELECT token FROM records';
invalid-token-metadata~metadata.txt~INVALID_TOKEN=parser
progress-token-metadata~metadata.txt~ProgressToken=parser
import-refresh-token-diagnostic~metadata.txt~ImportRefreshToken: broker is present
pwd-metadata~metadata.txt~pwd=runtime
generic-secret-label~metadata.txt~secret:Remote storage category
credential-label-list~metadata.bin~password:passphrase:
credential-prefix-list~metadata.bin~password=pwd=runtime-metadata
sql-token-parameter~dynamic.sql~SELECT * FROM records WHERE token=?2
grammar-token-definition~dynamic.txt~token = 1*tchar
angle-abnf-token-definition~dynamic.txt~token = 1*<any CHAR except CTLs or separators>
template-environment-reference~dynamic.js~const token = `prefix-${TOKEN}`;
template-colon-reference~dynamic.txt~token=`${secret:reference}`
quoted-template-environment-reference~dynamic.txt~token="prefix-${TOKEN}"
lower-angle-placeholder~placeholder.txt~token=<token>
lower-shell-placeholder~placeholder.txt~token=${token}
dollar-placeholder~placeholder.txt~token=$TOKEN
process-env-placeholder~placeholder.txt~token=process.env.TOKEN
not-a-secret-placeholder~placeholder.txt~token=not-a-secret
example-placeholder~placeholder.txt~token=EXAMPLE
placeholder-placeholder~placeholder.txt~token=placeholder
change-me-placeholder~placeholder.txt~token=CHANGE-ME
hidden-placeholder~placeholder.txt~password=hidden
masked-placeholder~placeholder.txt~secret_value=masked
redacted-placeholder~placeholder.txt~client_secret=redacted
your-token-placeholder~placeholder.txt~token=YOUR-TOKEN
my-token-placeholder~placeholder.txt~token=my-token
wildcard-placeholder~placeholder.txt~token=********
shell-default-placeholder~fallback.txt~token="${TOKEN:-example}"
logical-placeholder~fallback.txt~token = left ?? example
dynamic-url-placeholders~url.txt~https://user:${PASSWORD}@example.test/resource?token=$TOKEN&client_secret=change-me
EOF

case_root=$(reset_case multiline-template-token-diagnostic)
cat > "$case_root/dist/web/multiline-template.js" <<'EOF'
const message = `Example diagnostic
Token: ->${name}<- can never be matched.
`;
EOF
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_accepts multiline-template-token-diagnostic-create \
  create_manifest "$case_root"
assert_accepts multiline-template-token-diagnostic-check \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case multiline-numeric-credential-enum)
cat > "$case_root/dist/web/multiline-enum.js" <<'EOF'
const AUTHENTICATION = {
  USERNAME_PASSWORD: 2,
  NO_ACCEPTABLE: 255,
};
EOF
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_accepts multiline-numeric-credential-enum-create \
  create_manifest "$case_root"
assert_accepts multiline-numeric-credential-enum-check \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case multiline-block-comment-token-description)
cat > "$case_root/dist/web/multiline-comment.c" <<'EOF'
/*
**   token: A token from the input.
*/
EOF
rm -f -- \
  "$case_root/runtime-manifest.json" \
  "$case_root/resources.paths" \
  "$case_root/resources.sha256"
assert_accepts multiline-block-comment-token-description-create \
  create_manifest "$case_root"
assert_accepts multiline-block-comment-token-description-check \
  bash "$checker" "$case_root" "$target" "$revision"

for assignment in password token authorization; do
  case_name="generic-$assignment-secret"
  case_root=$(reset_case "$case_name")
  node --input-type=module - "$case_root/generic.txt" "$assignment" <<'NODE'
import { writeFileSync } from 'node:fs';
const [file, name] = process.argv.slice(2);
const value = name === 'authorization'
  ? 'Authorization = "Bearer prod_ABCDefgh1234567890ZYXW"'
  : `${name} = "prod-${name}-ABCDefgh1234567890ZYXW"`;
writeFileSync(file, `${value}\n`);
NODE
  assert_rejects "$case_name" 'credential-like content' \
    bash "$checker" "$case_root" "$target" "$revision"
done

for authorization in \
  'Bearer live-credentials-AbC123456' \
  'Basic bGl2ZTpsaXZlLXBhc3N3b3JkLTAwNw==' \
  'Bearer abc' \
  'bearer abc' \
  'Basic YQ==' \
  'Token abc'
do
  case_name="ordinary-authorization-${authorization%% *}"
  case_root=$(reset_case "$case_name")
  printf 'Authorization: %s\n' "$authorization" > "$case_root/authorization.txt"
  assert_rejects "$case_name" 'credential-like content' \
    bash "$checker" "$case_root" "$target" "$revision"
done

for assignment_case in \
  'short-token|token|abc' \
  'short-client-secret|client_secret|abc' \
  'short-access-key|access_key|a1b' \
  'short-access-key-id|access_key_id|a12' \
  'short-prefixed-access-key|AWS_SECRET_ACCESS_KEY|k42' \
  'short-api-key|api_key|k42' \
  'minimum-password|password|abc' \
  'spaced-token|token|blue moon 42!' \
  'spaced-client-secret|client_secret|blue moon 42!'
do
  IFS='|' read -r case_name credential_key credential_value <<EOF
$assignment_case
EOF
  case_root=$(reset_case "$case_name")
  printf '%s = "%s"\n' "$credential_key" "$credential_value" \
    > "$case_root/assignment.txt"
  assert_rejects "$case_name" 'credential-like content' \
    bash "$checker" "$case_root" "$target" "$revision"
done

for default_case in \
  'shell-token-default|token|${TOKEN:-abc}' \
  'shell-client-secret-default|client_secret|${CLIENT_SECRET:-blue moon 42!}' \
  'shell-access-key-default|access_key|${ACCESS_KEY:-k42}'
do
  IFS='|' read -r case_name credential_key credential_value <<EOF
$default_case
EOF
  case_root=$(reset_case "$case_name")
  printf '%s = "%s"\n' "$credential_key" "$credential_value" \
    > "$case_root/shell-default.txt"
  assert_rejects "$case_name" 'credential-like content' \
    bash "$checker" "$case_root" "$target" "$revision"
done

for url_case in \
  'url-short-userinfo|https://user:abc@example.test/resource' \
  'url-short-query-token|https://example.test/resource?token=abc' \
  'url-short-query-client-secret|https://example.test/resource?client_secret=abc' \
  'url-query-shell-default|https://example.test/resource?token=${TOKEN:-abc}' \
  'url-placeholder-userinfo-real-query|https://user:changeme@example.test/resource?token=abc' \
  'url-real-userinfo-placeholder-query|https://user:abc@example.test/resource?token=${TOKEN}'
do
  IFS='|' read -r case_name credential_url <<EOF
$url_case
EOF
  case_root=$(reset_case "$case_name")
  printf '%s\n' "$credential_url" > "$case_root/credential-url.txt"
  assert_rejects "$case_name" 'credential-like content' \
    bash "$checker" "$case_root" "$target" "$revision"
done

for password_case in 'short-password|A7!b9C2' 'spaced-password|blue moon 42!'; do
  case_name=${password_case%%|*}
  password=${password_case#*|}
  case_root=$(reset_case "$case_name")
  printf 'password = "%s"\n' "$password" > "$case_root/password.txt"
  assert_rejects "$case_name" 'credential-like content' \
    bash "$checker" "$case_root" "$target" "$revision"
done

case_root=$(reset_case credential-beside-example-words)
printf 'const scannerExample = true; password = "prod-example-Credential9!"\n' \
  > "$case_root/scanner-example.txt"
assert_rejects credential-beside-example-words 'credential-like content' \
  bash "$checker" "$case_root" "$target" "$revision"

for encoding in utf-16le utf-16be; do
  for alignment in 0 1 2 3; do
    for credential_key in client_secret password; do
      case_name="$encoding-$alignment-$credential_key-secret"
      case_root=$(reset_case "$case_name")
      node --input-type=module - \
        "$case_root/encoded.bin" "$encoding" "$alignment" "$credential_key" <<'NODE'
import { writeFileSync } from 'node:fs';
const [file, encoding, alignmentValue, credentialKey] = process.argv.slice(2);
const alignment = Number(alignmentValue);
const encoded = Buffer.from(
  `${credentialKey} = "prod-client-ABCDefgh1234567890ZYXW"\n`,
  'utf16le',
);
if (encoding === 'utf-16be') encoded.swap16();
writeFileSync(file, Buffer.concat([Buffer.alloc(alignment, 0x7f), encoded]));
NODE
      assert_rejects "$case_name" 'credential-like content' \
        bash "$checker" "$case_root" "$target" "$revision"
    done
  done
done

case_root=$(reset_case connection-string-secret)
node --input-type=module - "$case_root/connection.txt" <<'NODE'
import { writeFileSync } from 'node:fs';
writeFileSync(
  process.argv[2],
  'connectionString=postgres://factory:very-long-password-123@localhost/factory\n',
);
NODE
assert_rejects connection-string-secret 'credential-like content' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case empty-directory)
mkdir -- "$case_root/empty-directory"
assert_rejects empty-directory 'empty resource directory' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-revision)
printf '{"revision":"%040d","builtAt":"2026-01-02T03:04:05.000Z","runUrl":null}\n' 0 \
  > "$case_root/dist/build.json"
assert_rejects wrong-revision 'build revision' \
  bash "$checker" "$case_root" "$target" "$revision"

grep -Fq '!scripts/package-desktop-sidecar.sh' .containerignore ||
  fail '.containerignore omits the desktop packager'
grep -Fq '!scripts/check-desktop-resources.sh' .containerignore ||
  fail '.containerignore omits the resource checker'
grep -Fq '!scripts/desktop-resource-manifest.mjs' .containerignore ||
  fail '.containerignore omits the resource manifest tool'

clean_reservation="$scratch/reserved-clean"
reservation_token=$(
  node "$runtime_tool" reserve-output --output "$clean_reservation"
)
[[ -d $clean_reservation ]] ||
  fail 'output reservation did not create the destination'
assert_rejects output-reservation-collision 'output path already exists' \
  node "$runtime_tool" reserve-output --output "$clean_reservation"
node "$runtime_tool" cleanup-output \
  --output "$clean_reservation" \
  --token "$reservation_token"
[[ ! -e $clean_reservation ]] ||
  fail 'empty owner-created output reservation was not removed'

changed_reservation="$scratch/reserved-changed"
changed_token=$(
  node "$runtime_tool" reserve-output --output "$changed_reservation"
)
printf 'appeared during packaging\n' > "$changed_reservation/competitor.txt"
mkdir -- "$scratch/staged-output"
printf 'package\n' > "$scratch/staged-output/package.msi"
assert_rejects output-reservation-changed 'output reservation changed' \
  node "$runtime_tool" publish-output \
    --source "$scratch/staged-output" \
    --output "$changed_reservation" \
    --token "$changed_token"
[[ -f $changed_reservation/competitor.txt ]] ||
  fail 'cleanup removed output owned by a late competitor'
node "$runtime_tool" cleanup-output \
  --output "$changed_reservation" \
  --token "$changed_token"
[[ -f $changed_reservation/competitor.txt ]] ||
  fail 'cleanup removed a changed output reservation'

published_reservation="$scratch/reserved-published"
published_token=$(
  node "$runtime_tool" reserve-output --output "$published_reservation"
)
node "$runtime_tool" publish-output \
  --source "$scratch/staged-output" \
  --output "$published_reservation" \
  --token "$published_token"
[[ -f $published_reservation/package.msi &&
   ! -d $published_reservation/staged-output ]] ||
  fail 'completed package was not published directly into the reservation'

archive_probe="$scratch/archive-input-probe"
mkdir -p -- "$archive_probe/scripts" "$archive_probe/src"
cp -- scripts/package-desktop-sidecar.sh "$archive_probe/scripts/"
printf 'tracked input\n' > "$archive_probe/src/input.txt"
git -C "$archive_probe" init --quiet
git -C "$archive_probe" config user.name 'Desktop package test'
git -C "$archive_probe" config user.email 'desktop-package@example.invalid'
git -C "$archive_probe" add scripts src
git -C "$archive_probe" commit --quiet -m 'test packaging inputs'
printf 'dirty input\n' > "$archive_probe/src/input.txt"
if bash "$archive_probe/scripts/package-desktop-sidecar.sh" \
  "$target" "$archive_probe/output" > "$scratch/dirty-input.log" 2>&1; then
  fail 'packager accepted a dirty tracked packaging input'
fi
if ! grep -Fq 'tracked packaging inputs are not clean at HEAD' \
  "$scratch/dirty-input.log"; then
  cat "$scratch/dirty-input.log" >&2
  fail 'packager did not reject a dirty tracked packaging input'
fi
[[ ! -e $archive_probe/output ]] ||
  fail 'dirty packaging inputs created an output reservation'

printf 'Desktop package contract tests passed for %s (%s).\n' "$target" "$bundle"
