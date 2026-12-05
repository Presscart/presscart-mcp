import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isLoopbackIpAddress,
  isNodeRequestSecure,
  isTrustedProxyPeer,
  parseTrustProxyPolicy,
  resolveNodeClientIp,
} from './node-proxy.js';

function makeRequest(headers: Record<string, string> = {}) {
  return new Request('http://mcp.presscart.test/oauth/token', { headers });
}

test('default disabled policy ignores spoofed forwarded headers from public and loopback peers', () => {
  for (const raw of [undefined, '', '   ', 'false', 'FALSE', '0']) {
    const policy = parseTrustProxyPolicy(raw);
    assert.equal(policy.mode, 'disabled', String(raw));

    const spoofed = makeRequest({
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '127.0.0.1, 1.2.3.4',
    });

    assert.equal(isTrustedProxyPeer('198.51.100.10', policy), false);
    assert.equal(isTrustedProxyPeer('127.0.0.1', policy), false);
    assert.equal(isTrustedProxyPeer('::ffff:127.0.0.1', policy), false);

    assert.equal(isNodeRequestSecure(spoofed, false, '198.51.100.10', policy), false);
    assert.equal(resolveNodeClientIp(spoofed, '198.51.100.10', policy), '198.51.100.10');

    // Loopback peer stays secure even if client spoofs X-Forwarded-Proto: http.
    const spoofedHttp = makeRequest({
      'x-forwarded-proto': 'http',
      'x-forwarded-for': '1.2.3.4',
    });
    assert.equal(isNodeRequestSecure(spoofedHttp, false, '127.0.0.1', policy), true);
    assert.equal(isNodeRequestSecure(spoofedHttp, false, '::1', policy), true);
    assert.equal(isNodeRequestSecure(spoofedHttp, false, '::ffff:127.0.0.1', policy), true);
    assert.equal(resolveNodeClientIp(spoofedHttp, '127.0.0.1', policy), '127.0.0.1');
    assert.equal(resolveNodeClientIp(spoofedHttp, '::ffff:127.0.0.1', policy), '127.0.0.1');

    // Real TLS socket is always secure even from a public peer.
    assert.equal(isNodeRequestSecure(makeRequest(), true, '198.51.100.10', policy), true);
  }
});

test('loopback policy trusts loopback and IPv4-mapped loopback peers, enforces rightmost X-Forwarded-Proto and X-Forwarded-For', () => {
  const policy = parseTrustProxyPolicy('loopback');
  assert.equal(policy.mode, 'loopback');

  for (const peer of ['127.0.0.1', '127.0.0.42', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isLoopbackIpAddress(peer), true, peer);
    assert.equal(isTrustedProxyPeer(peer, policy), true, peer);
  }

  // Untrusted public and private non-loopback peers are ignored.
  for (const untrustedPeer of ['198.51.100.10', '10.0.0.5', '192.168.1.1']) {
    assert.equal(isTrustedProxyPeer(untrustedPeer, policy), false, untrustedPeer);
    const spoofed = makeRequest({
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '127.0.0.1',
    });
    assert.equal(isNodeRequestSecure(spoofed, false, untrustedPeer, policy), false, untrustedPeer);
    assert.equal(resolveNodeClientIp(spoofed, untrustedPeer, policy), untrustedPeer, untrustedPeer);
  }

  // Appending proxy producing "https, http" MUST be rejected as insecure (rightmost hop is http).
  const downgraded = makeRequest({ 'x-forwarded-proto': 'https, http' });
  assert.equal(isNodeRequestSecure(downgraded, false, '127.0.0.1', policy), false);
  assert.equal(isNodeRequestSecure(downgraded, false, '::ffff:127.0.0.1', policy), false);

  // Appending proxy producing "http, https" MUST be accepted as secure.
  const upgraded = makeRequest({ 'x-forwarded-proto': 'http, https, ' });
  assert.equal(isNodeRequestSecure(upgraded, false, '127.0.0.1', policy), true);
  assert.equal(isNodeRequestSecure(upgraded, false, '::ffff:127.0.0.1', policy), true);

  // Rightmost non-empty X-Forwarded-For hop is returned for trusted peer.
  const forwarded = makeRequest({ 'x-forwarded-for': '9.9.9.9, 198.51.100.7, ' });
  assert.equal(resolveNodeClientIp(forwarded, '::ffff:127.0.0.1', policy), '198.51.100.7');

  // Direct loopback connection without X-Forwarded-Proto stays secure.
  assert.equal(isNodeRequestSecure(makeRequest(), false, '127.0.0.1', policy), true);
});

test('private policy trusts loopback, RFC1918, ULA, and link-local peers while rejecting public peers', () => {
  const policy = parseTrustProxyPolicy('private');
  assert.equal(policy.mode, 'private');

  for (const trusted of [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '10.0.0.1',
    '10.255.255.254',
    '::ffff:10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.255.254',
    '169.254.1.2',
    'fe80::1',
    'fe80::1%en0',
    'febf::1',
    'fc00::1',
    'fd12:3456:789a::1',
  ]) {
    assert.equal(isTrustedProxyPeer(trusted, policy), true, trusted);
  }

  for (const untrusted of [
    '11.0.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.167.1.1',
    '169.253.1.1',
    '198.51.100.1',
    '2001:db8::1',
    'fec0::1',
    'fe00::1',
    undefined,
    '',
  ]) {
    assert.equal(isTrustedProxyPeer(untrusted, policy), false, String(untrusted));
  }

  // Rightmost X-Forwarded-Proto governs security for private proxy peer.
  assert.equal(
    isNodeRequestSecure(makeRequest({ 'x-forwarded-proto': 'https, http' }), false, '10.0.0.5', policy),
    false,
  );
  assert.equal(
    isNodeRequestSecure(makeRequest({ 'x-forwarded-proto': 'http, https' }), false, '10.0.0.5', policy),
    true,
  );
  // Spoofed X-Forwarded-For: 127.0.0.1 NEVER makes a non-loopback socket peer loopback-secure.
  assert.equal(
    isNodeRequestSecure(makeRequest({ 'x-forwarded-for': '127.0.0.1' }), false, '10.0.0.5', policy),
    false,
  );
  assert.equal(
    resolveNodeClientIp(
      makeRequest({ 'x-forwarded-for': '9.9.9.9, 198.51.100.7' }),
      '10.0.0.5',
      policy,
    ),
    '198.51.100.7',
  );
});

test('explicit IP allowlist normalizes IPv4-mapped IPv6 and compressed IPv6 entries', () => {
  const policy = parseTrustProxyPolicy('10.0.0.10, ::ffff:192.0.2.5, 2001:0DB8::1');
  assert.equal(policy.mode, 'allowlist');

  assert.equal(isTrustedProxyPeer('10.0.0.10', policy), true);
  assert.equal(isTrustedProxyPeer('::ffff:10.0.0.10', policy), true);
  assert.equal(isTrustedProxyPeer('192.0.2.5', policy), true);
  assert.equal(isTrustedProxyPeer('::ffff:192.0.2.5', policy), true);
  assert.equal(isTrustedProxyPeer('2001:db8::1', policy), true);
  assert.equal(isTrustedProxyPeer('2001:0db8:0000:0000:0000:0000:0000:0001', policy), true);

  assert.equal(isTrustedProxyPeer('10.0.0.11', policy), false);
  assert.equal(isTrustedProxyPeer('127.0.0.1', policy), false);
  assert.equal(isTrustedProxyPeer('198.51.100.7', policy), false);

  assert.equal(
    isNodeRequestSecure(
      makeRequest({ 'x-forwarded-proto': 'https, http' }),
      false,
      '::ffff:192.0.2.5',
      policy,
    ),
    false,
  );
  assert.equal(
    isNodeRequestSecure(
      makeRequest({ 'x-forwarded-proto': 'http, https' }),
      false,
      '2001:db8::1',
      policy,
    ),
    true,
  );
  assert.equal(
    resolveNodeClientIp(
      makeRequest({ 'x-forwarded-for': '9.9.9.9, 198.51.100.7' }),
      '192.0.2.5',
      policy,
    ),
    '198.51.100.7',
  );
  assert.equal(
    resolveNodeClientIp(
      makeRequest({ 'x-forwarded-for': '9.9.9.9, 198.51.100.7' }),
      '10.0.0.11',
      policy,
    ),
    '10.0.0.11',
  );
});

test('parseTrustProxyPolicy rejects ambiguous or invalid values', () => {
  for (const invalid of ['true', '1', '*', 'all', 'not-an-ip', '10.0.0.0/8', ',', '10.0.0.1, , 10.0.0.2']) {
    assert.throws(() => parseTrustProxyPolicy(invalid), /Invalid MCP_TRUST_PROXY/, invalid);
  }
});

test('resolveNodeClientIp canonicalizes textual IPv6 variants to a single rate-limit key', () => {
  const loopbackPolicy = parseTrustProxyPolicy('loopback');
  const disabledPolicy = parseTrustProxyPolicy('false');
  const expectedCanonical = '2001:0db8:0000:0000:0000:0000:0000:0001';

  for (const variant of [
    '2001:0DB8:0:0:0:0:0:1',
    '2001:db8::1',
    '2001:0db8:0000:0000:0000:0000:0000:0001',
    '[2001:DB8::1]',
  ]) {
    assert.equal(
      resolveNodeClientIp(makeRequest({ 'x-forwarded-for': `9.9.9.9, ${variant}` }), '127.0.0.1', loopbackPolicy),
      expectedCanonical,
      `trusted x-forwarded-for variant ${variant}`,
    );
    assert.equal(
      resolveNodeClientIp(makeRequest(), variant, disabledPolicy),
      expectedCanonical,
      `direct remoteAddress variant ${variant}`,
    );
  }
});
