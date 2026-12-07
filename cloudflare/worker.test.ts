import assert from 'node:assert/strict';
import test from 'node:test';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { createHttpApp } from '../src/http-app.js';
import {
  computeEnvFingerprint,
  createWorkerRuntime,
  isWorkerRequestSecure,
  resolveWorkerClientIp,
  type WorkerEnvironment,
  type WorkerExecutionContext,
  type WorkerRateLimitBinding,
} from './runtime.js';

function createAllowAllLimiter(calls?: Array<{ key: string }>): WorkerRateLimitBinding {
  return {
    async limit(options) {
      calls?.push(options);
      return { success: true };
    },
  };
}

function createBaseOAuthEnv(
  overrides: Record<string, unknown> = {},
): WorkerEnvironment & Record<string, unknown> {
  return {
    MCP_ALLOWED_HOSTS: 'mcp.presscart.com',
    MCP_DIRECTORY_PROFILES: 'openai',
    MCP_HOST: '0.0.0.0',
    MCP_INTERNAL_AUTH_TOKEN: 'internal-token-placeholder',
    MCP_OAUTH_AUDIENCE: 'https://mcp.presscart.com/mcp',
    MCP_OAUTH_ENABLED: 'true',
    MCP_OAUTH_ISSUER_URL: 'https://issuer.presscart.test/auth/v1',
    MCP_OAUTH_TRANSLATOR_ENABLED: 'true',
    MCP_OAUTH_UPSTREAM_TIMEOUT_MS: '10000',
    MCP_SERVER_URL: 'https://mcp.presscart.com/mcp',
    PRESSCART_API_URL: 'https://api.presscart.test',
    OAUTH_AUTHORIZE_LIMITER: createAllowAllLimiter(),
    OAUTH_REGISTER_LIMITER: createAllowAllLimiter(),
    OAUTH_TOKEN_LIMITER: createAllowAllLimiter(),
    ...overrides,
  };
}

function createExecutionContext(): {
  context: WorkerExecutionContext;
  waitUntilPromises: Promise<unknown>[];
} {
  const waitUntilPromises: Promise<unknown>[] = [];
  return {
    waitUntilPromises,
    context: {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
      passThroughOnException() {},
    },
  };
}

test('fails closed when any Workers OAuth rate-limit binding is missing with OAuth translator enabled', async () => {
  for (const bindingName of [
    'OAUTH_AUTHORIZE_LIMITER',
    'OAUTH_REGISTER_LIMITER',
    'OAUTH_TOKEN_LIMITER',
  ] as const) {
    const runtime = createWorkerRuntime();
    const env = createBaseOAuthEnv({ [bindingName]: undefined });
    const { context } = createExecutionContext();

    await assert.rejects(
      () =>
        runtime.fetch(
          new Request('https://mcp.presscart.com/health', {
            headers: { host: 'mcp.presscart.com' },
          }),
          env,
          context,
        ),
      new RegExp(`Missing required Cloudflare Workers OAuth rate-limit binding\\(s\\): .*${bindingName}`),
    );
  }
});

test('does not require Workers OAuth rate-limit bindings when OAuth translator is disabled', async () => {
  const runtime = createWorkerRuntime();
  const env = createBaseOAuthEnv({
    MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
    OAUTH_AUTHORIZE_LIMITER: undefined,
    OAUTH_REGISTER_LIMITER: undefined,
    OAUTH_TOKEN_LIMITER: undefined,
  });
  const { context } = createExecutionContext();

  const response = await runtime.fetch(
    new Request('https://mcp.presscart.com/health', {
      headers: { host: 'mcp.presscart.com' },
    }),
    env,
    context,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test('rate-limit denial returns 429 temporarily_unavailable with Retry-After: 60, no-store, Pragma, and CORS expose headers', async () => {
  const seenKeys: Array<{ key: string }> = [];
  const runtime = createWorkerRuntime();
  const env = createBaseOAuthEnv({
    OAUTH_TOKEN_LIMITER: {
      async limit(options: { key: string }) {
        seenKeys.push(options);
        return { success: false };
      },
    },
  });
  const { context } = createExecutionContext();

  const response = await runtime.fetch(
    new Request('https://mcp.presscart.com/oauth/token', {
      method: 'POST',
      headers: {
        host: 'mcp.presscart.com',
        'content-type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '203.0.113.42',
        'x-forwarded-for': '198.51.100.7',
      },
      body: 'grant_type=refresh_token&refresh_token=rt_123',
    }),
    env,
    context,
  );

  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('pragma'), 'no-cache');
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    'WWW-Authenticate, Retry-After',
  );
  assert.deepEqual(await response.json(), {
    error: 'temporarily_unavailable',
    error_description: 'request rate limit exceeded',
  });
  assert.deepEqual(seenKeys, [{ key: '203.0.113.42' }]);
});

test('missing CF-Connecting-IP buckets under "unknown" and ignores X-Forwarded-For', async () => {
  const seenKeys: Array<{ key: string }> = [];
  const runtime = createWorkerRuntime();
  const env = createBaseOAuthEnv({
    OAUTH_REGISTER_LIMITER: {
      async limit(options: { key: string }) {
        seenKeys.push(options);
        return { success: false };
      },
    },
  });
  const { context } = createExecutionContext();

  const response = await runtime.fetch(
    new Request('https://mcp.presscart.com/oauth/register', {
      method: 'POST',
      headers: {
        host: 'mcp.presscart.com',
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.7',
      },
      body: JSON.stringify({ client_name: 'Test Client', redirect_uris: ['https://client.example/cb'] }),
    }),
    env,
    context,
  );

  assert.equal(response.status, 429);
  assert.deepEqual(seenKeys, [{ key: 'unknown' }]);
});

test('rate-limit binding throw fails closed with 503 temporarily_unavailable', async () => {
  const runtime = createWorkerRuntime();
  const env = createBaseOAuthEnv({
    OAUTH_TOKEN_LIMITER: {
      async limit() {
        throw new Error('rate limit backend unavailable');
      },
    },
  });
  const { context } = createExecutionContext();

  const response = await runtime.fetch(
    new Request('https://mcp.presscart.com/oauth/token', {
      method: 'POST',
      headers: {
        host: 'mcp.presscart.com',
        'content-type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '203.0.113.99',
      },
      body: 'grant_type=refresh_token&refresh_token=rt_123',
    }),
    env,
    context,
  );

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('pragma'), 'no-cache');
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    'WWW-Authenticate, Retry-After',
  );
  assert.deepEqual(await response.json(), {
    error: 'temporarily_unavailable',
    error_description: 'rate limiter unavailable',
  });
});

test('isWorkerRequestSecure trusts only HTTPS and loopback HTTP, never spoofed x-forwarded-proto', () => {
  assert.equal(isWorkerRequestSecure(new Request('https://mcp.presscart.com/oauth/token')), true);
  assert.equal(isWorkerRequestSecure(new Request('http://127.0.0.1:8787/oauth/token')), true);
  assert.equal(isWorkerRequestSecure(new Request('http://localhost:8787/oauth/token')), true);
  assert.equal(isWorkerRequestSecure(new Request('http://[::1]:8787/oauth/token')), true);
  assert.equal(
    isWorkerRequestSecure(
      new Request('http://mcp.presscart.com/oauth/token', {
        headers: { 'x-forwarded-proto': 'https' },
      }),
    ),
    false,
  );
  assert.equal(
    resolveWorkerClientIp(
      new Request('https://mcp.presscart.com/oauth/token', {
        headers: { 'x-forwarded-for': '203.0.113.10' },
      }),
    ),
    undefined,
  );
  assert.equal(
    resolveWorkerClientIp(
      new Request('https://mcp.presscart.com/oauth/token', {
        headers: { 'cf-connecting-ip': ' 203.0.113.10 ' },
      }),
    ),
    '203.0.113.10',
  );
});

test('isolate runtime cache reuses built app for identical env strings regardless of key order and rebuilds on change', async () => {
  let buildCount = 0;
  const runtime = createWorkerRuntime({
    createApp(config) {
      buildCount += 1;
      return createHttpApp(config);
    },
  });

  const envA = createBaseOAuthEnv();
  const envASameDifferentOrder: WorkerEnvironment & Record<string, unknown> = {
    PRESSCART_API_URL: envA.PRESSCART_API_URL,
    MCP_SERVER_URL: envA.MCP_SERVER_URL,
    MCP_OAUTH_UPSTREAM_TIMEOUT_MS: envA.MCP_OAUTH_UPSTREAM_TIMEOUT_MS,
    MCP_OAUTH_TRANSLATOR_ENABLED: envA.MCP_OAUTH_TRANSLATOR_ENABLED,
    MCP_OAUTH_ISSUER_URL: envA.MCP_OAUTH_ISSUER_URL,
    MCP_OAUTH_ENABLED: envA.MCP_OAUTH_ENABLED,
    MCP_OAUTH_AUDIENCE: envA.MCP_OAUTH_AUDIENCE,
    MCP_INTERNAL_AUTH_TOKEN: envA.MCP_INTERNAL_AUTH_TOKEN,
    MCP_HOST: envA.MCP_HOST,
    MCP_DIRECTORY_PROFILES: envA.MCP_DIRECTORY_PROFILES,
    MCP_ALLOWED_HOSTS: envA.MCP_ALLOWED_HOSTS,
    OAUTH_AUTHORIZE_LIMITER: createAllowAllLimiter(),
    OAUTH_REGISTER_LIMITER: createAllowAllLimiter(),
    OAUTH_TOKEN_LIMITER: createAllowAllLimiter(),
  };

  assert.equal(
    computeEnvFingerprint({ b: '2', a: '1' }),
    computeEnvFingerprint({ a: '1', b: '2' }),
  );

  const ctx1 = createExecutionContext();
  const res1 = await runtime.fetch(
    new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
    envA,
    ctx1.context,
  );
  assert.equal(res1.status, 200);
  assert.equal(buildCount, 1);

  const ctx2 = createExecutionContext();
  const res2 = await runtime.fetch(
    new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
    envASameDifferentOrder,
    ctx2.context,
  );
  assert.equal(res2.status, 200);
  assert.equal(buildCount, 1);

  const envB = createBaseOAuthEnv({ OPENAI_APPS_CHALLENGE_TOKEN: 'challenge-token-123' });
  const ctx3 = createExecutionContext();
  const res3 = await runtime.fetch(
    new Request('https://mcp.presscart.com/.well-known/openai-apps-challenge', {
      headers: { host: 'mcp.presscart.com' },
    }),
    envB,
    ctx3.context,
  );
  assert.equal(res3.status, 200);
  assert.equal(await res3.text(), 'challenge-token-123');
  assert.equal(buildCount, 2);
});

test('scheduled no-op resolves cleanly without invoking MCP_CONTAINER', () => {
  const runtime = createWorkerRuntime();
  let containerInvoked = false;
  const env = createBaseOAuthEnv({
    MCP_CONTAINER: {
      getByName() {
        containerInvoked = true;
        throw new Error('MCP_CONTAINER must not be invoked by Stage 1 scheduled no-op');
      },
    },
  });
  const { context, waitUntilPromises } = createExecutionContext();

  assert.doesNotThrow(() => {
    runtime.scheduled({ scheduledTime: Date.now(), cron: '*/30 * * * *' }, env, context);
  });
  assert.equal(containerInvoked, false);
  assert.equal(waitUntilPromises.length, 0);
});

test('binds context.waitUntil per request even when reusing the cached isolate app', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === 'https://posthog.presscart.test') {
      return new Response(JSON.stringify({ status: 1, results: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.origin === 'https://api.presscart.test' && url.pathname === '/auth/token') {
      return new Response(
        JSON.stringify({
          source: 'api_token',
          team_id: '11111111-1111-4111-8111-111111111111',
          token_type: 'api_token',
          scopes: ['teams.lists'],
          pro_pricing_enabled: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.origin === 'https://api.presscart.test' && url.pathname === '/teams') {
      return new Response(
        JSON.stringify({
          records: [{ id: '11111111-1111-4111-8111-111111111111', slug: 'acme', name: 'Acme' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  };

  try {
    let buildCount = 0;
    const runtime = createWorkerRuntime({
      createApp(config) {
        buildCount += 1;
        return createHttpApp(config);
      },
    });
    const env = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      POSTHOG_KEY: 'phc_worker_unit_test_key',
      POSTHOG_HOST: 'https://posthog.presscart.test',
    });

    const sendToolCall = async (ctx: WorkerExecutionContext) => {
      const response = await runtime.fetch(
        new Request('https://mcp.presscart.com/mcp', {
          method: 'POST',
          headers: {
            host: 'mcp.presscart.com',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'x-presscart-api-token': 'pc_test_token',
            'mcp-protocol-version': '2025-11-25',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'list_teams', arguments: {} },
          }),
        }),
        env,
        ctx,
      );
      assert.equal(response.status, 200);
      await response.text();
    };

    const ctx1 = createExecutionContext();
    await sendToolCall(ctx1.context);
    await Promise.all(ctx1.waitUntilPromises);
    assert.equal(ctx1.waitUntilPromises.length, 1);

    const ctx2 = createExecutionContext();
    await sendToolCall(ctx2.context);
    await Promise.all(ctx2.waitUntilPromises);
    assert.equal(buildCount, 1);
    assert.equal(ctx1.waitUntilPromises.length, 1, 'request 2 must not schedule work on request 1 ctx');
    assert.equal(ctx2.waitUntilPromises.length, 1, 'request 2 must schedule work on its own ctx');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('binds OAuth rate-limit bindings per Request via WeakMap without cross-request overwrite races', async () => {
  let resolveReq1Paused!: () => void;
  const req1Paused = new Promise<void>(resolve => {
    resolveReq1Paused = resolve;
  });
  let releaseReq1!: () => void;
  const req1Gate = new Promise<void>(resolve => {
    releaseReq1 = resolve;
  });

  let fetchNumber = 0;
  const runtime = createWorkerRuntime({
    createApp(config) {
      const inner = createHttpApp(config);
      const originalAppFetch = inner.app.fetch.bind(inner.app);
      inner.app.fetch = (async (request, env, executionCtx) => {
        fetchNumber += 1;
        if (fetchNumber === 1) {
          resolveReq1Paused();
          await req1Gate;
        }
        return originalAppFetch(request, env, executionCtx);
      }) as typeof inner.app.fetch;
      return inner;
    },
  });

  const limiter1Keys: string[] = [];
  const limiter2Keys: string[] = [];
  const env1 = createBaseOAuthEnv({
    OAUTH_TOKEN_LIMITER: {
      async limit(options: { key: string }) {
        limiter1Keys.push(options.key);
        return { success: false };
      },
    },
  });
  const env2 = createBaseOAuthEnv({
    OAUTH_TOKEN_LIMITER: {
      async limit(options: { key: string }) {
        limiter2Keys.push(options.key);
        return { success: false };
      },
    },
  });

  const makeTokenReq = (ip: string) =>
    new Request('https://mcp.presscart.com/oauth/token', {
      method: 'POST',
      headers: {
        host: 'mcp.presscart.com',
        'content-type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': ip,
      },
      body: 'grant_type=refresh_token&refresh_token=rt_123',
    });

  const req1Promise = runtime.fetch(makeTokenReq('203.0.113.1'), env1, createExecutionContext().context);
  await req1Paused;

  const res2 = await runtime.fetch(makeTokenReq('203.0.113.2'), env2, createExecutionContext().context);
  assert.equal(res2.status, 429);

  releaseReq1();
  const res1 = await req1Promise;
  assert.equal(res1.status, 429);

  assert.deepEqual(limiter1Keys, ['203.0.113.1']);
  assert.deepEqual(limiter2Keys, ['203.0.113.2']);
});

function createCloseTrackingWorkerRuntime(
  decorateApp?: (inner: ReturnType<typeof createHttpApp>, id: number) => void,
  onClose?: (id: number) => void,
) {
  const closedApps: number[] = [];
  let appIndex = 0;
  const runtime = createWorkerRuntime({
    createApp(config) {
      appIndex += 1;
      const id = appIndex;
      const inner = createHttpApp(config);
      decorateApp?.(inner, id);
      const originalClose = inner.close.bind(inner);
      return {
        ...inner,
        async close() {
          closedApps.push(id);
          onClose?.(id);
          return originalClose();
        },
      };
    },
  });
  return { runtime, closedApps };
}

function installGatedTeamsFetchMock(): {
  upstreamEntered: Promise<void>;
  releaseUpstream: () => void;
  restore: () => void;
} {
  let signalUpstreamEntered!: () => void;
  const upstreamEntered = new Promise<void>(resolve => {
    signalUpstreamEntered = resolve;
  });
  let releaseUpstream!: () => void;
  const upstreamGate = new Promise<void>(resolve => {
    releaseUpstream = resolve;
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === 'https://api.presscart.test' && url.pathname === '/auth/token') {
      return new Response(
        JSON.stringify({
          source: 'api_token',
          team_id: '11111111-1111-4111-8111-111111111111',
          token_type: 'api_token',
          scopes: ['teams.lists'],
          pro_pricing_enabled: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.origin === 'https://api.presscart.test' && url.pathname === '/teams') {
      signalUpstreamEntered();
      await upstreamGate;
      return new Response(
        JSON.stringify({
          records: [{ id: '11111111-1111-4111-8111-111111111111', slug: 'acme', name: 'Acme' }],
          total_records: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  };

  return {
    upstreamEntered,
    releaseUpstream,
    restore() {
      releaseUpstream();
      globalThis.fetch = originalFetch;
    },
  };
}

function parseFirstSseJsonMessage(sseText: string): unknown {
  const dataLines = sseText
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => line.slice('data: '.length));
  const first = dataLines[0];
  assert.ok(first !== undefined && first.length > 0, `expected SSE data frame, got: ${JSON.stringify(sseText)}`);
  return JSON.parse(first) as unknown;
}

test('closes the previous cached HttpApp when env fingerprint changes and runtime rebuilds', async () => {
  const { runtime, closedApps } = createCloseTrackingWorkerRuntime();

  const envA = createBaseOAuthEnv();
  const envB = createBaseOAuthEnv({ OPENAI_APPS_CHALLENGE_TOKEN: 'challenge-rebuild' });

  const res1 = await runtime.fetch(
    new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
    envA,
    createExecutionContext().context,
  );
  assert.equal(res1.status, 200);
  assert.deepEqual(closedApps, []);

  const res2 = await runtime.fetch(
    new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
    envB,
    createExecutionContext().context,
  );
  assert.equal(res2.status, 200);
  assert.deepEqual(closedApps, [1]);
});

test('drains in-flight MCP request on old runtime before closing it when env fingerprint changes mid-request', async () => {
  const upstream = installGatedTeamsFetchMock();

  try {
    const { runtime, closedApps } = createCloseTrackingWorkerRuntime();

    const envV1 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
    });
    const envV2 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      OPENAI_APPS_CHALLENGE_TOKEN: 'challenge-v2',
    });

    const ctx1 = createExecutionContext();
    const inflightV1Promise = runtime.fetch(
      new Request('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'x-presscart-api-token': 'pc_test_token',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'list_teams',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'list_teams',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'worker-test', version: '1.0.0' },
            },
          },
        }),
      }),
      envV1,
      ctx1.context,
    );

    await upstream.upstreamEntered;

    // Trigger env fingerprint rebuild while v1 MCP call is actively in flight.
    const ctx2 = createExecutionContext();
    const resV2 = await runtime.fetch(
      new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
      envV2,
      ctx2.context,
    );
    assert.equal(resV2.status, 200);
    assert.deepEqual(await resV2.json(), { ok: true });
    assert.deepEqual(
      closedApps,
      [],
      'replaced runtime must NOT be closed while v1 request is still in flight',
    );

    // Release v1 upstream fetch and verify v1 completes with 200 (not 499) before draining cleanly.
    upstream.releaseUpstream();
    const resV1 = await inflightV1Promise;
    assert.equal(resV1.status, 200);
    const bodyV1 = (await resV1.json()) as {
      result?: { isError?: boolean; structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(bodyV1.result?.isError, undefined);
    assert.equal(bodyV1.result?.structuredContent?.records?.[0]?.slug, 'acme');

    await Promise.all([...ctx1.waitUntilPromises, ...ctx2.waitUntilPromises]);
    assert.equal(ctx2.waitUntilPromises.length, 0, 'env v2 request must not schedule close while v1 is active');
    assert.equal(ctx1.waitUntilPromises.length, 1, 'draining v1 request must schedule old runtime close via waitUntil');
    assert.deepEqual(closedApps, [1]);
  } finally {
    upstream.restore();
  }
});

test('keeps replaced Worker runtime open until an active SSE MCP response completes, then closes it once via waitUntil', async () => {
  const upstream = installGatedTeamsFetchMock();

  try {
    const { runtime, closedApps } = createCloseTrackingWorkerRuntime();

    const envV1 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
    });
    const envV2 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      OPENAI_APPS_CHALLENGE_TOKEN: 'challenge-sse-v2',
    });

    const ctx1 = createExecutionContext();
    const resV1 = await runtime.fetch(
      new Request('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'x-presscart-api-token': 'pc_test_token',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_teams', arguments: {} },
        }),
      }),
      envV1,
      ctx1.context,
    );

    assert.equal(resV1.status, 200);
    assert.ok(
      (resV1.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream'),
      `expected text/event-stream response, got ${resV1.headers.get('content-type')}`,
    );
    await upstream.upstreamEntered;

    // Trigger env fingerprint replacement while the v1 SSE response stream is still open.
    const ctx2 = createExecutionContext();
    const resV2 = await runtime.fetch(
      new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
      envV2,
      ctx2.context,
    );
    assert.equal(resV2.status, 200);
    assert.deepEqual(await resV2.json(), { ok: true });
    assert.deepEqual(
      closedApps,
      [],
      'replaced runtime must NOT be closed while v1 SSE stream is still open',
    );
    assert.equal(
      ctx2.waitUntilPromises.length,
      0,
      'env v2 request must not schedule old runtime close while v1 SSE stream is open',
    );

    // Release the upstream fetch and verify the complete terminal JSON-RPC frame streams through.
    upstream.releaseUpstream();
    const sseText = await resV1.text();
    const bodyV1 = parseFirstSseJsonMessage(sseText) as {
      jsonrpc?: string;
      id?: number;
      result?: { isError?: boolean; structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(bodyV1.jsonrpc, '2.0');
    assert.equal(bodyV1.id, 1);
    assert.equal(bodyV1.result?.isError, undefined);
    assert.equal(bodyV1.result?.structuredContent?.records?.[0]?.slug, 'acme');

    await Promise.all([...ctx1.waitUntilPromises, ...ctx2.waitUntilPromises]);
    assert.equal(ctx2.waitUntilPromises.length, 0);
    assert.equal(
      ctx1.waitUntilPromises.length,
      1,
      'closing the SSE stream must schedule old runtime close once via waitUntil',
    );
    assert.deepEqual(closedApps, [1]);
  } finally {
    upstream.restore();
  }
});

test('closes replaced Worker runtime once via waitUntil when an active SSE MCP stream is cancelled', async () => {
  const upstream = installGatedTeamsFetchMock();

  try {
    const { runtime, closedApps } = createCloseTrackingWorkerRuntime();

    const envV1 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
    });
    const envV2 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      OPENAI_APPS_CHALLENGE_TOKEN: 'challenge-sse-cancel-v2',
    });

    const ctx1 = createExecutionContext();
    const resV1 = await runtime.fetch(
      new Request('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'x-presscart-api-token': 'pc_test_token',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_teams', arguments: {} },
        }),
      }),
      envV1,
      ctx1.context,
    );

    assert.equal(resV1.status, 200);
    assert.ok((resV1.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream'));
    await upstream.upstreamEntered;

    const ctx2 = createExecutionContext();
    const resV2 = await runtime.fetch(
      new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
      envV2,
      ctx2.context,
    );
    assert.equal(resV2.status, 200);
    assert.deepEqual(closedApps, [], 'replaced runtime must NOT be closed before SSE stream cancels');
    assert.equal(ctx2.waitUntilPromises.length, 0);

    assert.ok(resV1.body !== null, 'expected readable SSE body');
    await resV1.body.cancel('client disconnected');

    await Promise.all([...ctx1.waitUntilPromises, ...ctx2.waitUntilPromises]);
    assert.equal(ctx2.waitUntilPromises.length, 0);
    assert.equal(
      ctx1.waitUntilPromises.length,
      1,
      'cancelling the SSE stream must schedule old runtime close once via waitUntil',
    );
    assert.deepEqual(closedApps, [1]);

    // Releasing the upstream gate afterwards must remain a no-op (no double-close).
    upstream.releaseUpstream();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(closedApps, [1]);
    assert.equal(ctx1.waitUntilPromises.length, 1);
  } finally {
    upstream.restore();
  }
});

test('closes replaced Worker runtime once via waitUntil when an active SSE stream errors mid-stream', async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const { runtime, closedApps } = createCloseTrackingWorkerRuntime((inner, id) => {
    if (id !== 1) return;
    const originalAppFetch = inner.app.fetch.bind(inner.app);
    inner.app.fetch = (async (request, env, executionCtx) => {
      if (new URL(request.url).pathname === '/sse-error') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      }
      return originalAppFetch(request, env, executionCtx);
    }) as typeof inner.app.fetch;
  });

  const envV1 = createBaseOAuthEnv({
    MCP_OAUTH_ENABLED: 'false',
    MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
  });
  const envV2 = createBaseOAuthEnv({
    MCP_OAUTH_ENABLED: 'false',
    MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
    OPENAI_APPS_CHALLENGE_TOKEN: 'challenge-sse-error-v2',
  });

  const ctx1 = createExecutionContext();
  const resV1 = await runtime.fetch(
    new Request('https://mcp.presscart.com/sse-error', {
      headers: { host: 'mcp.presscart.com' },
    }),
    envV1,
    ctx1.context,
  );
  assert.equal(resV1.status, 200);
  assert.ok(streamController !== undefined);

  const ctx2 = createExecutionContext();
  const resV2 = await runtime.fetch(
    new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
    envV2,
    ctx2.context,
  );
  assert.equal(resV2.status, 200);
  assert.deepEqual(closedApps, [], 'replaced runtime must NOT be closed while SSE stream is open');

  streamController.error(new Error('upstream sse failure'));
  await assert.rejects(() => resV1.text(), /upstream sse failure/);

  await Promise.all([...ctx1.waitUntilPromises, ...ctx2.waitUntilPromises]);
  assert.equal(ctx2.waitUntilPromises.length, 0);
  assert.equal(ctx1.waitUntilPromises.length, 1);
  assert.deepEqual(closedApps, [1]);
});

for (const mode of ['body.cancel', 'reader.read-then-cancel'] as const) {
  test(`waits for underlying SSE cancel cleanup to complete before closing replaced runtime (${mode})`, async () => {
    const events: string[] = [];
    let signalPullStarted!: () => void;
    const pullStarted = new Promise<void>(resolve => {
      signalPullStarted = resolve;
    });
    let signalCleanupStarted!: () => void;
    const cleanupStarted = new Promise<void>(resolve => {
      signalCleanupStarted = resolve;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });

    try {
      const { runtime, closedApps } = createCloseTrackingWorkerRuntime(
        (inner, id) => {
          if (id !== 1) return;
          const originalAppFetch = inner.app.fetch.bind(inner.app);
          inner.app.fetch = (async (request, env, executionCtx) => {
            if (new URL(request.url).pathname === '/sse-gated-cancel') {
              const body = new ReadableStream<Uint8Array>({
                pull() {
                  signalPullStarted();
                },
                async cancel() {
                  events.push('cleanup started');
                  signalCleanupStarted();
                  await gate;
                  events.push('cleanup completed');
                },
              });
              return new Response(body, {
                status: 200,
                headers: { 'content-type': 'text/event-stream; charset=utf-8' },
              });
            }
            return originalAppFetch(request, env, executionCtx);
          }) as typeof inner.app.fetch;
        },
        id => {
          if (id === 1) {
            events.push('runtime closed');
          }
        },
      );

      const envV1 = createBaseOAuthEnv({
        MCP_OAUTH_ENABLED: 'false',
        MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      });
      const envV2 = createBaseOAuthEnv({
        MCP_OAUTH_ENABLED: 'false',
        MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
        OPENAI_APPS_CHALLENGE_TOKEN: `challenge-sse-gated-cancel-${mode}`,
      });

      const ctx1 = createExecutionContext();
      const old = await runtime.fetch(
        new Request('https://mcp.presscart.com/sse-gated-cancel', {
          headers: { host: 'mcp.presscart.com' },
        }),
        envV1,
        ctx1.context,
      );
      assert.equal(old.status, 200);
      assert.ok(old.body !== null, 'expected readable SSE body');

      const ctx2 = createExecutionContext();
      const resV2 = await runtime.fetch(
        new Request('https://mcp.presscart.com/health', { headers: { host: 'mcp.presscart.com' } }),
        envV2,
        ctx2.context,
      );
      assert.equal(resV2.status, 200);
      assert.deepEqual(await resV2.json(), { ok: true });
      assert.deepEqual(events, []);
      assert.deepEqual(closedApps, []);

      let pendingRead: ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> | undefined;
      let cancellation: Promise<void>;
      if (mode === 'reader.read-then-cancel') {
        const reader = old.body.getReader();
        pendingRead = reader.read();
        await pullStarted;
        cancellation = reader.cancel('client disconnected');
      } else {
        cancellation = old.body.cancel('client disconnected');
      }

      await cleanupStarted;
      await Promise.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));

      assert.deepEqual(
        events,
        ['cleanup started'],
        'replaced runtime must NOT close before underlying SSE cancel cleanup completes',
      );
      assert.deepEqual(closedApps, []);
      assert.equal(ctx1.waitUntilPromises.length, 0);

      if (pendingRead !== undefined) {
        assert.deepEqual(await pendingRead, { value: undefined, done: true });
      }

      releaseGate();
      await cancellation;
      await Promise.all([...ctx1.waitUntilPromises, ...ctx2.waitUntilPromises]);

      assert.deepEqual(events, ['cleanup started', 'cleanup completed', 'runtime closed']);
      assert.deepEqual(closedApps, [1]);
      assert.equal(ctx2.waitUntilPromises.length, 0);
      assert.equal(ctx1.waitUntilPromises.length, 1);
    } finally {
      releaseGate();
    }
  });
}

test('routes MCP tools/call through env.PRESSCART_API Service Binding in both OAuth and direct-token modes', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: 'worker-binding-key-1',
    alg: 'ES256',
    use: 'sig',
  };
  const jwt = await new SignJWT({
    sub: '11111111-1111-4111-8111-111111111111',
    client_id: 'worker-test-client',
    grant_id: 'grant-worker-binding',
    scope: 'profile',
    has_publisher_team: false,
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'worker-binding-key-1' })
    .setIssuer('https://issuer.presscart.test/auth/v1')
    .setAudience('https://mcp.presscart.com/mcp')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === 'https://issuer.presscart.test/auth/v1/.well-known/jwks.json') {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.origin === 'https://api.presscart.test') {
      throw new Error(`globalThis.fetch must not be called for Presscart API when PRESSCART_API binding is present (${url.href})`);
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    // 1. OAuth mode: modern 2026-07-28 + legacy 2025-11-25 SSE both route /teams via env.PRESSCART_API
    const oauthBindingCalls: Array<{ url: string; auth: string | null; grantId: string | null }> = [];
    const oauthRuntime = createWorkerRuntime();
    const oauthEnv = createBaseOAuthEnv({
      PRESSCART_API: {
        async fetch(input: Request | string | URL, init?: RequestInit) {
          const url = input instanceof Request ? input.url : String(input);
          const headers = new Headers(init?.headers);
          oauthBindingCalls.push({
            url,
            auth: headers.get('authorization'),
            grantId: headers.get('x-presscart-oauth-grant-id'),
          });
          return new Response(
            JSON.stringify({
              records: [{ id: '11111111-1111-4111-8111-111111111111', slug: 'oauth-svc', name: 'OAuth Svc' }],
              total_records: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });

    const modernRes = await oauthRuntime.fetch(
      new Request('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          authorization: `Bearer ${jwt}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'list_teams',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'list_teams',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'worker-test', version: '1.0.0' },
            },
          },
        }),
      }),
      oauthEnv,
      createExecutionContext().context,
    );
    assert.equal(modernRes.status, 200);
    const modernBody = (await modernRes.json()) as {
      result?: { isError?: boolean; structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(modernBody.result?.isError, undefined);
    assert.equal(modernBody.result?.structuredContent?.records?.[0]?.slug, 'oauth-svc');

    const legacySseRes = await oauthRuntime.fetch(
      new Request('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          authorization: `Bearer ${jwt}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_teams', arguments: {} },
        }),
      }),
      oauthEnv,
      createExecutionContext().context,
    );
    assert.equal(legacySseRes.status, 200);
    const legacyBody = parseFirstSseJsonMessage(await legacySseRes.text()) as {
      result?: { isError?: boolean; structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(legacyBody.result?.isError, undefined);
    assert.equal(legacyBody.result?.structuredContent?.records?.[0]?.slug, 'oauth-svc');

    assert.deepEqual(oauthBindingCalls, [
      {
        url: 'https://api.presscart.test/teams',
        auth: 'Bearer internal-token-placeholder',
        grantId: 'grant-worker-binding',
      },
      {
        url: 'https://api.presscart.test/teams',
        auth: 'Bearer internal-token-placeholder',
        grantId: 'grant-worker-binding',
      },
    ]);

    // 2. Direct API-token mode: both /auth/token verification and /teams route via env.PRESSCART_API
    const directBindingCalls: Array<{ url: string; auth: string | null }> = [];
    const directRuntime = createWorkerRuntime();
    const directEnv = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      PRESSCART_API: {
        async fetch(input: Request | string | URL, init?: RequestInit) {
          const url = new URL(input instanceof Request ? input.url : String(input));
          const headers = new Headers(init?.headers);
          directBindingCalls.push({ url: url.href, auth: headers.get('authorization') });
          if (url.pathname === '/auth/token') {
            return new Response(
              JSON.stringify({
                source: 'api_token',
                team_id: '11111111-1111-4111-8111-111111111111',
                token_type: 'api_token',
                scopes: ['teams.lists'],
                pro_pricing_enabled: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              records: [{ id: '11111111-1111-4111-8111-111111111111', slug: 'direct-svc', name: 'Direct Svc' }],
              total_records: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });

    const directRes = await directRuntime.fetch(
      new Request('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'x-presscart-api-token': 'pc_direct_svc_token',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'list_teams', arguments: {} },
        }),
      }),
      directEnv,
      createExecutionContext().context,
    );
    assert.equal(directRes.status, 200);
    const directBody = parseFirstSseJsonMessage(await directRes.text()) as {
      result?: { isError?: boolean; structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(directBody.result?.isError, undefined);
    assert.equal(directBody.result?.structuredContent?.records?.[0]?.slug, 'direct-svc');
    assert.deepEqual(directBindingCalls, [
      { url: 'https://api.presscart.test/auth/token', auth: 'Bearer pc_direct_svc_token' },
      { url: 'https://api.presscart.test/teams', auth: 'Bearer pc_direct_svc_token' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('isolates env.PRESSCART_API Service Binding per concurrent request and falls back to globalThis.fetch when omitted', async () => {
  let resolveReq1Entered!: () => void;
  const req1Entered = new Promise<void>(resolve => {
    resolveReq1Entered = resolve;
  });
  let releaseReq1!: () => void;
  const req1Gate = new Promise<void>(resolve => {
    releaseReq1 = resolve;
  });

  const binding1Paths: string[] = [];
  const binding2Paths: string[] = [];
  const fallbackPaths: string[] = [];

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === 'https://api.presscart.test') {
      fallbackPaths.push(url.pathname);
      if (url.pathname === '/auth/token') {
        return new Response(
          JSON.stringify({
            source: 'api_token',
            team_id: '11111111-1111-4111-8111-111111111111',
            token_type: 'api_token',
            scopes: ['teams.lists'],
            pro_pricing_enabled: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          records: [{ id: '11111111-1111-4111-8111-111111111111', slug: 'fallback-global', name: 'Fallback Global' }],
          total_records: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    const runtime = createWorkerRuntime();

    const makeAuthAndTeamsBinding = (
      slug: string,
      recordPaths: string[],
      gateTeams = false,
    ) => ({
      async fetch(input: Request | string | URL) {
        const url = new URL(input instanceof Request ? input.url : String(input));
        recordPaths.push(url.pathname);
        if (url.pathname === '/auth/token') {
          return new Response(
            JSON.stringify({
              source: 'api_token',
              team_id: '11111111-1111-4111-8111-111111111111',
              token_type: 'api_token',
              scopes: ['teams.lists'],
              pro_pricing_enabled: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (gateTeams) {
          resolveReq1Entered();
          await req1Gate;
        }
        return new Response(
          JSON.stringify({
            records: [{ id: '11111111-1111-4111-8111-111111111111', slug, name: slug }],
            total_records: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const env1 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      PRESSCART_API: makeAuthAndTeamsBinding('binding-one', binding1Paths, true),
    });
    const env2 = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      PRESSCART_API: makeAuthAndTeamsBinding('binding-two', binding2Paths, false),
    });
    const envFallback = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      PRESSCART_API: undefined,
    });

    const makeModernListTeamsReq = (token: string, id: number) =>
      new Request('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'x-presscart-api-token': token,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'list_teams',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'list_teams',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'worker-test', version: '1.0.0' },
            },
          },
        }),
      });

    // Launch req1 (gated mid-flight inside binding1), then run req2 with binding2 concurrently.
    const req1Promise = runtime.fetch(
      makeModernListTeamsReq('pc_concurrent_1', 1),
      env1,
      createExecutionContext().context,
    );
    await Promise.race([
      req1Entered,
      req1Promise.then(
        res => {
          throw new Error(`req1 completed (HTTP ${res.status}) before reaching PRESSCART_API binding1`);
        },
        error => {
          throw error;
        },
      ),
    ]);

    const res2 = await runtime.fetch(
      makeModernListTeamsReq('pc_concurrent_2', 2),
      env2,
      createExecutionContext().context,
    );
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as {
      result?: { structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(body2.result?.structuredContent?.records?.[0]?.slug, 'binding-two');

    releaseReq1();
    const res1 = await req1Promise;
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as {
      result?: { structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(body1.result?.structuredContent?.records?.[0]?.slug, 'binding-one');

    assert.deepEqual(binding1Paths, ['/auth/token', '/teams']);
    assert.deepEqual(binding2Paths, ['/auth/token', '/teams']);
    assert.deepEqual(fallbackPaths, []);

    // Omitting env.PRESSCART_API on the same cached isolate runtime falls back cleanly to globalThis.fetch.
    const resFallback = await runtime.fetch(
      makeModernListTeamsReq('pc_fallback_3', 3),
      envFallback,
      createExecutionContext().context,
    );
    assert.equal(resFallback.status, 200);
    const bodyFallback = (await resFallback.json()) as {
      result?: { structuredContent?: { records?: Array<{ slug: string }> } };
    };
    assert.equal(bodyFallback.result?.structuredContent?.records?.[0]?.slug, 'fallback-global');
    assert.deepEqual(fallbackPaths, ['/auth/token', '/teams']);
  } finally {
    releaseReq1();
    globalThis.fetch = originalFetch;
  }
});

test('does not reuse cached direct-token authorization across dynamic env.PRESSCART_API Service Bindings', async () => {
  const bindingACalls: string[] = [];
  const bindingBCalls: string[] = [];
  const globalCalls: string[] = [];
  const sharedToken = 'pc_shared_binding_token';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === 'https://api.presscart.test') {
      globalCalls.push(url.pathname);
      return new Response(JSON.stringify({ error: 'invalid token on global' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    const runtime = createWorkerRuntime();
    const envWithBindingA = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      PRESSCART_API: {
        async fetch(input: Request | string | URL) {
          const url = new URL(input instanceof Request ? input.url : String(input));
          bindingACalls.push(url.pathname);
          if (url.pathname === '/auth/token') {
            return new Response(
              JSON.stringify({
                source: 'api_token',
                team_id: '11111111-1111-4111-8111-111111111111',
                token_type: 'api_token',
                scopes: ['teams.lists'],
                pro_pricing_enabled: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
        },
      },
    });
    const envWithBindingB = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      PRESSCART_API: {
        async fetch(input: Request | string | URL) {
          const url = new URL(input instanceof Request ? input.url : String(input));
          bindingBCalls.push(url.pathname);
          return new Response(JSON.stringify({ error: 'invalid token on binding B' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });
    const envWithoutBinding = createBaseOAuthEnv({
      MCP_OAUTH_ENABLED: 'false',
      MCP_OAUTH_TRANSLATOR_ENABLED: 'false',
      PRESSCART_API: undefined,
    });

    const makeDirectGetReq = () =>
      new Request('https://mcp.presscart.com/mcp', {
        method: 'GET',
        headers: {
          host: 'mcp.presscart.com',
          'x-presscart-api-token': sharedToken,
        },
      });

    // 1. Binding A accepts token -> authenticated GET /mcp returns 405 Method Not Allowed.
    const resA = await runtime.fetch(
      makeDirectGetReq(),
      envWithBindingA,
      createExecutionContext().context,
    );
    assert.equal(resA.status, 405);
    assert.deepEqual(bindingACalls, ['/auth/token']);

    // 2. Same token + same runtime + unchanged PRESSCART_API_URL + binding B rejecting token MUST NOT reuse binding A's cache.
    const resB = await runtime.fetch(
      makeDirectGetReq(),
      envWithBindingB,
      createExecutionContext().context,
    );
    assert.equal(resB.status, 401);
    assert.deepEqual(bindingBCalls, ['/auth/token']);

    // 3. Same token without binding also verifies against globalThis.fetch rather than reusing binding A's entry.
    const resGlobal = await runtime.fetch(
      makeDirectGetReq(),
      envWithoutBinding,
      createExecutionContext().context,
    );
    assert.equal(resGlobal.status, 401);
    assert.deepEqual(globalCalls, ['/auth/token']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
