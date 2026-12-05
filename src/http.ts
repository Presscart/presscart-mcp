import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';

import { getRequestListener } from '@hono/node-server';

import { getProcessEnv } from './env.js';
import { createHttpApp } from './http-app.js';
import { isLoopbackIpAddress } from './oauth-router.js';
import { resolveRuntimeConfig } from './runtime-config.js';

const TOKEN_CACHE_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

const appEnv = getProcessEnv();
const runtime = resolveRuntimeConfig(appEnv);

const incomingByRequest = new WeakMap<Request, IncomingMessage>();

const httpApp = createHttpApp({
  host: runtime.host,
  mcpServerUrl: runtime.mcpServerUrl,
  allowedHosts: runtime.allowedHosts,
  allowedOrigins: runtime.allowedOrigins,
  sessionIdleTtlMs: appEnv.MCP_SESSION_IDLE_TTL_MS,
  presscartApiUrl: runtime.runtimeEnv.presscartApiUrl,
  presscartApiTimeoutMs: runtime.runtimeEnv.presscartApiTimeoutMs,
  runtimeEnv: runtime.runtimeEnv,
  directoryProfiles: runtime.directoryProfiles,
  oauth: runtime.oauth,
  openaiAppsChallengeToken: runtime.openaiAppsChallengeToken,
  analytics: runtime.analytics,
  resolveClientIp: request => resolveNodeClientIp(request, incomingByRequest.get(request)),
  isSecureRequest: request => isNodeRequestSecure(request, incomingByRequest.get(request)),
});

const requestListener = getRequestListener(
  (request, bindings) => {
    const incoming = 'incoming' in bindings ? (bindings.incoming as IncomingMessage) : undefined;
    if (incoming !== undefined) {
      incomingByRequest.set(request, incoming);
    }
    return httpApp.fetch(request, incoming?.url);
  },
  { overrideGlobalObjects: false },
);

const server = createServer((incoming, outgoing) => {
  // Validate Host before @hono/node-server constructs new URL(), so malformed Host headers
  // (e.g. userinfo, path, out-of-range port, obfuscated IPv4) receive 403 JSON-RPC consistently.
  const hostRejection = httpApp.validateHostHeader(incoming.headers.host);
  if (hostRejection !== undefined) {
    void writeWebResponse(hostRejection, outgoing);
    return;
  }
  void requestListener(incoming, outgoing);
});

const cleanupTimer = setInterval(
  () => httpApp.cleanupExpiredState(),
  TOKEN_CACHE_CLEANUP_INTERVAL_MS,
);
cleanupTimer.unref();

server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(
    `Presscart MCP server failed to listen on ${runtime.host}:${runtime.port}: ${error.message}`,
  );
  process.exit(1);
});

server.listen(runtime.port, runtime.host, () => {
  console.info(`Presscart MCP server listening on http://${runtime.host}:${runtime.port}/mcp`);
  if (runtime.analytics) {
    console.info('PostHog MCP analytics enabled.');
  }
  for (const profile of runtime.directoryProfiles) {
    console.info(`Directory profile "${profile.id}" mounted at ${profile.path}`);
  }
});

let shuttingDown = false;
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExitTimer = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();
  clearInterval(cleanupTimer);

  const serverClosed = new Promise<void>(resolve => {
    server.close(() => resolve());
  });

  await httpApp.close();

  try {
    await runtime.analytics?.shutdown();
  } catch (error) {
    const reason =
      error instanceof Error || error instanceof DOMException ? error.name : typeof error;
    console.warn(
      JSON.stringify({ message: 'Failed to shut down PostHog MCP analytics cleanly.', reason }),
    );
  }

  await serverClosed;
  clearTimeout(forceExitTimer);
  process.exit(0);
}

function resolveNodeClientIp(
  request: Request,
  incoming: IncomingMessage | undefined,
): string | undefined {
  // Trust 1 proxy hop (matching the previous Express `trust proxy: 1` behavior).
  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) {
    const rightmostHop = forwardedFor.split(',').at(-1)?.trim();
    if (rightmostHop) return rightmostHop;
  }
  return incoming?.socket.remoteAddress;
}

function isNodeRequestSecure(
  request: Request,
  incoming: IncomingMessage | undefined,
): boolean {
  if ((incoming?.socket as TLSSocket | undefined)?.encrypted === true) {
    return true;
  }
  const forwardedProto = request.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto === 'https') {
    return true;
  }
  return isLoopbackIpAddress(incoming?.socket.remoteAddress);
}

async function writeWebResponse(response: Response, outgoing: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const body = Buffer.from(await response.arrayBuffer());
  outgoing.writeHead(response.status, headers);
  outgoing.end(body);
}
