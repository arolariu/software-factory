import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const directory = resolve(process.argv[2]);
const executable = join(directory, process.platform === 'win32' ? 'Factory.Binding.exe' : 'Factory.Binding');
for (const file of ['Roslyn-MIT.txt', 'common-ThirdPartyNotices.rtf', 'csharp-ThirdPartyNotices.rtf',
  'runtime-LICENSE.TXT', 'runtime-THIRD-PARTY-NOTICES.TXT', 'host-LICENSE.TXT', 'host-THIRD-PARTY-NOTICES.TXT']) {
  accessSync(join(directory, file));
}
const api = 'namespace A; static class B { public static void Pick(string s) {} public static void Pick(int n) {} }';
const client = 'using C = A.B; class View { void Show() { C.Pick(1); } }';
function ints(...values) {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buffer.writeInt32LE(value, i * 4));
  return buffer;
}
const input = Buffer.concat([ints(2, 0, api.length), Buffer.from(api), ints(0, client.length), Buffer.from(client)]);
const result = spawnSync(executable, [], {
  input, cwd: directory, timeout: 30_000, maxBuffer: 1024, windowsHide: true,
  env: { DOTNET_EnableDiagnostics: '0', DOTNET_GCHeapHardLimit: '20000000' },
});
assert.equal(result.status, 0, 'Self-contained C# compiler failed');
const identity = 'SF2/5.0.0-2.25567.12+6c4a46a31302167b425d5e0a31ea83c9a9aa1d09/10.0.16\n';
const start = client.indexOf('Pick'), target = api.lastIndexOf('Pick');
assert.deepEqual(result.stdout, Buffer.concat([Buffer.from(identity), ints(0, 1, start, start + 4, 0, target, target + 4)]));
console.log('Offline C# overload binding passed');
