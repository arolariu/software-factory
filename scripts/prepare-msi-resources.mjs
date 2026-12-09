import { randomUUID, createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [templateInput, resourceRoot, templateOutput, fragmentOutput, configOutput] =
  process.argv.slice(2);
if (!templateInput || !resourceRoot || !templateOutput || !fragmentOutput || !configOutput) {
  throw new Error(
    'Usage: prepare-msi-resources.mjs <template> <runtime-root> <template-output> <fragment-output> <config-output>',
  );
}

const xmlEscape = (value) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const normalized = (value) => value.replaceAll('\\', '/');
const hash = (value) =>
  createHash('sha1').update(value).digest('hex').toUpperCase();
const deterministicUuid = (namespace, value) => {
  const bytes = Buffer.from(
    createHash('sha1').update(`${namespace}\0${value}`).digest().subarray(0, 16),
  );
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex').toUpperCase();
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}}`;
};

let template = readFileSync(templateInput, 'utf8')
  .replace('__FACTORY_PRODUCT_CODE__', randomUUID())
  .replace('__FACTORY_PACKAGE_CODE__', randomUUID());
for (const [start, end] of [
  ['FACTORY_PACKAGER_RESOURCES_START', 'FACTORY_PACKAGER_RESOURCES_END'],
  ['FACTORY_PACKAGER_RESOURCE_REFS_START', 'FACTORY_PACKAGER_RESOURCE_REFS_END'],
]) {
  const startMarker = `<!-- ${start} -->`;
  const endMarker = `<!-- ${end} -->`;
  const startIndex = template.indexOf(startMarker);
  const endIndex = template.indexOf(endMarker, startIndex + startMarker.length);
  if (startIndex < 0 || endIndex < 0) throw new Error(`Missing ${start} block`);
  let endAt = endIndex + endMarker.length;
  if (template[endAt] === '\n') endAt += 1;
  template = `${template.slice(0, startIndex)}${template.slice(endAt)}`;
}
writeFileSync(templateOutput, template);

const directories = [''];
const files = [];
const visit = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))) {
    const absolute = path.join(directory, entry.name);
    const relative = normalized(path.relative(resourceRoot, absolute));
    if (entry.isSymbolicLink()) throw new Error(`Symlink in desktop runtime: ${relative}`);
    if (entry.isDirectory()) {
      directories.push(relative);
      visit(absolute);
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
};
visit(resourceRoot);

const directoryIds = new Map(directories.map((directory) => [
  directory,
  directory === '' ? 'FactoryDesktopRuntime' : `Dir${hash(directory).slice(0, 32)}`,
]));
const children = new Map(directories.map((directory) => [directory, []]));
for (const directory of directories.slice(1)) {
  const parent = path.posix.dirname(directory);
  children.get(parent === '.' ? '' : parent)?.push(directory);
}
for (const entries of children.values()) entries.sort();

const fragment = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">',
  '  <Fragment>',
  '    <DirectoryRef Id="INSTALLDIR">',
  '      <Directory Id="FactoryDesktopRuntime" Name="runtime">',
];
const renderDirectory = (directory, indent) => {
  fragment.push(
    `${indent}<Directory Id="${directoryIds.get(directory)}" Name="${xmlEscape(path.posix.basename(directory))}">`,
  );
  for (const child of children.get(directory) ?? []) renderDirectory(child, `${indent}  `);
  fragment.push(`${indent}</Directory>`);
};
for (const child of children.get('') ?? []) renderDirectory(child, '        ');
fragment.push(
  '      </Directory>',
  '    </DirectoryRef>',
  '    <ComponentGroup Id="FactoryDesktopResources">',
);
for (const directory of directories) {
  const id = `ComponentDirectory${hash(`directory\0${directory || 'runtime'}`)}`;
  const guid = deterministicUuid('FactoryDesktopDirectories', directory || 'runtime');
  fragment.push(
    `      <Component Id="${id}" Guid="${guid}" Directory="${directoryIds.get(directory)}" Win64="yes">`,
    `        <RemoveFolder Id="Remove${id}" Directory="${directoryIds.get(directory)}" On="uninstall" />`,
    `        <RegistryValue Root="HKCU" Key="Software\\arolariu\\Software Factory\\Directories" Name="${hash(`directory\0${directory || 'runtime'}`)}" Type="integer" Value="1" KeyPath="yes" />`,
    '      </Component>',
  );
}
for (const file of files) {
  const parent = path.posix.dirname(file);
  const directory = parent === '.' ? '' : parent;
  const fileHash = hash(file);
  const guid = deterministicUuid('FactoryDesktopResources', file);
  fragment.push(
    `      <Component Id="Component${fileHash}" Guid="${guid}" Directory="${directoryIds.get(directory)}" Win64="yes">`,
    `        <File Id="File${fileHash}" Source="${xmlEscape(normalized(path.resolve(resourceRoot, ...file.split('/'))))}" Name="${xmlEscape(path.posix.basename(file))}" />`,
    `        <RegistryValue Root="HKCU" Key="Software\\arolariu\\Software Factory\\Components" Name="${fileHash}" Type="integer" Value="1" KeyPath="yes" />`,
    '      </Component>',
  );
}
fragment.push('    </ComponentGroup>', '  </Fragment>', '</Wix>', '');
writeFileSync(fragmentOutput, fragment.join('\n'));
writeFileSync(configOutput, `${JSON.stringify({
  bundle: {
    windows: {
      wix: {
        template: templateOutput,
        fragmentPaths: [fragmentOutput],
        componentGroupRefs: ['FactoryDesktopResources'],
      },
    },
  },
}, null, 2)}\n`);

for (const file of files) lstatSync(path.join(resourceRoot, ...file.split('/')));
