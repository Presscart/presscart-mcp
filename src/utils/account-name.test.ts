import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { fetchAccountName, readAccountNameFromTeams } = await import('./account-name.js');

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

test('fetchAccountName revalidates against the Presscart API on every call', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let callCount = 0;
  let revoked = false;
  globalThis.fetch = (async () => {
    callCount += 1;
    if (revoked) {
      return new Response(JSON.stringify({ message: 'Unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify(teamsWithMembership({ first_name: 'Grace', last_name: 'Hopper' })),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  const grantA = { authInfo: { token: 't', extra: { source: 'mcp', oauth_grant_id: 'grant-a' } } };

  assert.equal(await fetchAccountName(grantA, {}), 'Grace Hopper');
  assert.equal(callCount, 1);

  assert.equal(await fetchAccountName(grantA, {}), 'Grace Hopper');
  assert.equal(callCount, 2);

  revoked = true;
  assert.equal(await fetchAccountName(grantA, {}), null);
  assert.equal(callCount, 3);
});
