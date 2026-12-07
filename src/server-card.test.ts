import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';

import {
  MODERN_PROTOCOL_VERSION,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_PATH_SUFFIX,
  SERVER_CARD_PROTOCOL_VERSIONS,
  SERVER_CARD_WELL_KNOWN_PATH,
  buildServerCard,
  createServerCardHandler,
} from './server-card.js';
import { PACKAGE_VERSION } from './version.js';

test('the card meets the v1 Server Card schema limits, includes 2026-07-28, and names only identity and transport', () => {
  const card = buildServerCard(new URL('https://mcp.presscart.test/mcp'));
  assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
  assert.match(card.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.ok(card.description.length >= 1 && card.description.length <= 100);
  assert.ok(card.title.length <= 100);
  assert.equal(card.version, PACKAGE_VERSION);
  assert.equal(SERVER_CARD_PATH_SUFFIX, '/server-card');
  assert.equal(SERVER_CARD_WELL_KNOWN_PATH, '/.well-known/mcp/server-card.json');
  assert.ok(card.remotes[0]?.supportedProtocolVersions.includes(MODERN_PROTOCOL_VERSION));
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    assert.ok(card.remotes[0]?.supportedProtocolVersions.includes(version), version);
  }
  assert.deepEqual(card.remotes, [
    {
      type: 'streamable-http',
      url: 'https://mcp.presscart.test/mcp',
      supportedProtocolVersions: [...SERVER_CARD_PROTOCOL_VERSIONS],
    },
  ]);
  // Tools vary per user and are listed at runtime; a card never carries them.
  assert.equal('tools' in card, false);
});

test('the card handler supports GET, HEAD, OPTIONS, 405, and RFC 9110 weak/strong ETag comparison', async () => {
  const handler = createServerCardHandler(new URL('https://mcp.presscart.test/mcp'));
  const url = `https://mcp.presscart.test/mcp${SERVER_CARD_PATH_SUFFIX}`;

  const initial = await handler(new Request(url, { method: 'GET' }));
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('content-type'), SERVER_CARD_MEDIA_TYPE);
  assert.equal(initial.headers.get('access-control-allow-origin'), '*');
  assert.equal(initial.headers.get('access-control-expose-headers'), 'ETag');
  assert.equal(initial.headers.get('cache-control'), 'public, max-age=3600');
  const etag = initial.headers.get('etag');
  assert.ok(etag);
  assert.match(etag, /^"[A-Za-z0-9_-]{27}"$/);
  const allowMethods = initial.headers.get('access-control-allow-methods') ?? '';
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.ok(allowMethods.includes(method), `missing ${method} in ${allowMethods}`);
  }
  const initialBody = await initial.text();
  assert.equal((JSON.parse(initialBody) as { name: string }).name, 'com.presscart/presscart');

  const head = await handler(new Request(url, { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), SERVER_CARD_MEDIA_TYPE);
  assert.equal(head.headers.get('etag'), etag);
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(initialBody, 'utf8')));
  assert.equal(await head.text(), '');

  const preflight = await handler(new Request(url, { method: 'OPTIONS' }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, If-None-Match');

  for (const ifNoneMatch of [etag, `W/${etag}`, `"other", W/${etag}`, '*']) {
    const response = await handler(new Request(url, { headers: { 'if-none-match': ifNoneMatch } }));
    assert.equal(response.status, 304, ifNoneMatch);
    assert.equal(response.headers.get('etag'), etag);
  }

  for (const ifNoneMatch of ['"different"', `w/${etag}`]) {
    const response = await handler(new Request(url, { headers: { 'if-none-match': ifNoneMatch } }));
    assert.equal(response.status, 200, ifNoneMatch);
  }

  for (const method of ['POST', 'PUT', 'DELETE']) {
    const response = await handler(new Request(url, { method }));
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET, HEAD, OPTIONS');
  }
});
