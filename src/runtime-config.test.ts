import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseEnv } from './env.js';
import {
  KNOWN_REMOTE_MCP_CLIENT_ORIGINS,
  parseCsvList,
  resolveAllowedHostnames,
  resolveAllowedOrigins,
  resolveMcpServerUrl,
  resolveOAuthRuntimeConfig,
  resolveRuntimeConfig,
  toHttpAppConfig,
} from './runtime-config.js';
import { SupabaseOAuthVerifier } from './supabase-oauth.js';

function makeEnv(overrides: Record<string, unknown> = {}) {
  return parseEnv({
    PRESSCART_API_URL: 'https://api.presscart.test',
    ...overrides,
  });
}

test('resolveMcpServerUrl respects explicit MCP_SERVER_URL and computes loopback/production defaults', () => {
  assert.equal(
    resolveMcpServerUrl(makeEnv({ MCP_SERVER_URL: 'https://mcp.presscart.com/mcp' })).href,
    'https://mcp.presscart.com/mcp',
  );
  assert.equal(resolveMcpServerUrl(makeEnv()).href, 'http://127.0.0.1:8080/mcp');
  assert.equal(
    resolveMcpServerUrl(makeEnv({ MCP_HOST: '::', MCP_PORT: '9000' })).href,
    'http://127.0.0.1:9000/mcp',
  );
  assert.equal(
    resolveMcpServerUrl(makeEnv({ MCP_HOST: '::1', MCP_PORT: '9000' })).href,
    'http://[::1]:9000/mcp',
  );
  assert.equal(
    resolveMcpServerUrl(makeEnv({ MCP_HOST: 'mcp.presscart.com', MCP_PORT: '443' })).href,
    'https://mcp.presscart.com/mcp',
  );
});

test('resolveAllowedHostnames and resolveAllowedOrigins distinguish loopback vs production defaults and reject empty CSVs', () => {
  const loopbackEnv = makeEnv({ MCP_HOST: '127.0.0.1', PORT: '8787' });
  const loopbackUrl = resolveMcpServerUrl(loopbackEnv);
  assert.deepEqual(resolveAllowedHostnames(loopbackEnv, loopbackUrl), [
    '127.0.0.1',
    'localhost',
    '::1',
    '[::1]',
  ]);
  assert.deepEqual(resolveAllowedOrigins(loopbackEnv, loopbackUrl), [
    'http://127.0.0.1:8787',
    'http://localhost:8787',
    'http://[::1]:8787',
  ]);

  const prodEnv = makeEnv({ MCP_SERVER_URL: 'https://mcp.presscart.com/mcp' });
  const prodUrl = resolveMcpServerUrl(prodEnv);
  assert.deepEqual(resolveAllowedHostnames(prodEnv, prodUrl), ['mcp.presscart.com']);
  assert.deepEqual(resolveAllowedOrigins(prodEnv, prodUrl), [
    'https://mcp.presscart.com',
    ...KNOWN_REMOTE_MCP_CLIENT_ORIGINS,
  ]);

  // 127.example.com must NOT be treated as loopback
  const spoofEnv = makeEnv({ MCP_SERVER_URL: 'https://127.example.com/mcp' });
  const spoofUrl = resolveMcpServerUrl(spoofEnv);
  assert.deepEqual(resolveAllowedHostnames(spoofEnv, spoofUrl), ['127.example.com']);
  assert.deepEqual(resolveAllowedOrigins(spoofEnv, spoofUrl), [
    'https://127.example.com',
    ...KNOWN_REMOTE_MCP_CLIENT_ORIGINS,
  ]);

  // Explicit CSV lists normalize hosts to lowercase and reject blank-only CSVs
  assert.deepEqual(
    resolveAllowedHostnames(
      makeEnv({ MCP_ALLOWED_HOSTS: ' MCP.Presscart.COM , localhost ' }),
      prodUrl,
    ),
    ['mcp.presscart.com', 'localhost'],
  );
  assert.deepEqual(
    resolveAllowedOrigins(
      makeEnv({ MCP_ALLOWED_ORIGINS: ' https://claude.ai , https://mcp.presscart.com ' }),
      prodUrl,
    ),
    ['https://claude.ai', 'https://mcp.presscart.com'],
  );
  assert.throws(
    () => resolveAllowedHostnames(makeEnv({ MCP_ALLOWED_HOSTS: ' , ' }), prodUrl),
    /MCP_ALLOWED_HOSTS must contain at least one non-empty hostname/,
  );
  assert.throws(
    () => resolveAllowedOrigins(makeEnv({ MCP_ALLOWED_ORIGINS: ' , ' }), prodUrl),
    /MCP_ALLOWED_ORIGINS must contain at least one non-empty origin/,
  );
  assert.deepEqual(parseCsvList(' a, , b ,c '), ['a', 'b', 'c']);
});

test('resolveOAuthRuntimeConfig enforces OAuth issuer, audience, translator, and legacy audience invariants', () => {
  const prodUrl = new URL('https://mcp.presscart.com/mcp');

  assert.equal(resolveOAuthRuntimeConfig(makeEnv(), prodUrl), undefined);

  assert.throws(
    () =>
      resolveOAuthRuntimeConfig(
        makeEnv({ MCP_OAUTH_ENABLED: 'false', MCP_OAUTH_TRANSLATOR_ENABLED: 'true' }),
        prodUrl,
      ),
    /MCP_OAUTH_TRANSLATOR_ENABLED requires MCP_OAUTH_ENABLED=true/,
  );

  assert.throws(
    () =>
      resolveOAuthRuntimeConfig(
        makeEnv({ MCP_OAUTH_ENABLED: 'true', MCP_SERVER_URL: prodUrl.href }),
        prodUrl,
      ),
    /MCP_OAUTH_ISSUER_URL is required when MCP_OAUTH_ENABLED=true/,
  );

  // Rejects non-loopback HTTP issuer
  assert.throws(
    () =>
      resolveOAuthRuntimeConfig(
        makeEnv({
          MCP_OAUTH_ENABLED: 'true',
          MCP_SERVER_URL: prodUrl.href,
          MCP_OAUTH_AUDIENCE: prodUrl.href,
          MCP_OAUTH_ISSUER_URL: 'http://project.supabase.co/auth/v1',
        }),
        prodUrl,
      ),
    /MCP_OAUTH_ISSUER_URL must use HTTPS/,
  );

  // Rejects mismatched MCP_OAUTH_AUDIENCE vs MCP_SERVER_URL
  assert.throws(
    () =>
      resolveOAuthRuntimeConfig(
        makeEnv({
          MCP_OAUTH_ENABLED: 'true',
          MCP_SERVER_URL: prodUrl.href,
          MCP_OAUTH_AUDIENCE: 'https://other.presscart.com/mcp',
          MCP_OAUTH_ISSUER_URL: 'https://project.supabase.co/auth/v1',
        }),
        prodUrl,
      ),
    /MCP_OAUTH_AUDIENCE must match MCP_SERVER_URL/,
  );

  // Rejects invalid legacy audience
  assert.throws(
    () =>
      resolveOAuthRuntimeConfig(
        makeEnv({
          MCP_OAUTH_ENABLED: 'true',
          MCP_SERVER_URL: prodUrl.href,
          MCP_OAUTH_AUDIENCE: prodUrl.href,
          MCP_OAUTH_LEGACY_AUDIENCE: 'https://mcp.presscart.com/legacy',
          MCP_OAUTH_ISSUER_URL: 'https://project.supabase.co/auth/v1',
        }),
        prodUrl,
      ),
    /MCP_OAUTH_LEGACY_AUDIENCE must match the MCP server origin/,
  );

  // Accepts valid OAuth configuration including trailing-slash difference and legacy origin audience
  const oauth = resolveOAuthRuntimeConfig(
    makeEnv({
      MCP_OAUTH_ENABLED: 'true',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'true',
      MCP_SERVER_URL: 'https://mcp.presscart.com/mcp/',
      MCP_OAUTH_AUDIENCE: 'https://mcp.presscart.com/mcp',
      MCP_OAUTH_LEGACY_AUDIENCE: 'https://mcp.presscart.com',
      MCP_OAUTH_ISSUER_URL: 'https://project.supabase.co/auth/v1',
      MCP_OAUTH_UPSTREAM_TIMEOUT_MS: '8000',
    }),
    new URL('https://mcp.presscart.com/mcp/'),
  );
  assert.ok(oauth);
  assert.equal(oauth.issuer.href, 'https://project.supabase.co/auth/v1');
  assert.equal(oauth.resource.href, 'https://mcp.presscart.com/mcp');
  assert.deepEqual(
    oauth.audiences.map(url => url.href),
    ['https://mcp.presscart.com/mcp', 'https://mcp.presscart.com/'],
  );
  assert.equal(oauth.translatorEnabled, true);
  assert.equal(oauth.upstreamTimeoutMs, 8_000);
  const verifier = oauth.createVerifier({
    resource: oauth.resource,
    audiences: oauth.audiences,
  });
  assert.ok(verifier instanceof SupabaseOAuthVerifier);
});

test('resolveRuntimeConfig assembles full config, directory profiles, runtimeEnv, and edgeMode analytics', async () => {
  const resolved = resolveRuntimeConfig(
    makeEnv({
      PRESSCART_API_URL: 'https://api.presscart.com',
      PRESSCART_APP_URL: 'https://app.presscart.com',
      PRESSCART_API_TIMEOUT_MS: '12000',
      MCP_INTERNAL_AUTH_TOKEN: 'internal-secret',
      MCP_HOST: '0.0.0.0',
      PORT: '8080',
      MCP_SERVER_URL: 'https://mcp.presscart.com/mcp',
      MCP_DIRECTORY_PROFILES: 'openai,claude-directory',
      OPENAI_APPS_CHALLENGE_TOKEN: '  challenge-123  ',
      POSTHOG_KEY: 'phc_runtime_config_test',
      POSTHOG_HOST: 'http://127.0.0.1:1',
      POSTHOG_MCP_SERVER_BUILD: 'sha-worker-1',
    }),
    { edgeMode: true },
  );

  try {
    assert.equal(resolved.mcpServerUrl.href, 'https://mcp.presscart.com/mcp');
    assert.deepEqual(
      resolved.directoryProfiles.map(profile => profile.id),
      ['openai', 'claude-directory'],
    );
    assert.equal(resolved.oauth, undefined);
    assert.deepEqual(resolved.allowedHosts, ['mcp.presscart.com']);
    assert.deepEqual(resolved.allowedOrigins, [
      'https://mcp.presscart.com',
      ...KNOWN_REMOTE_MCP_CLIENT_ORIGINS,
    ]);
    assert.deepEqual(resolved.runtimeEnv, {
      presscartApiUrl: 'https://api.presscart.com',
      presscartAppUrl: 'https://app.presscart.com',
      presscartApiTimeoutMs: 12_000,
      mcpInternalAuthToken: 'internal-secret',
    });
    assert.equal(resolved.openaiAppsChallengeToken, 'challenge-123');
    assert.equal(resolved.host, '0.0.0.0');
    assert.equal(resolved.port, 8080);
    assert.deepEqual(resolved.trustProxy, { mode: 'disabled' });
    assert.ok(resolved.analytics);
    assert.equal(resolved.analytics.serverBuild, 'sha-worker-1');

    const resolveClientIp = () => '198.51.100.1';
    const resolvePresscartApiFetch = () => globalThis.fetch;
    const appConfig = toHttpAppConfig(resolved, { resolveClientIp, resolvePresscartApiFetch });
    assert.equal(appConfig.host, '0.0.0.0');
    assert.equal(appConfig.mcpServerUrl, resolved.mcpServerUrl);
    assert.equal(appConfig.allowedHosts, resolved.allowedHosts);
    assert.equal(appConfig.allowedOrigins, resolved.allowedOrigins);
    assert.equal(appConfig.presscartApiUrl, 'https://api.presscart.com');
    assert.equal(appConfig.presscartApiTimeoutMs, 12_000);
    assert.equal(appConfig.runtimeEnv, resolved.runtimeEnv);
    assert.equal(appConfig.directoryProfiles, resolved.directoryProfiles);
    assert.equal(appConfig.oauth, resolved.oauth);
    assert.equal(appConfig.openaiAppsChallengeToken, 'challenge-123');
    assert.equal(appConfig.analytics, resolved.analytics);
    assert.equal(appConfig.resolveClientIp, resolveClientIp);
    assert.equal(appConfig.resolvePresscartApiFetch, resolvePresscartApiFetch);
    assert.equal('sessionIdleTtlMs' in appConfig, false);
  } finally {
    await resolved.analytics?.shutdown(0);
  }

  const privateProxyRuntime = resolveRuntimeConfig(makeEnv({ MCP_TRUST_PROXY: 'private' }));
  assert.deepEqual(privateProxyRuntime.trustProxy, { mode: 'private' });

  const allowlistProxyRuntime = resolveRuntimeConfig(
    makeEnv({ MCP_TRUST_PROXY: '10.0.0.10, ::ffff:127.0.0.1' }),
  );
  assert.equal(allowlistProxyRuntime.trustProxy.mode, 'allowlist');
  assert.deepEqual([...allowlistProxyRuntime.trustProxy.ips], ['10.0.0.10', '127.0.0.1']);

  assert.throws(
    () =>
      resolveRuntimeConfig(
        makeEnv({ MCP_DIRECTORY_PROFILES: 'openai,unknown-profile' }),
      ),
    /Unknown directory profile "unknown-profile"/,
  );
  assert.throws(
    () =>
      resolveRuntimeConfig(
        makeEnv({ MCP_DIRECTORY_PROFILES: 'openai,openai' }),
      ),
    /Duplicate directory profile "openai"/,
  );
});
