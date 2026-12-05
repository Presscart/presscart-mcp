import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.PRESSCART_API_URL = 'https://api.example.com';
delete process.env.MCP_DIRECTORY_PROFILES;
delete process.env.OPENAI_APPS_CHALLENGE_TOKEN;
delete process.env.POSTHOG_PROJECT_TOKEN;
delete process.env.POSTHOG_HOST;
delete process.env.POSTHOG_MCP_SERVER_BUILD;

const { booleanEnvSchema, env, optionalTrimmedEnvSchema, optionalTrimmedUrlEnvSchema } =
  await import('./env.js');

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
