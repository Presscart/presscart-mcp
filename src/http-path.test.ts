import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DIRECTORY_PROFILES } from './directory/policy.js';
import {
  classifyRequestPath,
  extractRawPathname,
  extractRawRequestTarget,
  matchOAuthDiscoveryRoute,
  type ClassifyRequestPathOptions,
} from './http-path.js';

const ALL_ENABLED: ClassifyRequestPathOptions = {
  directoryProfiles: [DIRECTORY_PROFILES.openai, DIRECTORY_PROFILES['claude-directory']],
  translatorEnabled: true,
  oauthEnabled: true,
  openaiAppsChallengeEnabled: true,
};

test('extractRawPathname preserves percent encodings, double slashes, and dot segments without decoding', () => {
  assert.equal(extractRawPathname('https://mcp.presscart.com/mcp/open%61i?foo=bar#frag'), '/mcp/open%61i');
  assert.equal(extractRawPathname('https://mcp.presscart.com/mcp%2fopenai'), '/mcp%2fopenai');
  assert.equal(extractRawPathname('https://mcp.presscart.com//mcp/openai'), '//mcp/openai');
  assert.equal(extractRawPathname('https://mcp.presscart.com/mcp//openai'), '/mcp//openai');
  assert.equal(extractRawPathname('https://mcp.presscart.com/mcp/./openai'), '/mcp/./openai');
  assert.equal(extractRawPathname('https://mcp.presscart.com/mcp/x/../openai'), '/mcp/x/../openai');
  assert.equal(extractRawPathname('https://mcp.presscart.com'), '/');
  assert.equal(extractRawPathname('https://mcp.presscart.com?foo=bar'), '/');
  assert.equal(extractRawPathname('https://mcp.presscart.com#hash'), '/');
  // Origin-form Node IncomingMessage.url inputs
  assert.equal(extractRawPathname('/mcp/./openai?redirect=https://example.com/a'), '/mcp/./openai');
  assert.equal(extractRawPathname('/mcp/x/../openai'), '/mcp/x/../openai');
  assert.equal(extractRawPathname('//mcp/openai?a=1'), '//mcp/openai');
});

test('extractRawRequestTarget preserves query strings and combines raw pathname overrides with query', () => {
  assert.equal(
    extractRawRequestTarget('https://mcp.presscart.com/oauth/authorize?scope=profile#frag'),
    '/oauth/authorize?scope=profile',
  );
  assert.equal(
    extractRawRequestTarget('https://mcp.presscart.com/mcp/openai?foo=bar', '/mcp/./openai'),
    '/mcp/./openai?foo=bar',
  );
  assert.equal(
    extractRawRequestTarget('https://mcp.presscart.com/mcp/openai?foo=bar', '/mcp/./openai?raw=1#h'),
    '/mcp/./openai?raw=1',
  );
});

test('directory routes require exact literal byte-for-byte paths and reject encoded, dot-segment, double-slash, case, and trailing-slash variants', () => {
  assert.deepEqual(classifyRequestPath('/mcp/openai', ALL_ENABLED), {
    kind: 'mcp',
    profile: 'openai',
    directoryProfile: DIRECTORY_PROFILES.openai,
  });
  assert.deepEqual(classifyRequestPath('/mcp/claude-directory', ALL_ENABLED), {
    kind: 'mcp',
    profile: 'claude-directory',
    directoryProfile: DIRECTORY_PROFILES['claude-directory'],
  });
  assert.deepEqual(
    classifyRequestPath('/.well-known/oauth-protected-resource/mcp/openai', ALL_ENABLED),
    {
      kind: 'oauth-protected-resource',
      profile: 'openai',
      directoryProfile: DIRECTORY_PROFILES.openai,
    },
  );
  assert.deepEqual(
    classifyRequestPath('/.well-known/oauth-authorization-server/mcp/openai', ALL_ENABLED),
    {
      kind: 'oauth-authorization-server',
      profile: 'openai',
      directoryProfile: DIRECTORY_PROFILES.openai,
    },
  );
  assert.deepEqual(
    classifyRequestPath('/.well-known/openid-configuration/mcp/claude-directory', ALL_ENABLED),
    {
      kind: 'oauth-authorization-server',
      profile: 'claude-directory',
      directoryProfile: DIRECTORY_PROFILES['claude-directory'],
    },
  );

  const rejectedAliases = [
    '/mcp/open%61i',
    '/mcp/%6fpenai',
    '/mcp%2fopenai',
    '/mcp%2Fopenai',
    '//mcp/openai',
    '/mcp//openai',
    '/mcp/./openai',
    '/mcp/x/../openai',
    '/mcp/OpenAI',
    '/MCP/openai',
    '/mcp/openai/',
    '/mcp/openai//',
    '/mcp/Claude-Directory',
    '/mcp/claude-directory/',
    '/mcp/claude-%64irectory',
    '/.well-known/oauth-protected-resource/mcp/open%61i',
    '/.well-known/oauth-protected-resource/mcp/OpenAI',
    '/.well-known/oauth-protected-resource/mcp/openai/',
    '/.well-known/oauth-protected-resource//mcp/openai',
    '/.well-known/oauth-protected-resource/mcp/./openai',
    '/.well-known/oauth-authorization-server/mcp/open%61i',
    '/.well-known/oauth-authorization-server/mcp/OpenAI',
    '/.well-known/oauth-authorization-server/mcp/openai/',
    '/.well-known/openid-configuration/mcp/open%61i',
    '/.well-known/openid-configuration/mcp/openai/',
  ];

  for (const alias of rejectedAliases) {
    assert.deepEqual(classifyRequestPath(alias, ALL_ENABLED), { kind: 'not-found' }, alias);
  }
});

test('canonical /mcp and canonical OAuth metadata allow case-insensitivity and single trailing slash only', () => {
  for (const path of ['/mcp', '/MCP', '/mcp/', '/MCP/', '/Mcp/']) {
    assert.deepEqual(classifyRequestPath(path, ALL_ENABLED), { kind: 'mcp', profile: 'legacy' }, path);
  }

  for (const rejected of [
    '/mcp//',
    '//mcp',
    '/mcp/./',
    '/./mcp',
    '/x/../mcp',
    '/mcp%2f',
    '/%6dcp',
    '/mcp\\',
  ]) {
    assert.deepEqual(classifyRequestPath(rejected, ALL_ENABLED), { kind: 'not-found' }, rejected);
  }

  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource/mcp/',
    '/.well-known/oauth-protected-resource/MCP',
    '/.WELL-KNOWN/OAUTH-PROTECTED-RESOURCE/MCP/',
  ]) {
    assert.deepEqual(
      classifyRequestPath(path, ALL_ENABLED),
      { kind: 'oauth-protected-resource', profile: 'legacy' },
      path,
    );
  }

  for (const path of [
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server/',
    '/.well-known/oauth-authorization-server/mcp',
    '/.well-known/oauth-authorization-server/mcp/',
    '/.well-known/oauth-authorization-server/MCP',
    '/.well-known/openid-configuration',
    '/.well-known/openid-configuration/',
    '/.well-known/openid-configuration/mcp',
    '/.well-known/openid-configuration/mcp/',
    '/.well-known/openid-configuration/MCP',
  ]) {
    assert.deepEqual(
      classifyRequestPath(path, ALL_ENABLED),
      { kind: 'oauth-authorization-server', profile: 'legacy' },
      path,
    );
  }

  for (const rejected of [
    '/.well-known/oauth-protected-resource//',
    '/.well-known/oauth-protected-resource/mcp//',
    '/.well-known/oauth-protected-resource/%6dcp',
    '/.well-known/oauth-authorization-server/mcp//',
    '/.well-known/openid-configuration/mcp%2f',
  ]) {
    assert.deepEqual(classifyRequestPath(rejected, ALL_ENABLED), { kind: 'not-found' }, rejected);
  }
});

test('health, server card, openai challenge, and oauth translator endpoints enforce exact paths and feature gates', () => {
  assert.deepEqual(classifyRequestPath('/health', ALL_ENABLED), { kind: 'health' });
  assert.deepEqual(classifyRequestPath('/HEALTH', ALL_ENABLED), { kind: 'not-found' });
  assert.deepEqual(classifyRequestPath('/health/', ALL_ENABLED), { kind: 'not-found' });

  assert.deepEqual(classifyRequestPath('/mcp/server-card', ALL_ENABLED), {
    kind: 'server-card',
    variant: 'mcp',
  });
  assert.deepEqual(classifyRequestPath('/.well-known/mcp/server-card.json', ALL_ENABLED), {
    kind: 'server-card',
    variant: 'well-known',
  });
  assert.deepEqual(classifyRequestPath('/mcp/server-card/', ALL_ENABLED), { kind: 'not-found' });
  assert.deepEqual(classifyRequestPath('/.well-known/mcp/server-card.json/', ALL_ENABLED), {
    kind: 'not-found',
  });

  assert.deepEqual(classifyRequestPath('/.well-known/openai-apps-challenge', ALL_ENABLED), {
    kind: 'openai-apps-challenge',
  });
  assert.deepEqual(classifyRequestPath('/.well-known/openai-apps-challenge/', ALL_ENABLED), {
    kind: 'not-found',
  });
  assert.deepEqual(classifyRequestPath('/.WELL-KNOWN/OPENAI-APPS-CHALLENGE', ALL_ENABLED), {
    kind: 'not-found',
  });
  assert.deepEqual(
    classifyRequestPath('/.well-known/openai-apps-challenge', {
      ...ALL_ENABLED,
      openaiAppsChallengeEnabled: false,
    }),
    { kind: 'not-found' },
  );

  assert.deepEqual(classifyRequestPath('/oauth/authorize', ALL_ENABLED), {
    kind: 'oauth-authorize',
  });
  assert.deepEqual(classifyRequestPath('/oauth/register', ALL_ENABLED), { kind: 'oauth-register' });
  assert.deepEqual(classifyRequestPath('/oauth/token', ALL_ENABLED), { kind: 'oauth-token' });
  assert.deepEqual(classifyRequestPath('/oauth/token/', ALL_ENABLED), { kind: 'not-found' });
  assert.deepEqual(classifyRequestPath('/OAUTH/token', ALL_ENABLED), { kind: 'not-found' });

  const translatorOff: ClassifyRequestPathOptions = {
    ...ALL_ENABLED,
    translatorEnabled: false,
  };
  assert.deepEqual(classifyRequestPath('/oauth/authorize', translatorOff), { kind: 'not-found' });
  assert.deepEqual(classifyRequestPath('/oauth/register', translatorOff), { kind: 'not-found' });
  assert.deepEqual(classifyRequestPath('/oauth/token', translatorOff), { kind: 'not-found' });
  assert.deepEqual(
    classifyRequestPath('/.well-known/oauth-authorization-server', translatorOff),
    { kind: 'not-found' },
  );
  assert.deepEqual(
    classifyRequestPath('/.well-known/oauth-authorization-server/mcp/openai', translatorOff),
    { kind: 'not-found' },
  );
  assert.deepEqual(
    classifyRequestPath('/.well-known/oauth-protected-resource/mcp/openai', translatorOff),
    {
      kind: 'oauth-protected-resource',
      profile: 'openai',
      directoryProfile: DIRECTORY_PROFILES.openai,
    },
  );

  const oauthOff: ClassifyRequestPathOptions = {
    ...ALL_ENABLED,
    oauthEnabled: false,
  };
  assert.deepEqual(
    classifyRequestPath('/.well-known/oauth-protected-resource', oauthOff),
    { kind: 'not-found' },
  );
  assert.deepEqual(classifyRequestPath('/oauth/token', oauthOff), { kind: 'not-found' });

  const onlyOpenAi: ClassifyRequestPathOptions = {
    ...ALL_ENABLED,
    directoryProfiles: [DIRECTORY_PROFILES.openai],
  };
  assert.deepEqual(classifyRequestPath('/mcp/claude-directory', onlyOpenAi), { kind: 'not-found' });
  assert.deepEqual(
    classifyRequestPath('/.well-known/oauth-protected-resource/mcp/claude-directory', onlyOpenAi),
    { kind: 'not-found' },
  );
});

test('matchOAuthDiscoveryRoute provides single discovery matching across canonical and directory suffixes', () => {
  const options = { directorySuffixes: ['/mcp/openai'], translatorEnabled: true };

  assert.deepEqual(matchOAuthDiscoveryRoute('/.well-known/oauth-protected-resource', options), {
    kind: 'oauth-protected-resource',
    suffix: undefined,
  });
  assert.deepEqual(matchOAuthDiscoveryRoute('/.well-known/oauth-protected-resource/MCP/', options), {
    kind: 'oauth-protected-resource',
    suffix: undefined,
  });
  assert.deepEqual(
    matchOAuthDiscoveryRoute('/.well-known/oauth-protected-resource/mcp/openai', options),
    { kind: 'oauth-protected-resource', suffix: '/mcp/openai' },
  );
  assert.deepEqual(matchOAuthDiscoveryRoute('/.well-known/openid-configuration/mcp', options), {
    kind: 'oauth-authorization-server',
    suffix: undefined,
  });
  assert.deepEqual(
    matchOAuthDiscoveryRoute('/.well-known/openid-configuration/mcp/openai', options),
    { kind: 'oauth-authorization-server', suffix: '/mcp/openai' },
  );
  assert.equal(
    matchOAuthDiscoveryRoute('/.well-known/oauth-protected-resource/mcp/open%61i', options),
    undefined,
  );
  assert.equal(
    matchOAuthDiscoveryRoute('/.well-known/oauth-authorization-server/mcp/openai', {
      directorySuffixes: ['/mcp/openai'],
      translatorEnabled: false,
    }),
    undefined,
  );
});
