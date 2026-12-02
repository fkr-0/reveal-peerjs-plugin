#!/usr/bin/env node

// Build gate for the real downloadable distributable, not only the source-tree bundle.
// Run after "pnpm build"; its outputs are ignored locally and uploaded by CI.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = packageJson.version;
const expectedTag = `v${version}`;
const actualTag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : process.env.RELEASE_EXPECT_TAG;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid stable package version: ${version}`);
if (actualTag && actualTag !== expectedTag) {
  throw new Error(`Ref ${actualTag} does not match package version ${expectedTag}`);
}

const outputDir = resolve(root, 'release-artifacts');
mkdirSync(outputDir, { recursive: true });
const expectedBuildFiles = [
  'dist/reveal-peerjs.js',
  'dist/reveal-peerjs.js.map',
  'dist/reveal-peerjs.es.js',
  'dist/reveal-peerjs.es.js.map',
];

function fileEvidence(relativePath) {
  const buffer = readFileSync(resolve(root, relativePath));
  const size = statSync(resolve(root, relativePath)).size;
  if (size < 1024) throw new Error(`Empty or suspiciously small artifact: ${relativePath} (${size} bytes)`);
  return { path: relativePath, size, sha256: createHash('sha256').update(buffer).digest('hex') };
}

const bundles = expectedBuildFiles.map(fileEvidence);
const archiveName = `reveal-peerjs-${version}.tgz`;
const archivePath = join(outputDir, archiveName);
// Do not accept a stale archive if packing fails.
rmSync(archivePath, { force: true });
execFileSync('pnpm', ['pack', '--pack-destination', outputDir], {
  cwd: root, stdio: 'inherit',
});
const archivedPaths = new Set(execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' }).split(/\r?\n/));
for (const path of ['package/package.json', 'package/CHANGELOG.md',
  ...expectedBuildFiles.map(p => `package/${p}`)]) {
  if (!archivedPaths.has(path)) throw new Error(`release tarball is missing ${path}`);
}
const archivedPackage = JSON.parse(execFileSync('tar', [
  '-xOzf', archivePath, 'package/package.json',
], { encoding: 'utf8' }));
if (archivedPackage.version !== version || archivedPackage.main !== packageJson.main
  || archivedPackage.module !== packageJson.module) {
  throw new Error('Packed package metadata differs from the checked release manifest');
}

const archive = fileEvidence(`release-artifacts/${archiveName}`);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const manifest = {
  schema: 'reveal-peerjs-release-artifacts/v1',
  name: packageJson.name,
  version,
  tag: expectedTag,
  commit,
  generatedAt: new Date().toISOString(),
  files: [...bundles, archive],
};
const manifestRelativePath = 'release-artifacts/manifest.json';
writeFileSync(join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
const hashes = [...manifest.files, fileEvidence(manifestRelativePath)]
  .map(({ sha256, path }) => `${sha256}  ${path}`).join('\n') + '\n';
writeFileSync(join(outputDir, 'SHA256SUMS'), hashes);
console.log(`Verified ${expectedTag}: ${bundles.length} bundles, ${archiveName}, checksums and manifest`);
