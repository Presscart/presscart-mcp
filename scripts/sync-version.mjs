import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const NODE_ENGINE = /^>=\d+\.\d+\.\d+$/;
const ROOT_ENGINE_PATTERN =
  /("packages"\s*:\s*\{\s*""\s*:\s*\{[\s\S]*?"engines"\s*:\s*\{\s*"node"\s*:\s*")[^"]+(")/;

export async function syncVersion(repoRootUrl = new URL('..', import.meta.url)) {
  const baseUrl = repoRootUrl.href.endsWith('/') ? repoRootUrl : new URL(`${repoRootUrl.href}/`);
  const packageJson = JSON.parse(await readFile(new URL('package.json', baseUrl), 'utf8'));
  const version = packageJson.version;
  const nodeEngine = packageJson.engines?.node;

  if (typeof version !== 'string' || !RELEASE_VERSION.test(version)) {
    throw new Error(`package.json version must be a release version, got ${JSON.stringify(version)}`);
  }
  if (typeof nodeEngine !== 'string' || !NODE_ENGINE.test(nodeEngine)) {
    throw new Error(
      `package.json engines.node must be a minimum pin of the form >=X.Y.Z, got ${JSON.stringify(nodeEngine)}`,
    );
  }

  await writeFile(
    new URL('src/version.ts', baseUrl),
    `// Generated from package.json by npm run sync:version.\nexport const PACKAGE_VERSION = '${version}';\n`,
    'utf8',
  );

  const geminiExtensionUrl = new URL('gemini-extension.json', baseUrl);
  const geminiExtension = JSON.parse(await readFile(geminiExtensionUrl, 'utf8'));
  geminiExtension.version = version;
  await writeFile(geminiExtensionUrl, `${JSON.stringify(geminiExtension, null, 2)}\n`, 'utf8');

  const serverJsonUrl = new URL('server.json', baseUrl);
  const serverJson = JSON.parse(await readFile(serverJsonUrl, 'utf8'));
  serverJson.version = version;
  await writeFile(serverJsonUrl, `${JSON.stringify(serverJson, null, 2)}\n`, 'utf8');

  for (const manifestPath of [
    'plugins/presscart/.claude-plugin/plugin.json',
    'plugins/presscart/.cursor-plugin/plugin.json',
    'plugins/presscart/.codex-plugin/plugin.json',
  ]) {
    const manifestUrl = new URL(manifestPath, baseUrl);
    try {
      const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
      manifest.version = version;
      await writeFile(manifestUrl, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    } catch {
      // Optional plugin manifest not present in isolated test fixtures.
    }
  }

  const lockUrl = new URL('package-lock.json', baseUrl);
  const lockText = await readFile(lockUrl, 'utf8');
  if (!ROOT_ENGINE_PATTERN.test(lockText)) {
    throw new Error(
      'package-lock.json root package is missing engines.node. Set packages[""].engines.node from package.json engines.node.',
    );
  }
  const updatedLock = lockText.replace(ROOT_ENGINE_PATTERN, `$1${nodeEngine}$2`);
  if (updatedLock !== lockText) {
    await writeFile(lockUrl, updatedLock, 'utf8');
  }
}

function isExecutedDirectly() {
  const entryPath = process.argv[1];
  if (!entryPath) return false;
  try {
    return realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  await syncVersion();
}
