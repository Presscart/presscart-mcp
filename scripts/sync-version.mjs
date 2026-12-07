import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function syncVersion(repoRootUrl = new URL('..', import.meta.url)) {
  const baseUrl = repoRootUrl.href.endsWith('/') ? repoRootUrl : new URL(`${repoRootUrl.href}/`);
  const packageJson = JSON.parse(await readFile(new URL('package.json', baseUrl), 'utf8'));
  const versionFileUrl = new URL('src/version.ts', baseUrl);
  const geminiExtensionUrl = new URL('gemini-extension.json', baseUrl);

  await writeFile(
    versionFileUrl,
    `// Generated from package.json by npm run sync:version.\nexport const PACKAGE_VERSION = '${packageJson.version}';\n`,
    'utf8',
  );

  const geminiExtension = JSON.parse(await readFile(geminiExtensionUrl, 'utf8'));
  geminiExtension.version = packageJson.version;

  await writeFile(
    geminiExtensionUrl,
    `${JSON.stringify(geminiExtension, null, 2)}\n`,
    'utf8',
  );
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
