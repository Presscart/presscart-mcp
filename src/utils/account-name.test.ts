import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { fetchAccountName, readAccountNameFromTeams } = await import('./account-name.js');
const { createPresscartResponseCache } = await import('./ttl-cache.js');

function teamsWithMembership(membership: unknown) {
  return { records: [{ id: 'team-1', name: 'Acme Media', membership }] };
}

test('reads the first and last name from the caller membership only', () => {
  const name = readAccountNameFromTeams(
    teamsWithMembership({
      first_name: ' Grace ',
      last_name: 'Hopper',
      email: 'grace@example.com',
      phone: '+1-555-0100',
    })
  );

  assert.equal(name, 'Grace Hopper');
});

test('uses whichever name part is on file', () => {
  assert.equal(readAccountNameFromTeams(teamsWithMembership({ first_name: 'Grace', last_name: '' })), 'Grace');
  assert.equal(readAccountNameFromTeams(teamsWithMembership({ first_name: null, last_name: 'Hopper' })), 'Hopper');
});

test('returns null when the response carries no name', () => {
  for (const response of [
    teamsWithMembership({ first_name: '', last_name: '  ' }),
    teamsWithMembership({ first_name: 1, last_name: false }),
    teamsWithMembership(null),
    { records: [{ id: 'team-1' }] },
    { records: [] },
    { records: 'not-an-array' },
    null,
    'Grace Hopper',
  ]) {
    assert.equal(readAccountNameFromTeams(response), null, JSON.stringify(response));
  }
});

test('fetchAccountName caches successful lookups by oauth_grant_id and never caches errors', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let callCount = 0;
  let shouldFail = true;
  globalThis.fetch = (async (_input, init) => {
    callCount += 1;
    if (shouldFail) {
      return new Response(JSON.stringify({ message: 'err' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    const headers = init?.headers as Record<string, string>;
    const grantId = headers['x-presscart-oauth-grant-id'];
    return new Response(
      JSON.stringify(
        grantId === 'grant-a'
          ? teamsWithMembership({ first_name: 'Grace', last_name: 'Hopper' })
          : teamsWithMembership({ first_name: '', last_name: '' })
      ),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  const responseCache = createPresscartResponseCache();
  const grantA = { authInfo: { token: 't', extra: { source: 'mcp', oauth_grant_id: 'grant-a' } } };
  const grantB = { authInfo: { token: 't', extra: { source: 'mcp', oauth_grant_id: 'grant-b' } } };

  // Failure is not cached
  assert.equal(await fetchAccountName(grantA, { responseCache }), null);
  assert.equal(callCount, 1);

  shouldFail = false;
  assert.equal(await fetchAccountName(grantA, { responseCache }), 'Grace Hopper');
  assert.equal(callCount, 2);
  // Cached hit
  assert.equal(await fetchAccountName(grantA, { responseCache }), 'Grace Hopper');
  assert.equal(callCount, 2);

  // Distinct grant does not cross-contaminate and caches null result
  assert.equal(await fetchAccountName(grantB, { responseCache }), null);
  assert.equal(callCount, 3);
  assert.equal(await fetchAccountName(grantB, { responseCache }), null);
  assert.equal(callCount, 3);

  // Without responseCache, hits upstream every time
  assert.equal(await fetchAccountName(grantA, {}), 'Grace Hopper');
  assert.equal(callCount, 4);
});
