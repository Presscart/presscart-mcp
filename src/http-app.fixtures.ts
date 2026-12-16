import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { getRequestListener } from '@hono/node-server';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import type { Hono } from 'hono';

import type { HttpApp } from './http-app.js';
import { MODERN_PROTOCOL_VERSION } from './server-card.js';
import { isRecord } from './utils/is-record.js';

export const TEST_API_ORIGIN = 'https://api.presscart.test';

// Presscart API settings every createHttpApp test config needs.
export const TEST_PRESSCART_API_SETTINGS = {
  presscartApiUrl: TEST_API_ORIGIN,
  presscartApiTimeoutMs: 5_000,
};

export type ApiCall = { url: URL; method: string; headers: Headers };

// Stubs globalThis.fetch for the Presscart API origin only (the network boundary);
// requests to the local test server go through the real fetch.
export function stubPresscartApi(
  respond: (call: ApiCall) => Response | Promise<Response>,
): { calls: ApiCall[]; restore: () => void } {
  const originalFetch = globalThis.fetch;
  const calls: ApiCall[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== TEST_API_ORIGIN) return originalFetch(input, init);
    const call: ApiCall = { url, method: init?.method ?? 'GET', headers: new Headers(init?.headers) };
    calls.push(call);
    return respond(call);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

export function apiJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function isHttpApp(target: HttpApp | Hono): target is HttpApp {
  return 'validateHostHeader' in target && typeof target.validateHostHeader === 'function';
}

export async function listenOnLoopback(target: HttpApp | Hono) {
  const listener = getRequestListener(
    (request, bindings) => {
      const incoming = 'incoming' in bindings ? (bindings.incoming as IncomingMessage) : undefined;
      if (isHttpApp(target)) {
        return target.fetch(request, incoming?.url);
      }
      return target.fetch(request);
    },
    { overrideGlobalObjects: false },
  );

  const server = createServer((incoming, outgoing) => {
    if (isHttpApp(target)) {
      const hostRejection = target.validateHostHeader(incoming.headers.host);
      if (hostRejection !== undefined) {
        void writeWebResponse(hostRejection, outgoing);
        return;
      }
    }
    void listener(incoming, outgoing);
  });

  const port = await listenOnLoopbackPort(server);
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => closeServer(server),
  };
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

// Listens on a free loopback port and returns it; rejects if the server cannot bind.
export async function listenOnLoopbackPort(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return address.port;
}

export function closeServer(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close(error => (error ? reject(error) : resolve()));
  });
}

export type McpHttpResponse = { status: number; headers: Headers; body: unknown };

export async function sendMcp(
  base: string,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<McpHttpResponse> {
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: response.status, headers: response.headers, body: await readMcpBody(response) };
}

export function initializeRequest(id = 1, protocolVersion: string = LATEST_PROTOCOL_VERSION) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'presscart-http-test', version: '1.0.0' },
    },
  };
}

export function modernMcpBody(
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
        [CLIENT_CAPABILITIES_META_KEY]: {},
        [CLIENT_INFO_META_KEY]: { name: 'presscart-http-test', version: '1.0.0' },
        ...(typeof params._meta === 'object' && params._meta !== null ? params._meta : {}),
      },
    },
  };
}

export async function sendModernMcp(
  base: string,
  path: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  id = 1,
): Promise<McpHttpResponse> {
  const mcpName: Record<string, string> =
    method === 'tools/call' && typeof params.name === 'string'
      ? { 'mcp-name': params.name }
      : {};
  return sendMcp(base, path, {
    body: modernMcpBody(method, params, id),
    headers: {
      'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
      'mcp-method': method,
      ...mcpName,
      ...headers,
    },
  });
}

export function legacyProtocolHeaders(
  extra: Record<string, string> = {},
  protocolVersion: string | null = LATEST_PROTOCOL_VERSION,
) {
  return protocolVersion === null
    ? { ...extra }
    : { 'mcp-protocol-version': protocolVersion, ...extra };
}

export async function listToolNames(
  base: string,
  path: string,
  headers: Record<string, string> = {},
  protocolVersion: string | null = LATEST_PROTOCOL_VERSION,
) {
  const response = await sendMcp(base, path, {
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    headers: legacyProtocolHeaders(headers, protocolVersion),
  });
  if (response.status !== 200) {
    throw new Error(`tools/list on ${path} failed with ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return readResult(response.body, 'tools', 2).map(tool => {
    if (isRecord(tool) && typeof tool.name === 'string') {
      return tool.name;
    }
    throw new Error('tools/list returned a tool without a name');
  });
}

export function readResultObject(
  body: unknown,
  expectedId?: number | string,
): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new Error(`expected a JSON-RPC response object, got ${JSON.stringify(body)}`);
  }
  if (body.jsonrpc !== '2.0') {
    throw new Error(`expected jsonrpc "2.0", got ${JSON.stringify(body)}`);
  }
  if (expectedId !== undefined && body.id !== expectedId) {
    throw new Error(
      `expected JSON-RPC id ${JSON.stringify(expectedId)}, got ${JSON.stringify(body)}`,
    );
  }
  if (!('result' in body) || !isRecord(body.result)) {
    throw new Error(`expected a JSON-RPC result object, got ${JSON.stringify(body)}`);
  }
  return body.result;
}

export function readResult(
  body: unknown,
  key: string,
  expectedId?: number | string,
): unknown[] {
  const result = readResultObject(body, expectedId);
  if (!(key in result)) {
    throw new Error(`expected result.${key}, got ${JSON.stringify(result)}`);
  }
  const value: unknown = result[key];
  if (!Array.isArray(value)) throw new Error(`expected result.${key} to be an array`);
  return value;
}

async function readMcpBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return null;
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = text
      .split('\n')
      .filter(line => line.startsWith('data: '))
      .map(line => line.slice('data: '.length));
    const first = data[0];
    return first === undefined ? null : JSON.parse(first);
  }
  return JSON.parse(text);
}
