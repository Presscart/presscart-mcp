import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import * as esbuild from 'esbuild';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Log, LogLevel, Miniflare, type WorkerdStructuredLog } from 'miniflare';

import {
  type CapturedPostHogEvent,
  startPostHogCaptureServer,
} from '../src/posthog.fixtures.js';
import { MODERN_PROTOCOL_VERSION } from '../src/server-card.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const WRANGLER_CONFIG_PATH = path.join(REPO_ROOT, 'wrangler.jsonc');
const WORKER_ENTRY_PATH = path.join(REPO_ROOT, 'cloudflare', 'worker.ts');

const TEAM_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333';
const ORDER_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_ID = '55555555-5555-4555-8555-555555555555';
const USER_SUB = '66666666-6666-4666-8666-666666666666';
const DCR_CLIENT_ID = '77777777-7777-4777-8777-777777777777';

type WranglerEnvConfig = {
  name?: string;
  workers_dev?: boolean;
  preview_urls?: boolean;
  triggers?: { crons?: string[] };
  vars?: Record<string, string>;
  ratelimits?: Array<{
    name: string;
    namespace_id: string;
    simple: { limit: number; period: number };
  }>;
  services?: Array<{
    binding: string;
    service: string;
  }>;
  durable_objects?: { bindings?: Array<{ name: string; class_name: string }> };
  exports?: Record<string, Record<string, unknown>>;
  containers?: unknown;
};

type WranglerConfig = {
  name: string;
  main: string;
  compatibility_date: string;
  compatibility_flags: string[];
  workers_dev: boolean;
  preview_urls?: boolean;
  triggers?: { crons?: string[] };
  vars: Record<string, string>;
  ratelimits?: Array<{
    name: string;
    namespace_id: string;
    simple: { limit: number; period: number };
  }>;
  services?: Array<{
    binding: string;
    service: string;
  }>;
  durable_objects?: { bindings?: Array<{ name: string; class_name: string }> };
  exports?: Record<string, Record<string, unknown>>;
  containers?: unknown;
  env?: Record<string, WranglerEnvConfig>;
};

type TeamGate = {
  entered: Promise<void>;
  resolveEntered: () => void;
  releasePromise: Promise<void>;
  release: () => void;
};

class CapturingMiniflareLog extends Log {
  readonly warnings: string[] = [];
  readonly errors: string[] = [];

  constructor() {
    super(LogLevel.WARN);
  }

  override warn(message: string): void {
    this.warnings.push(message);
  }

  override error(message: Error): void {
    this.errors.push(message.message);
  }
}

function stripJsoncComments(source: string): string {
  let result = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    result += ch;
    i += 1;
  }

  return result;
}

function loadWranglerConfig(): WranglerConfig {
  const raw = readFileSync(WRANGLER_CONFIG_PATH, 'utf8');
  return JSON.parse(stripJsoncComments(raw)) as WranglerConfig;
}

async function bundleWorkerForWorkerd(): Promise<{
  code: string;
  inputFiles: string[];
}> {
  const result = await esbuild.build({
    entryPoints: [WORKER_ENTRY_PATH],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    external: ['cloudflare:workers'],
    metafile: true,
  });

  assert.equal(result.errors.length, 0, 'esbuild must bundle cloudflare/worker.ts with 0 errors');
  assert.equal(result.warnings.length, 0, 'esbuild must bundle cloudflare/worker.ts with 0 warnings');
  const output = result.outputFiles?.[0];
  assert.ok(output, 'expected bundled ES module output');

  return {
    code: output.text,
    inputFiles: Object.keys(result.metafile?.inputs ?? {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withDeadline<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);

    void promise.then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitForGateEntry(
  gateEntered: Promise<void>,
  inflightRequestPromise: Promise<unknown>,
  timeoutMs = 5_000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new Error(`Timed out after ${timeoutMs}ms waiting for request to reach mock upstream gate`),
      );
    }, timeoutMs);

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };

    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    void gateEntered.then(finishResolve, error => {
      finishReject(error instanceof Error ? error : new Error(String(error)));
    });

    void inflightRequestPromise.then(
      value => {
        const detail = value instanceof Response ? `HTTP ${value.status}` : typeof value;
        finishReject(
          new Error(`In-flight request resolved (${detail}) before reaching mock upstream gate`),
        );
      },
      error => {
        const message = error instanceof Error ? error.message : String(error);
        finishReject(
          new Error(`In-flight request rejected (${message}) before reaching mock upstream gate`),
        );
      },
    );
  });
}

async function startMockUpstreamServer() {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: 'test-key-1',
    alg: 'ES256',
    use: 'sig',
  };

  const dcrRequests: Array<Record<string, unknown>> = [];
  const teamGates = new Map<string, TeamGate>();
  let teamsListDelayMs = 0;

  const gateTeam = (slug: string): { entered: Promise<void>; release: () => void } => {
    let resolveEntered!: () => void;
    const entered = new Promise<void>(resolve => {
      resolveEntered = resolve;
    });
    let release!: () => void;
    const releasePromise = new Promise<void>(resolve => {
      release = resolve;
    });
    teamGates.set(slug, { entered, resolveEntered, releasePromise, release });
    return { entered, release };
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      void handleRequest(req, res, Buffer.concat(chunks));
    });
  });

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: Buffer,
  ) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (pathname === '/auth/v1/.well-known/jwks.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }

    if (pathname === '/auth/v1/oauth/token' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'upstream-access-token',
          token_type: 'bearer',
          expires_in: 3600,
          refresh_token: 'upstream-refresh-token',
          scope: 'profile',
        }),
      );
      return;
    }

    if (pathname === '/auth/v1/oauth/clients/register' && req.method === 'POST') {
      const body = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
      dcrRequests.push(body);
      const authMethod =
        typeof body.token_endpoint_auth_method === 'string'
          ? body.token_endpoint_auth_method
          : 'none';
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          client_id: DCR_CLIENT_ID,
          ...(authMethod === 'none' ? {} : { client_secret: 'dcr-client-secret-placeholder' }),
          client_type: authMethod === 'none' ? 'public' : 'confidential',
          registration_type: 'dynamic',
          ...(typeof body.client_name === 'string' ? { client_name: body.client_name } : {}),
          redirect_uris: body.redirect_uris ?? ['https://client.example/cb'],
          grant_types: body.grant_types ?? ['authorization_code', 'refresh_token'],
          response_types: body.response_types ?? ['code'],
          token_endpoint_auth_method: authMethod,
          scope: 'profile',
          created_at: '2026-12-06T00:00:00Z',
          updated_at: '2026-12-06T00:00:00Z',
        }),
      );
      return;
    }

    if (pathname === '/auth/token' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          source: 'api_token',
          team_id: TEAM_ID,
          token_type: 'api_token',
          scopes: ['teams.lists', 'teams.read', 'orders.create'],
          pro_pricing_enabled: false,
        }),
      );
      return;
    }

    if (pathname === '/teams' && req.method === 'GET') {
      if (teamsListDelayMs > 0) {
        await sleep(teamsListDelayMs);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          records: [{ id: TEAM_ID, slug: 'acme', name: 'Acme Corp' }],
          total_records: 1,
        }),
      );
      return;
    }

    const teamSlugMatch = /^\/teams\/slug\/([^/]+)$/.exec(pathname);
    if (teamSlugMatch !== null && req.method === 'GET') {
      const slug = decodeURIComponent(teamSlugMatch[1]);
      const gate = teamGates.get(slug);
      if (gate !== undefined) {
        gate.resolveEntered();
        await gate.releasePromise;
        teamGates.delete(slug);
      }
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: TEAM_ID,
          slug,
          name: `Team ${slug}`,
          type: 'CLIENT',
        }),
      );
      return;
    }

    const checkoutMatch = /^\/teams\/([^/]+)\/orders\/checkout$/.exec(pathname);
    if (checkoutMatch !== null && req.method === 'POST') {
      const slug = decodeURIComponent(checkoutMatch[1]);
      if (slug === 'approval-team') {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pending_approval',
            approval_id: APPROVAL_ID,
            amount: 25000,
            monthly_cap: 10000,
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: ORDER_ID,
          reference_number: 'ORD-2026-0001',
          status: 'PENDING_PAYMENT',
          payment_status: 'UNPAID',
          subtotal: 100,
          discount: 0,
          processing_fee: 3,
          credits_applied: 0,
          total: 103,
          checkout_link: 'https://checkout.stripe.com/c/pay/cs_test_123',
        }),
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Unmocked path: ${req.method} ${pathname}` }));
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const closeUpstreamServer = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close(error => (error ? reject(error) : resolve()));
    });

  let posthogServer: Awaited<ReturnType<typeof startPostHogCaptureServer>>;
  try {
    posthogServer = await startPostHogCaptureServer();
  } catch (error) {
    await closeUpstreamServer();
    throw error;
  }

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const issuer = `${origin}/auth/v1`;

  async function mintJwt(claims: {
    audience: string;
    hasPublisherTeam?: boolean;
    scope?: string;
  }): Promise<string> {
    const payload: Record<string, unknown> = {
      sub: USER_SUB,
      client_id: 'test-oauth-client',
      grant_id: 'test-oauth-grant',
      scope: claims.scope ?? 'profile',
      email: 'smoke@presscart.test',
    };
    if (claims.hasPublisherTeam !== undefined) {
      payload.has_publisher_team = claims.hasPublisherTeam;
    }

    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'ES256', kid: 'test-key-1' })
      .setIssuer(issuer)
      .setAudience(claims.audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  }

  return {
    origin,
    issuer,
    posthogHost: posthogServer.url,
    posthogEvents: posthogServer.events,
    dcrRequests,
    waitForPostHogEvent: posthogServer.waitForEvent,
    gateTeam,
    mintJwt,
    setTeamsListDelayMs(ms: number) {
      teamsListDelayMs = ms;
    },
    close: async () => {
      for (const gate of teamGates.values()) {
        gate.release();
      }
      teamGates.clear();
      await Promise.all([closeUpstreamServer(), posthogServer.close()]);
    },
  };
}

async function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function readMcpResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return null;
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const dataLines = text
      .split('\n')
      .filter(line => line.startsWith('data: '))
      .map(line => line.slice('data: '.length));
    const first = dataLines[0];
    return first === undefined ? null : JSON.parse(first);
  }
  return JSON.parse(text);
}

function modernRequestBody(
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
        [CLIENT_CAPABILITIES_META_KEY]: {},
        [CLIENT_INFO_META_KEY]: { name: 'workerd-smoke-client', version: '1.0.0' },
      },
    },
  };
}

function isExpectedWorkerdLog(entry: WorkerdStructuredLog): boolean {
  // Section 2 deliberately trips OAUTH_TOKEN_LIMITER to assert 429 enforcement,
  // which emits one expected structured warn log.
  if (entry.level === 'warn') {
    try {
      const parsed = JSON.parse(entry.message) as Record<string, unknown>;
      if (
        parsed.message === 'OAuth rate limit exceeded.' &&
        parsed.endpoint === 'token' &&
        parsed.statusCode === 429
      ) {
        return true;
      }
    } catch {
      // Not our structured rate-limit log.
    }
  }
  return false;
}

test('real workerd (Miniflare) smoke gate: production wrangler.jsonc flags, OAuth, directory paths, MCP 2.0 + 2025-11-25, and PostHog telemetry', async t => {
  const wranglerConfig = loadWranglerConfig();
  const bundle = await bundleWorkerForWorkerd();

  await t.test('validates production and staging wrangler.jsonc contracts and workerd bundle shims', () => {
    assert.equal(wranglerConfig.compatibility_date, '2026-10-22');
    assert.ok(wranglerConfig.compatibility_flags.includes('nodejs_als'));
    assert.ok(wranglerConfig.compatibility_flags.includes('enable_request_signal'));
    assert.ok(wranglerConfig.compatibility_flags.includes('global_fetch_strictly_public'));
    assert.deepEqual(wranglerConfig.services, [
      { binding: 'PRESSCART_API', service: 'presscart-api' },
    ]);
    assert.equal(wranglerConfig.workers_dev, false);
    assert.equal(wranglerConfig.vars.MCP_ALLOWED_HOSTS, 'mcp.presscart.com');
    assert.deepEqual(wranglerConfig.triggers?.crons, []);
    assert.equal(wranglerConfig.containers, undefined);
    assert.deepEqual(wranglerConfig.exports?.McpContainer, {
      type: 'durable-object',
      storage: 'sqlite',
    });
    assert.deepEqual(
      wranglerConfig.ratelimits?.map(entry => ({
        name: entry.name,
        namespace_id: entry.namespace_id,
        simple: entry.simple,
      })),
      [
        { name: 'OAUTH_AUTHORIZE_LIMITER', namespace_id: '3101', simple: { limit: 60, period: 60 } },
        { name: 'OAUTH_REGISTER_LIMITER', namespace_id: '3102', simple: { limit: 20, period: 60 } },
        { name: 'OAUTH_TOKEN_LIMITER', namespace_id: '3103', simple: { limit: 120, period: 60 } },
      ],
    );

    const stagingConfig = wranglerConfig.env?.staging;
    assert.ok(stagingConfig !== undefined, 'wrangler.jsonc must define explicit env.staging');
    assert.equal(stagingConfig.name, 'presscart-mcp-staging');
    assert.equal(stagingConfig.workers_dev, true);
    assert.equal(stagingConfig.preview_urls, false);
    assert.deepEqual(stagingConfig.triggers?.crons, []);
    assert.deepEqual(stagingConfig.services, [
      { binding: 'PRESSCART_API', service: 'presscart-api-staging' },
    ]);
    assert.deepEqual(
      stagingConfig.ratelimits?.map(entry => ({
        name: entry.name,
        namespace_id: entry.namespace_id,
        simple: entry.simple,
      })),
      [
        { name: 'OAUTH_AUTHORIZE_LIMITER', namespace_id: '3111', simple: { limit: 60, period: 60 } },
        { name: 'OAUTH_REGISTER_LIMITER', namespace_id: '3112', simple: { limit: 20, period: 60 } },
        { name: 'OAUTH_TOKEN_LIMITER', namespace_id: '3113', simple: { limit: 120, period: 60 } },
      ],
    );
    assert.deepEqual(stagingConfig.durable_objects, {
      bindings: [{ name: 'MCP_CONTAINER', class_name: 'McpContainer' }],
    });
    assert.deepEqual(stagingConfig.exports?.McpContainer, {
      type: 'durable-object',
      storage: 'sqlite',
    });
    assert.equal(
      stagingConfig.vars?.MCP_ALLOWED_HOSTS,
      'mcp-staging.presscart.com,presscart-mcp-staging.edgar-e6b.workers.dev',
    );
    assert.equal(stagingConfig.vars?.MCP_DIRECTORY_PROFILES, 'openai,claude-directory');
    assert.equal(
      stagingConfig.vars?.MCP_OAUTH_ISSUER_URL,
      'https://wwdegqpmflgnuwycbglh.supabase.co/auth/v1',
    );
    assert.equal(
      stagingConfig.vars?.MCP_SERVER_URL,
      'https://presscart-mcp-staging.edgar-e6b.workers.dev/mcp',
    );
    assert.equal(
      stagingConfig.vars?.MCP_OAUTH_AUDIENCE,
      'https://presscart-mcp-staging.edgar-e6b.workers.dev/mcp',
    );
    assert.equal(
      stagingConfig.vars?.PRESSCART_API_URL,
      'https://presscart-api-staging.edgar-e6b.workers.dev',
    );
    assert.equal(stagingConfig.vars?.PRESSCART_APP_URL, 'https://staging.presscart.com');

    assert.ok(
      bundle.inputFiles.some(file => file.endsWith('shimsWorkerd.mjs')),
      'workerd bundle must resolve @modelcontextprotocol/server shimsWorkerd.mjs',
    );
    assert.ok(
      bundle.inputFiles.some(file => file.endsWith('index.edge.mjs')),
      'workerd bundle must resolve posthog-node index.edge.mjs',
    );
  });

  const mockServer = await startMockUpstreamServer();
  const unhandledRejections: unknown[] = [];
  const uncaughtWorkerErrors: Error[] = [];
  const workerdLogs: WorkerdStructuredLog[] = [];
  const miniflareLog = new CapturingMiniflareLog();

  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  const mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    log: miniflareLog,
    handleStructuredLogs(entry) {
      workerdLogs.push(entry);
    },
    handleUncaughtError(error) {
      uncaughtWorkerErrors.push(error);
    },
    workers: [
      {
        config: {
          name: wranglerConfig.name,
          compatibilityDate: wranglerConfig.compatibility_date,
          compatibilityFlags: wranglerConfig.compatibility_flags,
          manifest: {
            mainModule: 'worker.mjs',
            modules: {
              'worker.mjs': { type: 'esm', contents: bundle.code },
            },
          },
          exports: {
            McpContainer: { type: 'durable-object', storage: 'sqlite' },
          },
          env: {
            MCP_CONTAINER: {
              type: 'durable-object',
              worker: wranglerConfig.name,
              exportName: 'McpContainer',
            },
            OAUTH_AUTHORIZE_LIMITER: {
              type: 'rate-limit',
              namespace: '3101',
              simple: { limit: 60, period: 60 },
            },
            OAUTH_REGISTER_LIMITER: {
              type: 'rate-limit',
              namespace: '3102',
              simple: { limit: 20, period: 60 },
            },
            // Use a small threshold in the smoke test so we deterministically trip real workerd 429 enforcement.
            OAUTH_TOKEN_LIMITER: {
              type: 'rate-limit',
              namespace: '3103',
              simple: { limit: 2, period: 60 },
            },
            MCP_ALLOWED_HOSTS: { type: 'text', value: 'mcp.presscart.com,127.0.0.1,localhost' },
            MCP_DIRECTORY_PROFILES: { type: 'text', value: 'openai' },
            MCP_HOST: { type: 'text', value: '0.0.0.0' },
            MCP_INTERNAL_AUTH_TOKEN: { type: 'text', value: 'internal-token-placeholder' },
            MCP_OAUTH_AUDIENCE: { type: 'text', value: 'https://mcp.presscart.com/mcp' },
            MCP_OAUTH_ENABLED: { type: 'text', value: 'true' },
            MCP_OAUTH_ISSUER_URL: { type: 'text', value: mockServer.issuer },
            MCP_OAUTH_TRANSLATOR_ENABLED: { type: 'text', value: 'true' },
            MCP_OAUTH_UPSTREAM_TIMEOUT_MS: { type: 'text', value: '5000' },
            MCP_SERVER_URL: { type: 'text', value: 'https://mcp.presscart.com/mcp' },
            POSTHOG_HOST: { type: 'text', value: mockServer.posthogHost },
            POSTHOG_KEY: { type: 'text', value: 'phc_workerd_smoke_key' },
            PRESSCART_API_URL: { type: 'text', value: mockServer.origin },
            PRESSCART_APP_URL: { type: 'text', value: 'https://app.presscart.test' },
          },
        },
        dev: {
          unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
        },
      },
    ],
  });

  try {
    await mf.ready;
    const directUrl = await mf.unsafeGetDirectURL();
    const directPort = Number(directUrl.port);
    assert.ok(Number.isInteger(directPort) && directPort > 0);

    const buyerToken = await mockServer.mintJwt({
      audience: 'https://mcp.presscart.com/mcp',
      hasPublisherTeam: false,
    });
    const publisherToken = await mockServer.mintJwt({
      audience: 'https://mcp.presscart.com/mcp',
      hasPublisherTeam: true,
    });
    const openaiToken = await mockServer.mintJwt({
      audience: 'https://mcp.presscart.com/mcp/openai',
      hasPublisherTeam: true,
    });

    const postModern = async (
      pathname: string,
      method: string,
      token: string,
      params: Record<string, unknown> = {},
      id = 1,
    ) => {
      const headers: Record<string, string> = {
        host: 'mcp.presscart.com',
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
        'mcp-method': method,
      };
      if (method === 'tools/call' && typeof params.name === 'string') {
        headers['mcp-name'] = params.name;
      }
      const response = await mf.dispatchFetch(`https://mcp.presscart.com${pathname}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(modernRequestBody(method, params, id)),
      });
      return {
        status: response.status,
        headers: response.headers,
        body: (await readMcpResponseBody(response)) as {
          result?: Record<string, unknown>;
          error?: Record<string, unknown>;
        },
      };
    };

    await t.test('1. /health and MCP Server Card (/mcp/server-card and /.well-known alias with strong ETag + 304)', async () => {
      const healthRes = await mf.dispatchFetch('https://mcp.presscart.com/health', {
        headers: { host: 'mcp.presscart.com' },
      });
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { ok: true });

      const cardRes = await mf.dispatchFetch('https://mcp.presscart.com/mcp/server-card', {
        headers: { host: 'mcp.presscart.com' },
      });
      assert.equal(cardRes.status, 200);
      assert.equal(cardRes.headers.get('content-type'), 'application/mcp-server-card+json');
      const cardEtag = cardRes.headers.get('etag');
      assert.ok(cardEtag && cardEtag.startsWith('"') && !cardEtag.startsWith('W/'));
      const cardJson = (await cardRes.json()) as {
        remotes: Array<{ type: string; url: string; supportedProtocolVersions: string[] }>;
      };
      assert.equal(cardJson.remotes[0]?.url, 'https://mcp.presscart.com/mcp');
      assert.ok(cardJson.remotes[0]?.supportedProtocolVersions.includes(MODERN_PROTOCOL_VERSION));

      const wellKnownCardRes = await mf.dispatchFetch(
        'https://mcp.presscart.com/.well-known/mcp/server-card.json',
        { headers: { host: 'mcp.presscart.com' } },
      );
      assert.equal(wellKnownCardRes.status, 200);
      assert.equal(wellKnownCardRes.headers.get('etag'), cardEtag);
      assert.deepEqual(await wellKnownCardRes.json(), cardJson);

      const cardNotModified = await mf.dispatchFetch(
        'https://mcp.presscart.com/.well-known/mcp/server-card.json',
        {
          headers: {
            host: 'mcp.presscart.com',
            'if-none-match': cardEtag,
          },
        },
      );
      assert.equal(cardNotModified.status, 304);
      assert.equal(await cardNotModified.text(), '');
    });

    await t.test('2. OAuth discovery, live /oauth/register DCR round-trip, CORS, duplicate form-field rejection, and real workerd ratelimits 429', async () => {
      const prmRes = await mf.dispatchFetch(
        'https://mcp.presscart.com/.well-known/oauth-protected-resource',
        { headers: { host: 'mcp.presscart.com' } },
      );
      assert.equal(prmRes.status, 200);
      assert.equal(prmRes.headers.get('access-control-allow-origin'), '*');
      const prmJson = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
      assert.equal(prmJson.resource, 'https://mcp.presscart.com/mcp');
      assert.deepEqual(prmJson.authorization_servers, ['https://mcp.presscart.com']);

      const asRes = await mf.dispatchFetch(
        'https://mcp.presscart.com/.well-known/oauth-authorization-server',
        { headers: { host: 'mcp.presscart.com' } },
      );
      assert.equal(asRes.status, 200);
      assert.equal(asRes.headers.get('access-control-allow-origin'), '*');
      const asJson = (await asRes.json()) as { token_endpoint: string; registration_endpoint: string };
      assert.equal(asJson.token_endpoint, 'https://mcp.presscart.com/oauth/token');
      assert.equal(asJson.registration_endpoint, 'https://mcp.presscart.com/oauth/register');

      // Live /oauth/register DCR round-trip inside workerd validating strict registrationResponseSchema translation
      const dcrRes = await mf.dispatchFetch('https://mcp.presscart.com/oauth/register', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.55',
        },
        body: JSON.stringify({
          client_name: 'Workerd Smoke Client',
          redirect_uris: ['https://client.example/cb'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          application_type: 'native',
          scope: 'profile offline_access',
        }),
      });
      assert.equal(dcrRes.status, 201);
      assert.equal(dcrRes.headers.get('cache-control'), 'no-store');
      assert.equal(dcrRes.headers.get('pragma'), 'no-cache');
      assert.equal(dcrRes.headers.get('access-control-allow-origin'), '*');
      assert.deepEqual(await dcrRes.json(), {
        client_id: DCR_CLIENT_ID,
        client_name: 'Workerd Smoke Client',
        redirect_uris: ['https://client.example/cb'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: 'profile offline_access',
      });
      assert.equal(mockServer.dcrRequests.length, 1);
      assert.equal('application_type' in (mockServer.dcrRequests[0] ?? {}), false);
      assert.equal(mockServer.dcrRequests[0]?.scope, 'profile');

      const tokenPreflight = await mf.dispatchFetch('https://mcp.presscart.com/oauth/token', {
        method: 'OPTIONS',
        headers: { host: 'mcp.presscart.com' },
      });
      assert.equal(tokenPreflight.status, 204);
      assert.equal(tokenPreflight.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        tokenPreflight.headers.get('access-control-expose-headers'),
        'WWW-Authenticate, Retry-After',
      );

      // Duplicate form-field rejection on /oauth/token (counts as attempt #1 against limit: 2)
      const dupTokenRes = await mf.dispatchFetch('https://mcp.presscart.com/oauth/token', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          'content-type': 'application/x-www-form-urlencoded',
          'cf-connecting-ip': '203.0.113.77',
        },
        body: 'grant_type=refresh_token&refresh_token=rt_1&refresh_token=rt_2',
      });
      assert.equal(dupTokenRes.status, 400);
      assert.equal(dupTokenRes.headers.get('cache-control'), 'no-store');
      assert.equal(dupTokenRes.headers.get('pragma'), 'no-cache');
      assert.equal(
        ((await dupTokenRes.json()) as { error: string }).error,
        'invalid_request',
      );

      // Attempt #2 succeeds (upstream mock returns 200)
      const okTokenRes = await mf.dispatchFetch('https://mcp.presscart.com/oauth/token', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          'content-type': 'application/x-www-form-urlencoded',
          'cf-connecting-ip': '203.0.113.77',
        },
        body: `grant_type=refresh_token&refresh_token=rt_valid&client_id=${DCR_CLIENT_ID}`,
      });
      assert.equal(okTokenRes.status, 200);

      // Attempt #3 trips real workerd ratelimits binding (limit: 2, period: 60)
      const limitedTokenRes = await mf.dispatchFetch('https://mcp.presscart.com/oauth/token', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          'content-type': 'application/x-www-form-urlencoded',
          'cf-connecting-ip': '203.0.113.77',
        },
        body: `grant_type=refresh_token&refresh_token=rt_valid&client_id=${DCR_CLIENT_ID}`,
      });
      assert.equal(limitedTokenRes.status, 429);
      assert.equal(limitedTokenRes.headers.get('retry-after'), '60');
      assert.equal(limitedTokenRes.headers.get('cache-control'), 'no-store');
      assert.equal(limitedTokenRes.headers.get('pragma'), 'no-cache');
      assert.equal(
        limitedTokenRes.headers.get('access-control-expose-headers'),
        'WWW-Authenticate, Retry-After',
      );
      assert.deepEqual(await limitedTokenRes.json(), {
        error: 'temporarily_unavailable',
        error_description: 'request rate limit exceeded',
      });
    });

    await t.test('3. rejects percent-encoded, double-slash, and dot-segment directory aliases via raw HTTP to workerd', async () => {
      for (const aliasPath of [
        '/mcp/open%61i',
        '//mcp/openai',
        '/mcp//openai',
        '/mcp/./openai',
        '/mcp/x/../openai',
      ]) {
        const res = await rawHttpRequest({
          port: directPort,
          method: 'POST',
          path: aliasPath,
          headers: {
            host: 'mcp.presscart.com',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: '{}',
        });
        assert.equal(res.status, 404, `expected 404 for directory alias ${aliasPath}, got ${res.status}`);
      }

      const encodedMetaRes = await rawHttpRequest({
        port: directPort,
        method: 'GET',
        path: '/.well-known/oauth-protected-resource/mcp/open%61i',
        headers: { host: 'mcp.presscart.com' },
      });
      assert.equal(encodedMetaRes.status, 404);
      assert.equal(encodedMetaRes.headers['access-control-allow-origin'], undefined);

      const canonicalOpenAiMeta = await mf.dispatchFetch(
        'https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp/openai',
        { headers: { host: 'mcp.presscart.com' } },
      );
      assert.equal(canonicalOpenAiMeta.status, 200);
      assert.equal(
        ((await canonicalOpenAiMeta.json()) as { resource: string }).resource,
        'https://mcp.presscart.com/mcp/openai',
      );
    });

    await t.test('4. MCP 2026-07-28: server/discover, role-filtered tools/list, Skills over MCP, and real outputSchema validation', async () => {
      const discoverRes = await postModern('/mcp', 'server/discover', buyerToken);
      assert.equal(discoverRes.status, 200);
      assert.equal(discoverRes.headers.get('mcp-session-id'), null);
      const supportedVersions = discoverRes.body.result?.supportedVersions;
      assert.ok(Array.isArray(supportedVersions));
      assert.ok(supportedVersions.includes(MODERN_PROTOCOL_VERSION));
      assert.equal(discoverRes.body.result?.ttlMs, 300_000);
      assert.equal(discoverRes.body.result?.cacheScope, 'public');

      const buyerToolsRes = await postModern('/mcp', 'tools/list', buyerToken, {}, 2);
      assert.equal(buyerToolsRes.status, 200);
      const buyerTools = buyerToolsRes.body.result?.tools as Array<{ name: string }>;
      assert.equal(buyerTools.length, 67);
      for (const name of ['become_publisher', 'complete_onboarding', 'create_profile', 'quote_order']) {
        assert.equal(
          buyerTools.some(tool => tool.name === name),
          true,
          `workerd buyer tools/list must include ${name}`,
        );
      }

      const publisherToolsRes = await postModern('/mcp', 'tools/list', publisherToken, {}, 3);
      assert.equal(publisherToolsRes.status, 200);
      const publisherTools = publisherToolsRes.body.result?.tools as Array<{ name: string }>;
      assert.equal(publisherTools.length, 90);

      const openaiToolsRes = await postModern('/mcp/openai', 'tools/list', openaiToken, {}, 4);
      assert.equal(openaiToolsRes.status, 200);
      const openaiTools = openaiToolsRes.body.result?.tools as Array<{ name: string }>;
      assert.equal(openaiTools.length, 10);

      const buyerSkillsRes = await postModern('/mcp', 'skills/list', buyerToken, {}, 5);
      assert.equal(buyerSkillsRes.status, 200);
      const buyerSkills = buyerSkillsRes.body.result?.skills as Array<{ uri: string }>;
      assert.equal(buyerSkills.length, 4);

      const publisherSkillsRes = await postModern('/mcp', 'skills/list', publisherToken, {}, 6);
      assert.equal(publisherSkillsRes.status, 200);
      const publisherSkills = publisherSkillsRes.body.result?.skills as Array<{ uri: string }>;
      assert.equal(publisherSkills.length, 6);

      const openaiSkillsRes = await postModern('/mcp/openai', 'skills/list', openaiToken, {}, 7);
      assert.ok(openaiSkillsRes.body.error, 'directory profile /mcp/openai must not expose skills/list');

      // Real tools/call output validation inside workerd (CfWorkerJsonSchemaValidator):
      // normal checkout + 202 PENDING_APPROVAL
      const normalOrderRes = await postModern(
        '/mcp',
        'tools/call',
        buyerToken,
        {
          name: 'create_order',
          arguments: {
            team_slug: 'acme',
            profile_id: PROFILE_ID,
            line_items: [{ product_id: PRODUCT_ID, quantity: 1, is_add_on: false }],
          },
        },
        8,
      );
      assert.equal(normalOrderRes.status, 200);
      assert.notEqual(normalOrderRes.body.result?.isError, true);
      assert.equal(
        (normalOrderRes.body.result?.structuredContent as Record<string, unknown> | undefined)?.id,
        ORDER_ID,
      );

      const pendingOrderRes = await postModern(
        '/mcp',
        'tools/call',
        buyerToken,
        {
          name: 'create_order',
          arguments: {
            team_slug: 'approval-team',
            profile_id: PROFILE_ID,
            line_items: [{ product_id: PRODUCT_ID, quantity: 1, is_add_on: false }],
          },
        },
        9,
      );
      assert.equal(pendingOrderRes.status, 200);
      assert.notEqual(pendingOrderRes.body.result?.isError, true);
      assert.equal(
        (pendingOrderRes.body.result?.structuredContent as Record<string, unknown> | undefined)
          ?.approval_id,
        APPROVAL_ID,
      );
    });

    let legacySessionId = '';
    await t.test('5. MCP 2025-11-25 (legacy: stateless): unauthenticated GET -> 401, authenticated GET -> 405, initialize -> tools/list', async () => {
      const unauthGetRes = await mf.dispatchFetch('https://mcp.presscart.com/mcp', {
        method: 'GET',
        headers: { host: 'mcp.presscart.com' },
      });
      assert.equal(unauthGetRes.status, 401);
      assert.ok(
        (unauthGetRes.headers.get('www-authenticate') ?? '').includes(
          'resource_metadata="https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp"',
        ),
      );

      const authGetRes = await mf.dispatchFetch('https://mcp.presscart.com/mcp', {
        method: 'GET',
        headers: {
          host: 'mcp.presscart.com',
          authorization: `Bearer ${buyerToken}`,
        },
      });
      assert.equal(authGetRes.status, 405);

      const legacyInitRes = await mf.dispatchFetch('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          authorization: `Bearer ${buyerToken}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'initialize',
          params: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'legacy-smoke-client', version: '1.0.0' },
          },
        }),
      });
      assert.equal(legacyInitRes.status, 200);
      const mintedSession = legacyInitRes.headers.get('mcp-session-id');
      assert.ok(mintedSession && mintedSession.length > 0);
      legacySessionId = mintedSession;
      await legacyInitRes.text();

      const legacyListRes = await mf.dispatchFetch('https://mcp.presscart.com/mcp', {
        method: 'POST',
        headers: {
          host: 'mcp.presscart.com',
          authorization: `Bearer ${buyerToken}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
          'mcp-session-id': legacySessionId,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/list',
          params: {},
        }),
      });
      assert.equal(legacyListRes.status, 200);
      const legacyListBody = (await readMcpResponseBody(legacyListRes)) as {
        result?: { tools?: unknown[] };
      };
      assert.equal(legacyListBody.result?.tools?.length, 67);
    });

    await t.test('6. PostHog telemetry inside workerd: delayed tool call, deterministic HTTP/SSE client disconnects, and deterministic concurrent overlap', async () => {
      // 6a. Delayed tool call (60ms)
      mockServer.setTeamsListDelayMs(60);
      const delayedCallRes = await withDeadline(
        mf.dispatchFetch('https://mcp.presscart.com/mcp', {
          method: 'POST',
          headers: {
            host: 'mcp.presscart.com',
            authorization: `Bearer ${buyerToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
            'mcp-session-id': legacySessionId,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 12,
            method: 'tools/call',
            params: { name: 'list_teams', arguments: {} },
          }),
        }),
        '6a delayed list_teams response',
      );
      assert.equal(delayedCallRes.status, 200);
      const delayedBody = (await withDeadline(
        readMcpResponseBody(delayedCallRes),
        '6a delayed list_teams response body',
      )) as {
        result?: { structuredContent?: { records?: Array<{ slug: string }> } };
      };
      assert.equal(delayedBody.result?.structuredContent?.records?.[0]?.slug, 'acme');

      const delayedTelemetry = await mockServer.waitForPostHogEvent(
        entry => entry.event === '$mcp_tool_call' && entry.properties.$mcp_tool_name === 'list_teams',
      );
      assert.equal(delayedTelemetry.distinct_id, USER_SUB);

      // 6b. Deterministic HTTP client disconnect while upstream API call is actively in flight
      const abortGate = mockServer.gateTeam('abort-team');
      const abortController = new AbortController();
      try {
        const abortFetchPromise = fetch(new URL('/mcp', directUrl), {
          method: 'POST',
          signal: abortController.signal,
          headers: {
            authorization: `Bearer ${buyerToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
            'mcp-method': 'tools/call',
            'mcp-name': 'get_team',
          },
          body: JSON.stringify(
            modernRequestBody(
              'tools/call',
              { name: 'get_team', arguments: { team_slug: 'abort-team' } },
              13,
            ),
          ),
        });
        await waitForGateEntry(abortGate.entered, abortFetchPromise);
        abortController.abort();
        await assert.rejects(
          () => withDeadline(abortFetchPromise, '6b aborted HTTP request rejection'),
          error => error instanceof Error && error.name === 'AbortError',
        );
      } finally {
        abortGate.release();
      }

      const abortedTelemetry = await mockServer.waitForPostHogEvent(
        entry =>
          entry.event === '$mcp_tool_call' &&
          entry.properties.$mcp_tool_name === 'get_team' &&
          entry.properties.team_slug === 'abort-team',
      );
      assert.equal(abortedTelemetry.distinct_id, USER_SUB);

      // 6b-sse. Deterministic 2025-11-25 SSE client disconnect while upstream API call is actively in flight
      const sseAbortGate = mockServer.gateTeam('abort-sse-team');
      const sseAbortController = new AbortController();
      try {
        const sseAbortPromise = (async () => {
          const response = await fetch(new URL('/mcp', directUrl), {
            method: 'POST',
            signal: sseAbortController.signal,
            headers: {
              authorization: `Bearer ${buyerToken}`,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
              'mcp-session-id': legacySessionId,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 131,
              method: 'tools/call',
              params: { name: 'get_team', arguments: { team_slug: 'abort-sse-team' } },
            }),
          });
          await response.text();
        })();
        await waitForGateEntry(sseAbortGate.entered, sseAbortPromise);
        sseAbortController.abort();
        await assert.rejects(
          () => withDeadline(sseAbortPromise, '6b-sse aborted SSE request rejection'),
          error => error instanceof Error && error.name === 'AbortError',
        );
      } finally {
        sseAbortGate.release();
      }

      const abortedSseTelemetry = await mockServer.waitForPostHogEvent(
        entry =>
          entry.event === '$mcp_tool_call' &&
          entry.properties.$mcp_tool_name === 'get_team' &&
          entry.properties.team_slug === 'abort-sse-team',
      );
      assert.equal(abortedSseTelemetry.distinct_id, USER_SUB);

      // 6c. Deterministic overlapping concurrent requests: hold slow-team behind a gate until fast-team telemetry lands
      const fetchGetTeamOverHttp = (slug: string, id: number) =>
        fetch(new URL('/mcp', directUrl), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${buyerToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
            'mcp-method': 'tools/call',
            'mcp-name': 'get_team',
          },
          body: JSON.stringify(
            modernRequestBody('tools/call', { name: 'get_team', arguments: { team_slug: slug } }, id),
          ),
        });

      const slowGate = mockServer.gateTeam('slow-team');
      let slowCompleted = false;
      let slowFinishedAtMs = 0;
      let fastTelemetry: CapturedPostHogEvent;
      try {
        const slowResponsePromise = fetchGetTeamOverHttp('slow-team', 14);
        void slowResponsePromise.then(
          () => {
            slowCompleted = true;
          },
          () => {
            slowCompleted = true;
          },
        );

        await waitForGateEntry(slowGate.entered, slowResponsePromise);

        const fastResponsePromise = fetchGetTeamOverHttp('fast-team', 15);
        const fastResponse = await withDeadline(fastResponsePromise, '6c fast-team response');
        assert.equal(fastResponse.status, 200);
        await withDeadline(fastResponse.text(), '6c fast-team response body');

        fastTelemetry = await mockServer.waitForPostHogEvent(
          entry =>
            entry.event === '$mcp_tool_call' &&
            entry.properties.$mcp_tool_name === 'get_team' &&
            entry.properties.team_slug === 'fast-team',
        );
        assert.equal(
          slowCompleted,
          false,
          'fast-team telemetry must arrive before slow-team upstream is even released',
        );

        slowGate.release();
        const slowResponse = await withDeadline(slowResponsePromise, '6c slow-team response');
        assert.equal(slowResponse.status, 200);
        await withDeadline(slowResponse.text(), '6c slow-team response body');
        slowFinishedAtMs = Date.now();
      } finally {
        slowGate.release();
      }

      const slowTelemetry = await mockServer.waitForPostHogEvent(
        entry =>
          entry.event === '$mcp_tool_call' &&
          entry.properties.$mcp_tool_name === 'get_team' &&
          entry.properties.team_slug === 'slow-team',
      );

      assert.ok(
        fastTelemetry.receivedAtMs <= slowFinishedAtMs,
        `expected fast Request B telemetry (${fastTelemetry.receivedAtMs}) to be delivered before slow Request A completed (${slowFinishedAtMs})`,
      );
      assert.ok(
        fastTelemetry.receivedAtMs <= slowTelemetry.receivedAtMs,
        `expected fast telemetry (${fastTelemetry.receivedAtMs}) to arrive no later than slow telemetry (${slowTelemetry.receivedAtMs})`,
      );
    });

    await t.test('7. routes tools/call through real workerd PRESSCART_API Service Binding with auth headers and AbortSignal timeout', async () => {
      const bindingUnhandledErrors: Error[] = [];
      const bindingWorkerdLogs: WorkerdStructuredLog[] = [];
      const bindingMiniflareLog = new CapturingMiniflareLog();

      const mockApiWorkerSource = `
        export default {
          async fetch(request) {
            const url = new URL(request.url);
            if (url.origin !== 'https://api.presscart.invalid') {
              return Response.json(
                { error: 'unexpected origin: ' + url.origin },
                { status: 500 },
              );
            }
            if (request.headers.get('authorization') !== 'Bearer internal-token-placeholder') {
              return Response.json(
                { error: 'unexpected authorization header' },
                { status: 401 },
              );
            }
            if (request.headers.get('x-presscart-oauth-grant-id') !== 'test-oauth-grant') {
              return Response.json(
                { error: 'missing or unexpected x-presscart-oauth-grant-id header' },
                { status: 401 },
              );
            }
            if (url.pathname === '/teams' && request.method === 'GET') {
              return Response.json({
                records: [
                  {
                    id: '${TEAM_ID}',
                    slug: 'service-binding-team',
                    name: 'Service Binding Team',
                  },
                ],
                total_records: 1,
              });
            }
            if (url.pathname === '/teams/slug/slow-binding-team' && request.method === 'GET') {
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, 5000);
                request.signal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    resolve();
                  },
                  { once: true },
                );
              });
              return Response.json({
                id: '${TEAM_ID}',
                slug: 'slow-binding-team',
                name: 'Slow Binding Team',
                type: 'CLIENT',
              });
            }
            return Response.json({ error: 'not found' }, { status: 404 });
          },
        };
      `;

      const bindingMf = new Miniflare({
        host: '127.0.0.1',
        port: 0,
        log: bindingMiniflareLog,
        handleStructuredLogs(entry) {
          bindingWorkerdLogs.push(entry);
        },
        handleUncaughtError(error) {
          bindingUnhandledErrors.push(error);
        },
        workers: [
          {
            config: {
              name: wranglerConfig.name,
              compatibilityDate: wranglerConfig.compatibility_date,
              compatibilityFlags: wranglerConfig.compatibility_flags,
              manifest: {
                mainModule: 'worker.mjs',
                modules: {
                  'worker.mjs': { type: 'esm', contents: bundle.code },
                },
              },
              exports: {
                McpContainer: { type: 'durable-object', storage: 'sqlite' },
              },
              env: {
                MCP_CONTAINER: {
                  type: 'durable-object',
                  worker: wranglerConfig.name,
                  exportName: 'McpContainer',
                },
                PRESSCART_API: {
                  type: 'worker',
                  worker: 'presscart-api',
                },
                OAUTH_AUTHORIZE_LIMITER: {
                  type: 'rate-limit',
                  namespace: '3101',
                  simple: { limit: 60, period: 60 },
                },
                OAUTH_REGISTER_LIMITER: {
                  type: 'rate-limit',
                  namespace: '3102',
                  simple: { limit: 20, period: 60 },
                },
                OAUTH_TOKEN_LIMITER: {
                  type: 'rate-limit',
                  namespace: '3103',
                  simple: { limit: 120, period: 60 },
                },
                MCP_ALLOWED_HOSTS: { type: 'text', value: 'mcp.presscart.com,127.0.0.1,localhost' },
                MCP_DIRECTORY_PROFILES: { type: 'text', value: 'openai' },
                MCP_HOST: { type: 'text', value: '0.0.0.0' },
                MCP_INTERNAL_AUTH_TOKEN: { type: 'text', value: 'internal-token-placeholder' },
                MCP_OAUTH_AUDIENCE: { type: 'text', value: 'https://mcp.presscart.com/mcp' },
                MCP_OAUTH_ENABLED: { type: 'text', value: 'true' },
                MCP_OAUTH_ISSUER_URL: { type: 'text', value: mockServer.issuer },
                MCP_OAUTH_TRANSLATOR_ENABLED: { type: 'text', value: 'true' },
                MCP_OAUTH_UPSTREAM_TIMEOUT_MS: { type: 'text', value: '5000' },
                MCP_SERVER_URL: { type: 'text', value: 'https://mcp.presscart.com/mcp' },
                PRESSCART_API_TIMEOUT_MS: { type: 'text', value: '200' },
                // Deliberately unroutable public origin: succeeds ONLY when PRESSCART_API Service Binding is used.
                PRESSCART_API_URL: { type: 'text', value: 'https://api.presscart.invalid' },
              },
            },
          },
          {
            config: {
              name: 'presscart-api',
              compatibilityDate: wranglerConfig.compatibility_date,
              compatibilityFlags: ['enable_request_signal'],
              manifest: {
                mainModule: 'api.mjs',
                modules: {
                  'api.mjs': { type: 'esm', contents: mockApiWorkerSource },
                },
              },
            },
          },
        ],
      });

      try {
        await bindingMf.ready;

        // 7a. list_teams routes through PRESSCART_API Service Binding with auth + grant headers
        const bindingListRes = await bindingMf.dispatchFetch('https://mcp.presscart.com/mcp', {
          method: 'POST',
          headers: {
            host: 'mcp.presscart.com',
            authorization: `Bearer ${buyerToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
            'mcp-method': 'tools/call',
            'mcp-name': 'list_teams',
          },
          body: JSON.stringify(
            modernRequestBody('tools/call', { name: 'list_teams', arguments: {} }, 201),
          ),
        });
        assert.equal(bindingListRes.status, 200);
        const bindingListBody = (await readMcpResponseBody(bindingListRes)) as {
          result?: {
            isError?: boolean;
            structuredContent?: { records?: Array<{ id: string; slug: string; name: string }> };
          };
        };
        assert.notEqual(bindingListBody.result?.isError, true);
        assert.deepEqual(bindingListBody.result?.structuredContent?.records, [
          { id: TEAM_ID, slug: 'service-binding-team', name: 'Service Binding Team' },
        ]);

        // 7b. AbortSignal.timeout(...) works cleanly over PRESSCART_API Service Binding inside workerd
        const bindingTimeoutRes = await bindingMf.dispatchFetch('https://mcp.presscart.com/mcp', {
          method: 'POST',
          headers: {
            host: 'mcp.presscart.com',
            authorization: `Bearer ${buyerToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
            'mcp-method': 'tools/call',
            'mcp-name': 'get_team',
          },
          body: JSON.stringify(
            modernRequestBody(
              'tools/call',
              { name: 'get_team', arguments: { team_slug: 'slow-binding-team' } },
              202,
            ),
          ),
        });
        assert.equal(bindingTimeoutRes.status, 200);
        const bindingTimeoutBody = (await readMcpResponseBody(bindingTimeoutRes)) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        assert.equal(bindingTimeoutBody.result?.isError, true);
        assert.match(
          bindingTimeoutBody.result?.content?.[0]?.text ?? '',
          /timed out|temporarily unavailable/i,
        );

        assert.deepEqual(bindingUnhandledErrors, [], 'expected zero uncaught errors on Service Binding worker');
        assert.deepEqual(bindingMiniflareLog.errors, [], 'expected zero Miniflare errors on Service Binding worker');
        assert.deepEqual(bindingMiniflareLog.warnings, [], 'expected zero Miniflare warnings on Service Binding worker');
        const unexpectedBindingLogs = bindingWorkerdLogs.filter(
          entry => entry.level === 'error' || entry.level === 'warn',
        );
        assert.deepEqual(
          unexpectedBindingLogs,
          [],
          `expected zero unexpected workerd warnings/errors on Service Binding worker, got: ${JSON.stringify(unexpectedBindingLogs)}`,
        );
      } finally {
        await bindingMf.dispose();
      }
    });

    await t.test('asserts zero unexpected workerd runtime warnings, errors, NOSENTRY logs, or unhandled rejections', () => {
      assert.deepEqual(unhandledRejections, [], 'expected zero Node harness unhandled rejections');
      assert.deepEqual(uncaughtWorkerErrors, [], 'expected zero uncaught workerd errors');
      assert.deepEqual(miniflareLog.errors, [], 'expected zero Miniflare error logs');
      assert.deepEqual(miniflareLog.warnings, [], 'expected zero Miniflare warning logs');
      assert.ok(
        workerdLogs.some(entry => isExpectedWorkerdLog(entry)),
        'expected workerd log capture to observe the intentional OAuth 429 rate-limit warning',
      );

      const unexpectedLogs = workerdLogs.filter(entry => {
        if (isExpectedWorkerdLog(entry)) return false;
        if (/NOSENTRY|unhandled|uncaught/i.test(entry.message)) return true;
        return entry.level === 'error' || entry.level === 'warn';
      });
      assert.deepEqual(
        unexpectedLogs,
        [],
        `expected zero unexpected workerd warnings/errors/NOSENTRY logs, got: ${JSON.stringify(unexpectedLogs)}`,
      );
    });
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    await mf.dispose();
    await mockServer.close();
  }
});
