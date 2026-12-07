import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';

import { closeServer, listenOnLoopbackPort } from './http-app.fixtures.js';
import { startTestJwks, type TestJwks } from './oauth-jwks.fixtures.js';
import { createSupabaseJwkSet, SupabaseOAuthVerifier } from './supabase-oauth.js';

function isInvalidTokenError(pattern: RegExp) {
  return (error: unknown) =>
    error instanceof OAuthError &&
    error.code === OAuthErrorCode.InvalidToken &&
    pattern.test(error.message);
}

const canonical = new URL('https://mcp.presscart.com/mcp');
const legacy = new URL('https://mcp.presscart.com');
const openai = new URL('https://mcp.presscart.com/mcp/openai');
let jwks: TestJwks;
let issuer: URL;

before(async () => {
  jwks = await startTestJwks();
  issuer = new URL(jwks.issuer);
});

after(async () => jwks.close());

test('accepts the canonical audience and reports the canonical resource', async () => {
  const verifier = new SupabaseOAuthVerifier({ issuerUrl: issuer, audiences: [canonical], resource: canonical });
  const auth = await verifier.verifyAccessToken(await jwks.sign(canonical.href));
  assert.equal(auth.resource?.href, canonical.href);
});

test('accepts a configured legacy audience but still reports the canonical resource', async () => {
  const verifier = new SupabaseOAuthVerifier({ issuerUrl: issuer, audiences: [canonical, legacy], resource: canonical });
  const auth = await verifier.verifyAccessToken(await jwks.sign(legacy.href.replace(/\/$/, '')));
  assert.equal(auth.resource?.href, canonical.href);
});

test('rejects the legacy audience when compatibility is not configured', async () => {
  const verifier = new SupabaseOAuthVerifier({ issuerUrl: issuer, audiences: [canonical], resource: canonical });
  const signed = await jwks.sign(legacy.href.replace(/\/$/, ''));
  await assert.rejects(
    () => verifier.verifyAccessToken(signed),
    isInvalidTokenError(/Invalid or expired token/),
  );
});

test('a directory verifier accepts only its own audience', async () => {
  const verifier = new SupabaseOAuthVerifier({ issuerUrl: issuer, audiences: [openai], resource: openai });
  assert.equal((await verifier.verifyAccessToken(await jwks.sign(openai.href))).resource?.href, openai.href);
  for (const audience of [canonical.href, legacy.href.replace(/\/$/, '')]) {
    const signed = await jwks.sign(audience);
    await assert.rejects(
      () => verifier.verifyAccessToken(signed),
      isInvalidTokenError(/Invalid or expired token/),
      audience,
    );
  }
});

test('the canonical verifier rejects a directory-audience token', async () => {
  const verifier = new SupabaseOAuthVerifier({ issuerUrl: issuer, audiences: [canonical], resource: canonical });
  const directoryToken = await jwks.sign(openai.href);
  await assert.rejects(
    () => verifier.verifyAccessToken(directoryToken),
    isInvalidTokenError(/Invalid or expired token/),
  );
});

test('rejects non-expiring JWTs and unapproved signing algorithms', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'local-key', alg: 'ES256', use: 'sig' };
  const server = createServer((req, res) => {
    if (req.url !== '/.well-known/jwks.json') {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  const localIssuer = new URL(`http://127.0.0.1:${await listenOnLoopbackPort(server)}`);
  try {
    const verifier = new SupabaseOAuthVerifier({
      issuerUrl: localIssuer,
      audiences: [canonical],
      resource: canonical,
    });

    const nonExpiringToken = await new SignJWT({
      client_id: 'client-1',
      grant_id: '22222222-2222-2222-2222-222222222222',
    })
      .setProtectedHeader({ alg: 'ES256', kid: 'local-key' })
      .setIssuer(localIssuer.href.replace(/\/$/, ''))
      .setSubject('11111111-1111-1111-1111-111111111111')
      .setAudience(canonical.href)
      .sign(privateKey);

    await assert.rejects(
      () => verifier.verifyAccessToken(nonExpiringToken),
      isInvalidTokenError(/Invalid token claims/),
    );

    const hs256Token = await new SignJWT({
      client_id: 'client-1',
      grant_id: '22222222-2222-2222-2222-222222222222',
    })
      .setProtectedHeader({ alg: 'HS256', kid: 'local-key' })
      .setIssuer(localIssuer.href.replace(/\/$/, ''))
      .setSubject('11111111-1111-1111-1111-111111111111')
      .setAudience(canonical.href)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('symmetric-secret-must-be-rejected'));

    await assert.rejects(
      () => verifier.verifyAccessToken(hs256Token),
      isInvalidTokenError(/Invalid or expired token/),
    );
  } finally {
    await closeServer(server);
  }
});

test('caches verified tokens within TTL, strictly enforces exp, and shares one JWKS across verifiers', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'shared-key', alg: 'ES256', use: 'sig' };
  let jwksRequests = 0;
  const server = createServer((req, res) => {
    if (req.url !== '/.well-known/jwks.json') {
      res.writeHead(404).end();
      return;
    }
    jwksRequests += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  const localIssuer = new URL(`http://127.0.0.1:${await listenOnLoopbackPort(server)}`);
  const issuerString = localIssuer.href.replace(/\/$/, '');

  try {
    let nowMs = Math.floor(Date.now() / 1_000) * 1_000;
    const sharedJwks = createSupabaseJwkSet(localIssuer);
    const canonicalVerifier = new SupabaseOAuthVerifier({
      issuerUrl: localIssuer,
      audiences: [canonical],
      resource: canonical,
      jwks: sharedJwks,
      now: () => nowMs,
    });
    const openaiVerifier = new SupabaseOAuthVerifier({
      issuerUrl: localIssuer,
      audiences: [openai],
      resource: openai,
      jwks: sharedJwks,
      now: () => nowMs,
    });

    const signAt = (aud: string, expOffsetSeconds: number) =>
      new SignJWT({
        client_id: 'client-1',
        grant_id: '22222222-2222-2222-2222-222222222222',
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'shared-key' })
        .setIssuer(issuerString)
        .setSubject('11111111-1111-1111-1111-111111111111')
        .setAudience(aud)
        .setExpirationTime(Math.floor(nowMs / 1_000) + expOffsetSeconds)
        .sign(privateKey);

    const shortLivedCanonical = await signAt(canonical.href, 5);
    const openaiToken = await signAt(openai.href, 60);

    // First verification fetches JWKS once and populates canonicalVerifier's cache.
    const first = await canonicalVerifier.verifyAccessToken(shortLivedCanonical);
    const second = await canonicalVerifier.verifyAccessToken(shortLivedCanonical);
    assert.equal(first, second);
    assert.equal(jwksRequests, 1);

    // Directory verifier shares the same JWKS (no second fetch) and still rejects canonical token.
    const openaiAuth = await openaiVerifier.verifyAccessToken(openaiToken);
    assert.equal(openaiAuth.resource?.href, openai.href);
    assert.equal(jwksRequests, 1);
    await assert.rejects(
      () => openaiVerifier.verifyAccessToken(shortLivedCanonical),
      isInvalidTokenError(/Invalid or expired token/),
    );

    // Advancing clock past exp (5s < 15s cache max) must NOT serve a stale cached entry.
    nowMs += 5_000;
    await assert.rejects(
      () => canonicalVerifier.verifyAccessToken(shortLivedCanonical),
      isInvalidTokenError(/Invalid or expired token/),
    );
  } finally {
    await closeServer(server);
  }
});

test('extracts boolean has_publisher_team claim into auth.extra and omits non-boolean or missing values', async () => {
  const verifier = new SupabaseOAuthVerifier({
    issuerUrl: issuer,
    audiences: [canonical],
    resource: canonical,
  });

  const trueAuth = await verifier.verifyAccessToken(
    await jwks.sign(canonical.href, { has_publisher_team: true }),
  );
  assert.equal(trueAuth.extra?.has_publisher_team, true);

  const falseAuth = await verifier.verifyAccessToken(
    await jwks.sign(canonical.href, { has_publisher_team: false }),
  );
  assert.equal(falseAuth.extra?.has_publisher_team, false);

  const omittedAuth = await verifier.verifyAccessToken(await jwks.sign(canonical.href));
  assert.equal(omittedAuth.extra?.has_publisher_team, undefined);

  for (const nonBoolean of ['true', 'false', 1, 0, null]) {
    const auth = await verifier.verifyAccessToken(
      await jwks.sign(canonical.href, { has_publisher_team: nonBoolean }),
    );
    assert.equal(
      auth.extra?.has_publisher_team,
      undefined,
      `non-boolean ${JSON.stringify(nonBoolean)} should resolve to undefined`,
    );
  }
});

test('ignores user_metadata.has_publisher_team when top-level has_publisher_team claim is absent', async () => {
  const verifier = new SupabaseOAuthVerifier({
    issuerUrl: issuer,
    audiences: [canonical],
    resource: canonical,
  });

  const auth = await verifier.verifyAccessToken(
    await jwks.sign(canonical.href, { user_metadata: { has_publisher_team: true } }),
  );
  assert.equal(auth.extra?.has_publisher_team, undefined);
});
