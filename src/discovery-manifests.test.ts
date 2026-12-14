import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { z } from 'zod';

import { PACKAGE_VERSION } from './version.js';

const REPO_ROOT = new URL('..', import.meta.url);

const packageJsonSchema = z.object({
  version: z.string().min(1),
});

const glamaManifestSchema = z.object({
  $schema: z.string(),
  maintainers: z.array(z.string()),
});

const geminiExtensionSchema = z.object({
  name: z.string(),
  version: z.string(),
  description: z.string(),
  mcpServers: z.object({
    presscart: z.object({
      httpUrl: z.string(),
    }),
  }),
});

const clineSettingsSchema = z.object({
  mcpServers: z.object({
    presscart: z.object({
      url: z.string(),
      type: z.string(),
    }),
  }),
});

const releaseConfigModuleSchema = z.object({
  default: z.object({
    plugins: z.array(z.unknown()),
  }),
});

async function readRepoFile(relativePath: string): Promise<string> {
  return readFile(new URL(relativePath, REPO_ROOT), 'utf8');
}

function matchesDockerignorePattern(rawPattern: string, filePath: string): boolean {
  const normalized = rawPattern.replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '');
  if (normalized.length === 0) return false;

  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexSource = escaped.replace(/\*\*\/|\*\*|\*|\?/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    return '[^/]';
  });

  return new RegExp(`^${regexSource}$`).test(filePath);
}

test('glama.json declares the Glama server schema and both maintainers', async () => {
  const raw = await readRepoFile('glama.json');
  const manifest = glamaManifestSchema.parse(JSON.parse(raw));

  assert.equal(manifest.$schema, 'https://glama.ai/mcp/schemas/server.json');
  assert.deepEqual(manifest.maintainers, ['Vaestro', 'devrenzz']);
});

test('gemini-extension.json stays in sync with package version, targets /mcp, and uses an evergreen description', async () => {
  const [rawManifest, rawPackageJson] = await Promise.all([
    readRepoFile('gemini-extension.json'),
    readRepoFile('package.json'),
  ]);

  const packageJson = packageJsonSchema.parse(JSON.parse(rawPackageJson));
  const manifest = geminiExtensionSchema.parse(JSON.parse(rawManifest));

  assert.equal(manifest.name, 'presscart');
  assert.equal(manifest.version, packageJson.version);
  assert.equal(manifest.version, PACKAGE_VERSION);
  assert.equal(manifest.mcpServers.presscart.httpUrl, 'https://mcp.presscart.com/mcp');
  assert.equal(
    manifest.description,
    'Browse Presscart publications and manage media placement campaigns, orders, and articles.',
  );
  assert.doesNotMatch(manifest.description, /\d/, 'description must remain evergreen without hardcoded counts');
  assert.equal(rawManifest, `${JSON.stringify(manifest, null, 2)}\n`);
});

test('llms-install.md provides a valid Cline streamableHttp config without hyphenated streamable-http', async () => {
  const content = await readRepoFile('llms-install.md');

  assert.ok(content.includes('https://mcp.presscart.com/mcp'));
  assert.ok(content.includes('https://docs.presscart.com/ai/mcp-server'));
  assert.ok(content.includes('cline_mcp_settings.json'));
  assert.ok(content.includes('"type": "streamableHttp"'));
  assert.doesNotMatch(content, /streamable-http/i);
  assert.match(content, /OAuth 2\.1/i);
  assert.match(content, /no manual API key/i);
  assert.match(content, /MCP Servers/i);

  const authenticateIndex = content.search(/click\s+\*\*Authenticate\*\*/i);
  const browserSignInIndex = content.search(/complete\s+OAuth 2\.1\s+sign-in[^\n]*browser/i);
  assert.ok(
    authenticateIndex >= 0,
    'expected llms-install.md to instruct clicking **Authenticate**',
  );
  assert.ok(
    browserSignInIndex >= 0,
    'expected llms-install.md to describe completing OAuth 2.1 sign-in in the browser',
  );
  assert.ok(
    authenticateIndex < browserSignInIndex,
    'expected llms-install.md to instruct clicking **Authenticate** before completing browser sign-in',
  );

  const jsonBlockMatch = content.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  assert.ok(jsonBlockMatch?.[1], 'expected a copy-pasteable ```json snippet in llms-install.md');

  const parsedSnippet = clineSettingsSchema.parse(JSON.parse(jsonBlockMatch[1]));
  assert.deepEqual(parsedSnippet.mcpServers.presscart, {
    url: 'https://mcp.presscart.com/mcp',
    type: 'streamableHttp',
  });
});

test('release.config.js includes gemini-extension.json in stable @semantic-release/git assets after sync:version', async () => {
  const previousReleaseTarget = process.env.PRESSCART_RELEASE_TARGET;
  delete process.env.PRESSCART_RELEASE_TARGET;

  let loadedModule: unknown;
  try {
    const releaseConfigUrl = new URL('../release.config.js?test=stable', import.meta.url).href;
    loadedModule = await import(releaseConfigUrl);
  } finally {
    if (previousReleaseTarget === undefined) {
      delete process.env.PRESSCART_RELEASE_TARGET;
    } else {
      process.env.PRESSCART_RELEASE_TARGET = previousReleaseTarget;
    }
  }

  const { plugins } = releaseConfigModuleSchema.parse(loadedModule).default;

  const execIndex = plugins.findIndex(
    (entry) => Array.isArray(entry) && entry[0] === '@semantic-release/exec',
  );
  const gitIndex = plugins.findIndex(
    (entry) => Array.isArray(entry) && entry[0] === '@semantic-release/git',
  );

  assert.ok(execIndex >= 0, 'expected @semantic-release/exec in stablePlugins');
  assert.ok(gitIndex > execIndex, 'expected @semantic-release/git to run after @semantic-release/exec');

  const execPluginTuple = z
    .tuple([z.literal('@semantic-release/exec'), z.object({ prepareCmd: z.string() })])
    .parse(plugins[execIndex]);
  assert.equal(execPluginTuple[1].prepareCmd, 'npm run sync:version');

  const gitPluginTuple = z
    .tuple([z.literal('@semantic-release/git'), z.object({ assets: z.array(z.string()) })])
    .parse(plugins[gitIndex]);

  for (const asset of [
    'CHANGELOG.md',
    'package.json',
    'package-lock.json',
    'src/version.ts',
    'server.json',
    'gemini-extension.json',
  ]) {
    assert.ok(
      gitPluginTuple[1].assets.includes(asset),
      `expected @semantic-release/git assets to include ${asset}`,
    );
  }
});

test('scripts/sync-version.mjs updates src/version.ts and gemini-extension.json while preserving other fields', async () => {
  const syncVersionModuleSchema = z.object({
    syncVersion: z.custom<(repoRootUrl?: URL) => Promise<void>>(
      (value) => typeof value === 'function',
      'expected syncVersion export',
    ),
  });

  const syncModule: unknown = await import(new URL('../scripts/sync-version.mjs', import.meta.url).href);
  const { syncVersion } = syncVersionModuleSchema.parse(syncModule);

  const tempDir = await mkdtemp(path.join(tmpdir(), 'presscart-sync-version-'));
  try {
    await mkdir(path.join(tempDir, 'src'), { recursive: true });
    await writeFile(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'presscart-mcp', version: '2.5.0', engines: { node: '>=22.23.4' } }, null, 2),
      'utf8',
    );
    await writeFile(
      path.join(tempDir, 'server.json'),
      `${JSON.stringify({ name: 'com.presscart/presscart', version: '1.0.0' }, null, 2)}\n`,
      'utf8',
    );
    await writeFile(
      path.join(tempDir, 'package-lock.json'),
      `${JSON.stringify({ packages: { '': { engines: { node: '>=22' } } } }, null, 2)}\n`,
      'utf8',
    );
    await writeFile(
      path.join(tempDir, 'gemini-extension.json'),
      `${JSON.stringify(
        {
          name: 'presscart',
          version: '1.0.0',
          description: 'Evergreen description.',
          mcpServers: {
            presscart: {
              httpUrl: 'https://mcp.presscart.com/mcp',
            },
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    await syncVersion(pathToFileURL(tempDir));

    const updatedVersionTs = await readFile(path.join(tempDir, 'src', 'version.ts'), 'utf8');
    assert.equal(
      updatedVersionTs,
      "// Generated from package.json by npm run sync:version.\nexport const PACKAGE_VERSION = '2.5.0';\n",
    );

    const updatedManifestRaw = await readFile(path.join(tempDir, 'gemini-extension.json'), 'utf8');
    const expectedManifest = {
      name: 'presscart',
      version: '2.5.0',
      description: 'Evergreen description.',
      mcpServers: {
        presscart: {
          httpUrl: 'https://mcp.presscart.com/mcp',
        },
      },
    };
    assert.equal(updatedManifestRaw, `${JSON.stringify(expectedManifest, null, 2)}\n`);

    const updatedServer = JSON.parse(await readFile(path.join(tempDir, 'server.json'), 'utf8')) as {
      version: string;
    };
    assert.equal(updatedServer.version, '2.5.0');
    const updatedLock = await readFile(path.join(tempDir, 'package-lock.json'), 'utf8');
    assert.match(updatedLock, /"node": ">=22\.23\.4"/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Dockerfile copies gemini-extension.json into builder before npm run build and .dockerignore keeps it', async () => {
  const [dockerfile, dockerignore] = await Promise.all([
    readRepoFile('Dockerfile'),
    readRepoFile('.dockerignore'),
  ]);

  const dockerfileLines = dockerfile
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  const builderStart = dockerfileLines.findIndex((line) => /^FROM\s+.+\s+AS\s+builder$/i.test(line));
  assert.ok(builderStart >= 0, 'expected a builder stage in Dockerfile');

  const nextStageOffset = dockerfileLines
    .slice(builderStart + 1)
    .findIndex((line) => /^FROM\s+/i.test(line));
  const builderLines =
    nextStageOffset === -1
      ? dockerfileLines.slice(builderStart + 1)
      : dockerfileLines.slice(builderStart + 1, builderStart + 1 + nextStageOffset);

  const buildIndex = builderLines.findIndex((line) => /^RUN\s+npm\s+run\s+build\b/.test(line));
  assert.ok(buildIndex >= 0, 'expected RUN npm run build in Dockerfile builder stage');

  const copyGeminiIndex = builderLines.findIndex((line) => {
    if (!/^COPY\s+/i.test(line)) return false;
    const args = line
      .replace(/^COPY\s+/i, '')
      .split(/\s+/)
      .filter((token) => !token.startsWith('--'));
    const sources = args.slice(0, -1);
    return sources.some(
      (src) => src === 'gemini-extension.json' || src === './gemini-extension.json',
    );
  });

  assert.ok(
    copyGeminiIndex >= 0 && copyGeminiIndex < buildIndex,
    'expected Dockerfile builder stage to COPY gemini-extension.json before RUN npm run build',
  );

  let isIgnored = false;
  for (const rawLine of dockerignore.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const isNegation = line.startsWith('!');
    const pattern = isNegation ? line.slice(1).trim() : line;
    if (matchesDockerignorePattern(pattern, 'gemini-extension.json')) {
      isIgnored = !isNegation;
    }
  }

  assert.equal(isIgnored, false, 'expected .dockerignore not to ignore gemini-extension.json');
});
