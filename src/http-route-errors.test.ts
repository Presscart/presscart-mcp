import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AuthInfo } from '@modelcontextprotocol/server';

import { PresscartApiError } from './api.js';
import {
  HttpError,
  createHttpRouteErrorHandler,
} from './http-route-errors.js';
import { OAuthSessionAuthError, validateOAuthSessionAuth } from './oauth-http.js';

const sessionMismatchMessage =
  'Authorization token does not match the OAuth grant bound to the active MCP session.';

function authInfo(overrides: Partial<AuthInfo> = {}): AuthInfo {
  return {
    token: 'access-current',
    clientId: 'client-1',
    scopes: ['profile'],
    expiresAt: Math.floor(Date.now() / 1000) + 3_600,
    extra: {
      sub: 'user-1',
      oauth_grant_id: 'grant-1',
    },
    ...overrides,
  };
}

function runThroughHandler(errorFactory: () => unknown) {
  const logged: Array<{
    request: Request;
    statusCode: number;
    error: unknown;
  }> = [];
  const handleError = createHttpRouteErrorHandler({
    resourceMetadataUrl: 'https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp',
    logRouteError(request, statusCode, error) {
      logged.push({ request, statusCode, error });
    },
  });

  const request = new Request('https://mcp.presscart.com/mcp', { method: 'GET' });
  let errorToHandle: unknown;
  try {
    errorToHandle = errorFactory();
  } catch (thrown) {
    errorToHandle = thrown;
  }

  const response = handleError(request, errorToHandle);
  return { response, logged };
}

test('production handler exposes OAuth session mismatches as JSON-RPC 401 responses', async () => {
  const previous = authInfo();
  const next = authInfo({
    token: 'access-rotated',
    extra: { sub: 'user-1', oauth_grant_id: 'grant-2' },
  });
  const { response, logged } = runThroughHandler(() => {
    validateOAuthSessionAuth(previous, next);
  });

  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get('www-authenticate'),
    `Bearer error="invalid_token", error_description="${sessionMismatchMessage}", resource_metadata="https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp"`,
  );
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: { code: -32000, message: sessionMismatchMessage },
    id: null,
  });
  assert.equal(logged.length, 1);
  assert.equal(logged[0]?.request.method, 'GET');
  assert.equal(new URL(logged[0]?.request.url ?? '').pathname, '/mcp');
  assert.equal(logged[0]?.statusCode, 401);
  assert.equal(logged[0]?.error instanceof Error, true);
});

test('production handler preserves intentional HttpError status and message', async () => {
  const { response } = runThroughHandler(
    () => new HttpError(400, 'Public request error'),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Public request error' },
    id: null,
  });
});

test('production handler maps Presscart authorization errors to safe 401 responses', async () => {
  const { response } = runThroughHandler(
    () => new PresscartApiError('upstream details', 403, { secret: 'must-not-escape' }),
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Unauthorized' },
    id: null,
  });
});

test('production handler hides unrelated internal error messages', async () => {
  const { response } = runThroughHandler(
    () => new Error('database password must-not-escape'),
  );

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Internal server error' },
    id: null,
  });
});

test('production handler explains a request body over the size limit', async () => {
  const { response } = runThroughHandler(() =>
    Object.assign(new Error('request entity too large'), {
      type: 'entity.too.large',
      status: 413,
      statusCode: 413,
    }),
  );

  assert.equal(response.status, 413);
  const body = (await response.json()) as { error: { message: string } };
  assert.match(body.error.message, /100 KB/);
  assert.match(body.error.message, /dashboard/);
});

test('production handler maps malformed JSON body errors to HTTP 400 JSON-RPC -32700', async () => {
  for (const factory of [
    () =>
      Object.assign(new SyntaxError('Unexpected end of JSON input'), {
        type: 'entity.parse.failed',
        status: 400,
      }),
    () => Object.assign(new SyntaxError('Bad token'), { status: 400 }),
  ]) {
    const { response } = runThroughHandler(factory);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Invalid JSON request body' },
      id: null,
    });
  }
});

test('production handler escapes quotes/backslashes and strips CR/LF in WWW-Authenticate parameters', () => {
  const handleError = createHttpRouteErrorHandler({
    resourceMetadataUrl: 'https://mcp.presscart.com/.well-known/"meta"\r\n',
    logRouteError() {
      // No-op for test.
    },
  });

  const response = handleError(
    new Request('https://mcp.presscart.com/mcp'),
    new OAuthSessionAuthError('bad "quote" \\slash\r\ninjected'),
  );
  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get('www-authenticate'),
    'Bearer error="invalid_token", error_description="bad \\"quote\\" \\\\slashinjected", resource_metadata="https://mcp.presscart.com/.well-known/\\"meta\\""',
  );
});
