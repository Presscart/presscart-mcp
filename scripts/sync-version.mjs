import { readFile, writeFile } from 'node:fs/promises';

const rootUrl = new URL('../', import.meta.url);
const packageJson = JSON.parse(await readFile(new URL('package.json', rootUrl), 'utf8'));
const version = packageJson.version;
const nodeEngine = packageJson.engines?.node;

if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`package.json version must be a release version, got ${JSON.stringify(version)}`);
}
if (typeof nodeEngine !== 'string' || !/^>=\d+\.\d+\.\d+$/.test(nodeEngine)) {
  throw new Error(
    `package.json engines.node must be a minimum pin of the form >=X.Y.Z, got ${JSON.stringify(nodeEngine)}`
  );
}

await writeFile(
  new URL('src/version.ts', rootUrl),
  `// Generated from package.json by npm run sync:version.\nexport const PACKAGE_VERSION = '${version}';\n`,
  'utf8'
);

const serverJsonUrl = new URL('server.json', rootUrl);
const serverJson = JSON.parse(await readFile(serverJsonUrl, 'utf8'));
serverJson.version = version;
await writeFile(serverJsonUrl, `${JSON.stringify(serverJson, null, 2)}\n`, 'utf8');

const lockUrl = new URL('package-lock.json', rootUrl);
const lockText = await readFile(lockUrl, 'utf8');
const rootEnginePattern =
  /("packages"\s*:\s*\{\s*""\s*:\s*\{[\s\S]*?"engines"\s*:\s*\{\s*"node"\s*:\s*")[^"]+(")/;
if (!rootEnginePattern.test(lockText)) {
  throw new Error(
    'package-lock.json root package is missing engines.node. Set packages[""].engines.node from package.json engines.node.'
  );
}
const updatedLock = lockText.replace(rootEnginePattern, `$1${nodeEngine}$2`);
if (updatedLock !== lockText) {
  await writeFile(lockUrl, updatedLock, 'utf8');
}
