import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { afterEach, test } from 'node:test';

import express from 'express';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';

process.env.PRESSCART_API_URL ??= 'https://api.presscart.test';

const { buildServerCard, createServerCardHandler, SERVER_CARD_PATH_SUFFIX } = await import('./server-card.js');
const { PACKAGE_VERSION } = await import('./version.js');

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server =>
    new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))));
});

test('the card meets the v1 Server Card schema limits and names only identity and transport', () => {
  const card = buildServerCard(new URL('https://mcp.presscart.test/mcp'));
  assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
  assert.match(card.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.ok(card.description.length >= 1 && card.description.length <= 100);
  assert.ok(card.title.length <= 100);
  assert.equal(card.version, PACKAGE_VERSION);
  assert.deepEqual(card.remotes, [
    {
      type: 'streamable-http',
      url: 'https://mcp.presscart.test/mcp',
      supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    },
  ]);
  // Tools vary per user and are listed at runtime; a card never carries them.
  assert.equal('tools' in card, false);
});

test('the card handler supports RFC 9110 weak ETag comparison and advertises GET, HEAD, OPTIONS', async () => {
  const app = express();
  const handler = createServerCardHandler(new URL('https://mcp.presscart.test/mcp'));
  app.get(`/mcp${SERVER_CARD_PATH_SUFFIX}`, handler);
  app.options(`/mcp${SERVER_CARD_PATH_SUFFIX}`, handler);

  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp${SERVER_CARD_PATH_SUFFIX}`;

  const initial = await fetch(url);
  assert.equal(initial.status, 200);
  const etag = initial.headers.get('etag');
  assert.ok(etag);
  const allowMethods = initial.headers.get('access-control-allow-methods') ?? '';
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.ok(allowMethods.includes(method), `missing ${method} in ${allowMethods}`);
  }

  for (const ifNoneMatch of [etag, `W/${etag}`, `"other", W/${etag}`, '*']) {
    const response = await fetch(url, { headers: { 'if-none-match': ifNoneMatch } });
    assert.equal(response.status, 304, ifNoneMatch);
  }

  for (const ifNoneMatch of ['"different"', `w/${etag}`]) {
    const response = await fetch(url, { headers: { 'if-none-match': ifNoneMatch } });
    assert.equal(response.status, 200, ifNoneMatch);
  }
});
