import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';

import { SERVER_CARD_WELL_KNOWN_PATH } from './http-path.js';
import { utf8ByteLength } from './utils/base64.js';
import { sha256Base64Url } from './utils/crypto.js';
import { PACKAGE_VERSION } from './version.js';

// MCP Server Card (SEP-2127, experimental-ext-server-card docs/discovery.md): public, pre-connection
// metadata served at `<streamable-http-url>/server-card` and `/.well-known/mcp/server-card.json`.
// It names the server, its endpoint and the protocol versions it speaks, and nothing else: tools
// are listed at runtime per user, never here.
export const SERVER_CARD_PATH_SUFFIX = '/server-card';
export { SERVER_CARD_WELL_KNOWN_PATH };
export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const SERVER_CARD_PROTOCOL_VERSIONS: readonly string[] = Object.freeze(
  (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(MODERN_PROTOCOL_VERSION)
    ? [...SUPPORTED_PROTOCOL_VERSIONS]
    : [MODERN_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS],
);

const SERVER_CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
const SERVER_CARD_ALLOW_METHODS = 'GET, HEAD, OPTIONS';

export type ServerCard = {
  $schema: string;
  name: string;
  version: string;
  description: string;
  title: string;
  websiteUrl: string;
  repository: { url: string; source: string };
  remotes: Array<{ type: 'streamable-http'; url: string; supportedProtocolVersions: string[] }>;
};

/** The card for the canonical endpoint; identity matches server.json so registry and card agree. */
export function buildServerCard(mcpServerUrl: URL): ServerCard {
  return {
    $schema: SERVER_CARD_SCHEMA,
    name: 'com.presscart/presscart',
    version: PACKAGE_VERSION,
    // The schema caps this at 100 characters.
    description: 'Browse Presscart publications and manage media placement campaigns, orders and articles.',
    title: 'Presscart',
    websiteUrl: 'https://docs.presscart.com/ai/mcp-server',
    repository: { url: 'https://github.com/Presscart/presscart-mcp', source: 'github' },
    remotes: [
      {
        type: 'streamable-http',
        url: mcpServerUrl.href,
        supportedProtocolVersions: [...SERVER_CARD_PROTOCOL_VERSIONS],
      },
    ],
  };
}

/**
 * Web-Standard handler with the discovery doc's headers: open CORS (the card is public and
 * read-only), an hour of caching, and a lazily cached SHA-256 ETag that answers matching
 * `If-None-Match` with 304.
 */
export function createServerCardHandler(
  mcpServerUrl: URL,
): (request: Request) => Promise<Response> {
  const body = JSON.stringify(buildServerCard(mcpServerUrl));
  const bodyByteLength = String(utf8ByteLength(body));
  let etagPromise: Promise<string> | undefined;

  const getEtag = (): Promise<string> => {
    if (etagPromise === undefined) {
      etagPromise = sha256Base64Url(body).then(digest => `"${digest.slice(0, 27)}"`);
    }
    return etagPromise;
  };

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    const etag = await getEtag();
    const headers = new Headers({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': SERVER_CARD_ALLOW_METHODS,
      'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
      'Access-Control-Expose-Headers': 'ETag',
      'Cache-Control': 'public, max-age=3600',
      ETag: etag,
    });

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (method !== 'GET' && method !== 'HEAD') {
      headers.set('Allow', SERVER_CARD_ALLOW_METHODS);
      headers.set('Content-Type', 'application/json; charset=utf-8');
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers,
      });
    }

    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers });
    }

    headers.set('Content-Type', SERVER_CARD_MEDIA_TYPE);
    headers.set('Content-Length', bodyByteLength);
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }

    return new Response(body, { status: 200, headers });
  };
}

function matchesIfNoneMatch(headerValue: string, etag: string): boolean {
  for (const rawTag of headerValue.split(',')) {
    const tag = rawTag.trim();
    if (tag === '*') return true;
    const normalized = tag.startsWith('W/') ? tag.slice(2) : tag;
    if (normalized === etag) return true;
  }
  return false;
}
