import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function read(relativePath: string) {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

test('registry and generated version stay locked to package.json', () => {
  const pkg = JSON.parse(read('package.json')) as { version: string };
  const server = JSON.parse(read('server.json')) as { version: string };
  const versionSource = read('src/version.ts');
  const releaseConfig = read('release.config.js');

  const versionMatch = versionSource.match(/export const PACKAGE_VERSION = '([^']+)';/);
  assert.ok(
    versionMatch,
    'src/version.ts must export PACKAGE_VERSION. Run npm run sync:version.'
  );
  assert.equal(
    versionMatch[1],
    pkg.version,
    'src/version.ts PACKAGE_VERSION must match package.json version. Run npm run sync:version.'
  );
  assert.equal(
    server.version,
    pkg.version,
    'server.json version must match package.json version. Run npm run sync:version.'
  );
  assert.match(
    releaseConfig,
    /assets:\s*\[[^\]]*['"]server\.json['"]/,
    'release.config.js git assets must include server.json so semantic-release commits the synced registry version.'
  );
});

test('Node runtime pins stay locked to package.json engines.node', () => {
  const pkg = JSON.parse(read('package.json')) as { engines: { node: string } };
  const lock = JSON.parse(read('package-lock.json')) as {
    packages: { '': { engines?: { node?: string } } };
  };
  const dockerfile = read('Dockerfile');
  const workflow = read('.github/workflows/release.yml');

  assert.equal(
    lock.packages[''].engines?.node,
    pkg.engines.node,
    'package-lock.json packages[""].engines.node must match package.json engines.node. Run npm run sync:version.'
  );
  assert.match(
    pkg.engines.node,
    /^>=\d+\.\d+\.\d+$/,
    'package.json engines.node must be a minimum pin of the form >=X.Y.Z.'
  );
  const nodeVersion = pkg.engines.node.slice(2);
  const fromLines = dockerfile.split('\n').filter(line => line.startsWith('FROM '));
  assert.deepEqual(
    fromLines,
    [`FROM node:${nodeVersion}-alpine AS builder`, `FROM node:${nodeVersion}-alpine AS runtime`],
    `Dockerfile FROM lines must both pin node:${nodeVersion}-alpine to match package.json engines.node (${pkg.engines.node}).`
  );
  assert.ok(
    workflow.includes(`node-version: '${nodeVersion}'`),
    `.github/workflows/release.yml must set node-version: '${nodeVersion}' to match package.json engines.node (${pkg.engines.node}).`
  );
});
