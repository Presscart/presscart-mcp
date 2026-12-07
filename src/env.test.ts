import assert from 'node:assert/strict';
import { test } from 'node:test';

// Importing env.ts must NOT parse process.env eagerly (Cloudflare Workers has no process.env at module load).
delete process.env.PRESSCART_API_URL;
delete process.env.MCP_DIRECTORY_PROFILES;
delete process.env.OPENAI_APPS_CHALLENGE_TOKEN;
delete process.env.POSTHOG_KEY;
delete process.env.POSTHOG_PROJECT_TOKEN;
delete process.env.POSTHOG_HOST;
delete process.env.POSTHOG_MCP_SERVER_BUILD;

const {
  booleanEnvSchema,
  env,
  getProcessEnv,
  optionalTrimmedEnvSchema,
  optionalTrimmedUrlEnvSchema,
  parseEnv,
  resolvePostHogProjectToken,
} = await import('./env.js');

test('importing env.ts does not throw when process.env.PRESSCART_API_URL is unset, and getProcessEnv parses lazily', () => {
  assert.throws(() => getProcessEnv());

  process.env.PRESSCART_API_URL = 'https://api.example.com';
  const parsed = getProcessEnv();
  assert.equal(parsed.PRESSCART_API_URL, 'https://api.example.com');
  assert.equal(env.PRESSCART_API_URL, 'https://api.example.com');
  assert.equal(getProcessEnv(), parsed);
});

test('parseEnv parses pure configuration sources without reading process.env', () => {
  const parsed = parseEnv({
    PRESSCART_API_URL: 'https://staging-api.presscart.com',
    PRESSCART_APP_URL: 'https://staging.presscart.com',
    PORT: '9090',
    MCP_PORT: '7070',
    MCP_OAUTH_ENABLED: 'true',
    MCP_OAUTH_TRANSLATOR_ENABLED: '1',
    MCP_OAUTH_ISSUER_URL: 'https://project.supabase.co/auth/v1',
    MCP_DIRECTORY_PROFILES: 'openai,claude-directory',
    OPENAI_APPS_CHALLENGE_TOKEN: '  challenge-token\n',
    POSTHOG_KEY: '  phc_from_source\n',
    POSTHOG_HOST: ' https://us.i.posthog.com ',
    POSTHOG_MCP_SERVER_BUILD: ' sha-123 ',
  });

  assert.equal(parsed.PRESSCART_API_URL, 'https://staging-api.presscart.com');
  assert.equal(parsed.PRESSCART_APP_URL, 'https://staging.presscart.com');
  assert.equal(parsed.MCP_PORT, 9090);
  assert.equal(parsed.MCP_HOST, '0.0.0.0');
  assert.equal(parsed.MCP_OAUTH_ENABLED, true);
  assert.equal(parsed.MCP_OAUTH_TRANSLATOR_ENABLED, true);
  assert.equal(parsed.MCP_DIRECTORY_PROFILES, 'openai,claude-directory');
  assert.equal(parsed.OPENAI_APPS_CHALLENGE_TOKEN, 'challenge-token');
  assert.equal(parsed.POSTHOG_PROJECT_TOKEN, 'phc_from_source');
  assert.equal(parsed.POSTHOG_HOST, 'https://us.i.posthog.com');
  assert.equal(parsed.POSTHOG_MCP_SERVER_BUILD, 'sha-123');

  const fallbackPort = parseEnv({
    PRESSCART_API_URL: 'https://api.example.com',
    MCP_PORT: '7070',
  });
  assert.equal(fallbackPort.MCP_PORT, 7070);
  assert.equal(fallbackPort.MCP_OAUTH_ENABLED, false);
  assert.equal(fallbackPort.MCP_DIRECTORY_PROFILES, '');
  assert.equal(fallbackPort.MCP_TRUST_PROXY, 'false');
  assert.equal(fallbackPort.POSTHOG_PROJECT_TOKEN, undefined);
});

test('MCP_TRUST_PROXY defaults to false, accepts false/0/loopback/private/IP list, and rejects invalid values', () => {
  assert.equal(
    parseEnv({ PRESSCART_API_URL: 'https://api.example.com' }).MCP_TRUST_PROXY,
    'false',
  );
  assert.equal(
    parseEnv({ PRESSCART_API_URL: 'https://api.example.com', MCP_TRUST_PROXY: '  ' })
      .MCP_TRUST_PROXY,
    'false',
  );
  for (const valid of ['false', '0', 'loopback', 'private', '10.0.0.5, ::ffff:127.0.0.1']) {
    assert.equal(
      parseEnv({ PRESSCART_API_URL: 'https://api.example.com', MCP_TRUST_PROXY: ` ${valid} ` })
        .MCP_TRUST_PROXY,
      valid,
      valid,
    );
  }
  for (const invalid of ['true', '1', '*', 'not-an-ip', '10.0.0.0/8']) {
    assert.throws(
      () => parseEnv({ PRESSCART_API_URL: 'https://api.example.com', MCP_TRUST_PROXY: invalid }),
      `expected reject: ${invalid}`,
    );
  }
});

test('parses explicit true environment values', () => {
  for (const value of [true, 'true', '1']) {
    assert.equal(booleanEnvSchema.parse(value), true);
  }
});

test('parses explicit false environment values', () => {
  for (const value of [false, 'false', '0']) {
    assert.equal(booleanEnvSchema.parse(value), false);
  }
});

test('rejects other string environment values', () => {
  for (const value of ['', 'TRUE', 'FALSE', 'yes', 'no', '2']) {
    assert.throws(() => booleanEnvSchema.parse(value));
  }
});

test('defaults to no directory profiles', () => {
  assert.equal(env.MCP_DIRECTORY_PROFILES, '');
});

test('defaults to no OpenAI apps challenge token', () => {
  assert.equal(env.OPENAI_APPS_CHALLENGE_TOKEN, undefined);
});

test('treats blank optional values as unset and trims surrounding whitespace', () => {
  for (const value of [undefined, '', '   ', '\n']) {
    assert.equal(optionalTrimmedEnvSchema.parse(value), undefined);
  }
  assert.equal(optionalTrimmedEnvSchema.parse('  token-placeholder\n'), 'token-placeholder');
});

test('defaults PostHog analytics env vars to undefined when unset', () => {
  assert.equal(env.POSTHOG_PROJECT_TOKEN, undefined);
  assert.equal(env.POSTHOG_HOST, undefined);
  assert.equal(env.POSTHOG_MCP_SERVER_BUILD, undefined);
});

test('resolvePostHogProjectToken returns trimmed POSTHOG_KEY when set alone', () => {
  assert.equal(
    resolvePostHogProjectToken({ POSTHOG_KEY: '  phc_key_only\n' }),
    'phc_key_only',
  );
});

test('resolvePostHogProjectToken returns trimmed POSTHOG_PROJECT_TOKEN when set alone', () => {
  assert.equal(
    resolvePostHogProjectToken({ POSTHOG_PROJECT_TOKEN: '  phc_alias_only\n' }),
    'phc_alias_only',
  );
});

test('resolvePostHogProjectToken prefers POSTHOG_KEY when both are set', () => {
  assert.equal(
    resolvePostHogProjectToken({
      POSTHOG_KEY: '  phc_primary\n',
      POSTHOG_PROJECT_TOKEN: 'phc_alias',
    }),
    'phc_primary',
  );
});

test('resolvePostHogProjectToken falls back to POSTHOG_PROJECT_TOKEN when POSTHOG_KEY is blank', () => {
  for (const blankKey of ['', '   ', '\n\t']) {
    assert.equal(
      resolvePostHogProjectToken({
        POSTHOG_KEY: blankKey,
        POSTHOG_PROJECT_TOKEN: '  phc_fallback\n',
      }),
      'phc_fallback',
    );
  }
});

test('resolvePostHogProjectToken returns undefined when both are unset or blank', () => {
  assert.equal(resolvePostHogProjectToken({}), undefined);
  assert.equal(
    resolvePostHogProjectToken({ POSTHOG_KEY: undefined, POSTHOG_PROJECT_TOKEN: undefined }),
    undefined,
  );
  assert.equal(
    resolvePostHogProjectToken({ POSTHOG_KEY: '   ', POSTHOG_PROJECT_TOKEN: '\n' }),
    undefined,
  );
});

test('treats blank optional URL values as unset, trims valid URLs, and rejects invalid URLs', () => {
  for (const value of [undefined, '', '   ', '\n']) {
    assert.equal(optionalTrimmedUrlEnvSchema.parse(value), undefined);
  }
  assert.equal(
    optionalTrimmedUrlEnvSchema.parse('  https://us.i.posthog.com\n'),
    'https://us.i.posthog.com',
  );
  assert.equal(
    optionalTrimmedUrlEnvSchema.parse('http://127.0.0.1:8080'),
    'http://127.0.0.1:8080',
  );
  for (const invalid of [
    'not-a-url',
    'us.i.posthog.com',
    '://missing-scheme',
    'ftp://us.i.posthog.com',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/plain,hello',
  ]) {
    assert.throws(() => optionalTrimmedUrlEnvSchema.parse(invalid), `expected reject: ${invalid}`);
  }
});
