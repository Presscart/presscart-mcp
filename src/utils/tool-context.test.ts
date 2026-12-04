import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PRESSCART_API_URL ??= 'https://api.presscart.test';

const {
  getCredentialCacheKey,
  requirePermission,
  requireTeamId,
  resolveProfileId,
} = await import('./tool-context.js');
const { BoundedTtlCache, createPresscartResponseCache } = await import('./ttl-cache.js');

test('leaves MCP sessions to upstream API authorization checks', () => {
  assert.doesNotThrow(() =>
    requirePermission(
      {
        authInfo: {
          token: 'mcp-access-token',
          extra: {
            source: 'mcp',
            oauth_grant_id: 'grant-1',
          },
        },
      },
      {},
      'orders.read'
    )
  );
});

test('leaves legacy API-token sessions to the upstream API authorization checks', () => {
  assert.doesNotThrow(() =>
    requirePermission(
      {
        authInfo: {
          token: 'legacy-api-token',
          extra: {
            source: 'api_token',
          },
        },
      },
      {},
      'orders.create'
    )
  );
});

test('resolves team_id from the bound session when present', () => {
  assert.equal(
    requireTeamId(
      {
        authInfo: {
          token: 'token',
          extra: {
            team_id: 'team-1',
          },
        },
      },
      {}
    ),
    'team-1'
  );
});

test('requires explicit profile_id for profile-scoped workflows', () => {
  assert.equal(
    resolveProfileId('8a42709c-dcdf-4a07-9d92-f3da9f82a902'),
    '8a42709c-dcdf-4a07-9d92-f3da9f82a902'
  );

  assert.throws(
    () => resolveProfileId(undefined),
    /profile_id is required\. Call list_teams, then list_profiles/
  );
});

test('BoundedTtlCache enforces TTL, refreshes order on set, and evicts oldest at capacity', () => {
  const cache = new BoundedTtlCache<string>(2, 100);
  cache.set('a', 'first', 1000);
  cache.set('b', 'second', 1010);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a', 1050), 'first');

  // Refresh 'a' so 'b' becomes oldest
  cache.set('a', 'first-updated', 1060);
  cache.set('c', 'third', 1070);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('b', 1070), undefined);
  assert.equal(cache.get('a', 1070), 'first-updated');
  assert.equal(cache.get('c', 1070), 'third');

  // Expiration via get and prune
  assert.equal(cache.get('a', 1160), undefined);
  assert.equal(cache.size, 1);
  assert.equal(cache.prune(1170), 1);
  assert.equal(cache.size, 0);

  // Custom TTL, delete, clear
  cache.set('d', 'short', 2000, 10);
  assert.equal(cache.get('d', 2009), 'short');
  assert.equal(cache.get('d', 2010), undefined);
  cache.set('e', 'val', 2000);
  assert.equal(cache.delete('e'), true);
  cache.set('f', 'val', 2000);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('createPresscartResponseCache creates isolated bounded caches with prune and clear', () => {
  const cache = createPresscartResponseCache();
  cache.accountName.set('grant-1', { name: 'Grace Hopper' }, 1000);
  cache.locations.set('k1', { countries: ['US'], states: ['NY'], cities: ['NYC'] }, 1000);
  cache.productTypes.set('k1', { records: [] }, 1000);

  assert.equal(cache.accountName.get('grant-1', 1000)?.name, 'Grace Hopper');
  assert.deepEqual(cache.locations.get('k1', 1000)?.countries, ['US']);
  assert.deepEqual(cache.productTypes.get('k1', 1000), { records: [] });

  cache.prune(1000 + 5 * 60 * 1000);
  assert.equal(cache.accountName.size, 0);
  assert.equal(cache.locations.size, 0);
  assert.equal(cache.productTypes.size, 0);

  cache.accountName.set('grant-2', { name: null }, 1000);
  cache.clear();
  assert.equal(cache.accountName.size, 0);
});

test('getCredentialCacheKey isolates distinct credentials without exposing raw tokens', () => {
  const tokenA = getCredentialCacheKey(
    { authInfo: { token: 't', extra: { presscart_api_token: 'pc_secret_a' } } },
    {}
  );
  const tokenB = getCredentialCacheKey(
    { authInfo: { token: 't', extra: { presscart_api_token: 'pc_secret_b' } } },
    {}
  );
  const grantA = getCredentialCacheKey(
    { authInfo: { token: 't', extra: { source: 'mcp', oauth_grant_id: 'grant-a' } } },
    {}
  );
  const grantB = getCredentialCacheKey(
    { authInfo: { token: 't', extra: { source: 'mcp', oauth_grant_id: 'grant-b' } } },
    {}
  );

  assert.ok(tokenA && tokenB && grantA && grantB);
  assert.equal(new Set([tokenA, tokenB, grantA, grantB]).size, 4);
  assert.equal(tokenA.includes('pc_secret_a'), false);
  assert.equal(grantA.includes('grant-a'), false);
  assert.equal(getCredentialCacheKey(undefined, {}), null);
});
