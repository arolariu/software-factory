import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const project = resolve(import.meta.dirname, '../tools/csharp');
const cache = resolve(import.meta.dirname, '../.csharp');
const pins = JSON.parse(readFileSync(join(project, 'packages.json'), 'utf8'));
const native = `${({ win32: 'win', linux: 'linux', darwin: 'osx' })[process.platform]}-${process.arch}`;
const fetchOnly = process.argv[2] === '--fetch';
const rid = fetchOnly ? native : process.argv[2] ?? native;
if (!['win-x64', 'linux-x64', 'osx-arm64'].includes(rid)) throw new Error('Unsupported C# build target');

const work = join(cache, 'build', rid);
const release = join(cache, rid);
const feed = join(work, 'feed');
const downloads = join(cache, 'downloads');
rmSync(work, { recursive: true, force: true });
mkdirSync(feed, { recursive: true });
mkdirSync(downloads, { recursive: true });
const scratch = join(work, 'scratch');
mkdirSync(scratch);
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DOTNET_ROOT: process.env.DOTNET_ROOT,
  APPDATA: work, LOCALAPPDATA: work, ALLUSERSPROFILE: work, ProgramData: work,
  'ProgramFiles(x86)': work, ProgramFiles: work,
  HOME: work, USERPROFILE: work, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  DOTNET_CLI_HOME: work, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1',
  DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: '1', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
  NUGET_PACKAGES: join(work, 'p'), NUGET_HTTP_CACHE_PATH: join(work, 'http'), NUGET_SCRATCH: scratch,
};

function obtain(name, version) {
  const filename = version ? `${name}.${version}.nupkg` : name;
  const file = join(downloads, filename);
  if (!existsSync(file)) {
    const url = version
      ? `https://pkgs.dev.azure.com/dnceng/public/_packaging/dotnet-public/nuget/v3/flat2/${name}/${version}/${filename}`
      : `https://raw.githubusercontent.com/dotnet/roslyn/${pins.roslynCommit}/License.txt`;
    execFileSync('curl', ['-q', '--proto', '=https', '--proto-redir', '=https', '-fsSL', '--retry', '2',
      '--max-time', '180', '-o', file, url], { env, stdio: 'inherit' });
  }
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== pins.sha256[name]) {
    throw new Error(`Invalid C# package ${filename}; remove it from .csharp/downloads and rebuild`);
  }
  copyFileSync(file, join(feed, filename));
}

obtain('Roslyn-MIT.txt');
for (const name of ['common', 'csharp']) obtain(`microsoft.codeanalysis.${name}`, pins.compiler);
for (const name of ['host', 'runtime']) obtain(`microsoft.netcore.app.${name}.${rid}`, pins.runtime);
if (fetchOnly) process.exit(0);
const config = join(work, 'NuGet.Config');
writeFileSync(config, '<configuration><packageSources><clear/></packageSources></configuration>');
for (const name of ['Factory.Binding.csproj', 'global.json', 'Program.cs']) {
  copyFileSync(join(project, name), join(work, name));
}
const sdk = JSON.parse(readFileSync(join(project, 'global.json'), 'utf8')).sdk.version;
if (execFileSync('dotnet', ['--version'], { cwd: work, env, encoding: 'utf8' }).trim() !== sdk) {
  throw new Error(`C# build requires SDK ${sdk}`);
}
rmSync(release, { recursive: true, force: true });
const host = join(work, 'host', 'runtimes', rid, 'native', rid === 'win-x64' ? 'apphost.exe' : 'apphost');
execFileSync('dotnet', [
  'publish', 'Factory.Binding.csproj', '-r', rid, '-c', 'Release', '--self-contained', '--disable-build-servers',
  '-o', release, '--source', feed, `-p:RestoreConfigFile=${config}`, `-p:Work=${work}`, `-p:Feed=${feed}`,
  `-p:AppHostSourcePath=${host}`, '-p:ImportDirectoryBuildProps=false', '-p:ImportDirectoryBuildTargets=false',
  `-p:CompilerPin=${pins.compiler}`, `-p:RuntimeFrameworkVersion=${pins.runtime}`,
], { cwd: work, env, stdio: 'inherit' });
if (rid !== 'win-x64') chmodSync(join(release, 'Factory.Binding'), 0o755);

copyFileSync(join(feed, 'Roslyn-MIT.txt'), join(release, 'Roslyn-MIT.txt'));
for (const component of ['common', 'csharp']) {
  copyFileSync(join(work, component, 'ThirdPartyNotices.rtf'), join(release, `${component}-ThirdPartyNotices.rtf`));
}
for (const component of ['runtime', 'host']) {
  for (const name of ['LICENSE.TXT', 'THIRD-PARTY-NOTICES.TXT']) {
    copyFileSync(join(work, component, name), join(release, `${component}-${name}`));
  }
}
if (rid === native) {
  execFileSync(process.execPath, [join(import.meta.dirname, 'smoke-csharp.mjs'), release], { stdio: 'inherit' });
} else {
  console.log(`Cross-staged ${rid}; native C# smoke still required`);
}
