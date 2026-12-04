import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import {
  instrumentPresscartMcpServer,
  type PostHogMcpAnalyticsClient,
} from './analytics.js';
import { DIRECTORY_SERVER_INSTRUCTIONS } from './directory/instructions.js';
import { DIRECTORY_PROFILES, type DirectoryProfile } from './directory/policy.js';
import { registerDirectoryTools } from './directory/tools/index.js';
import { registerPresscartTools } from './tools/index.js';
import { isRecord } from './utils/is-record.js';
import type { ServerOptions } from './utils/tool-context.js';
import { PACKAGE_VERSION } from './version.js';

type RequestHandler = (request: unknown, extra: unknown) => Promise<unknown>;

type CachedToolsListResult = {
  tools: ReadonlyArray<Record<string, unknown>>;
  [key: string]: unknown;
};

const staticToolsListCache = new Map<string, CachedToolsListResult>();

export function createPresscartMcpServer(
  options: ServerOptions = {},
  analytics?: PostHogMcpAnalyticsClient,
) {
  const server = new McpServer({
    name: 'presscart',
    version: PACKAGE_VERSION,
  });

  registerPresscartTools(server, options);
  // Wrap the SDK's static tools/list schema compilation before @posthog/mcp wraps tools/list,
  // so repeated sessions reuse compiled JSON schemas while PostHog still observes every listing.
  cacheStaticToolsList(server, 'legacy');

  if (analytics) {
    instrumentPresscartMcpServer(server, analytics, {
      profile: 'legacy',
      getSessionAuthInfo: options.getSessionAuthInfo,
    });
  }

  return server;
}

export function createDirectoryMcpServer(
  profile: DirectoryProfile,
  options: ServerOptions = {},
  analytics?: PostHogMcpAnalyticsClient,
) {
  const server = new McpServer(
    {
      name: 'presscart',
      version: PACKAGE_VERSION,
    },
    { instructions: DIRECTORY_SERVER_INSTRUCTIONS },
  );

  registerDirectoryTools(server, profile, options);
  if (profile === DIRECTORY_PROFILES[profile.id]) {
    cacheStaticToolsList(server, `${profile.id}:${profile.tools.join(',')}`);
  }

  if (analytics) {
    instrumentPresscartMcpServer(server, analytics, {
      profile: profile.id,
      getSessionAuthInfo: options.getSessionAuthInfo,
    });
  }

  return server;
}

function cacheStaticToolsList(server: McpServer, cacheKey: string) {
  const handlers = getRequestHandlers(server);
  const originalHandler = handlers?.get('tools/list');
  if (!handlers || !originalHandler) return;

  handlers.set('tools/list', async (request, extra) => {
    if (hasCursor(request)) {
      return originalHandler(request, extra);
    }

    let cached = staticToolsListCache.get(cacheKey);
    if (!cached) {
      const result = await originalHandler(request, extra);
      if (!isCachedToolsListResult(result)) {
        return result;
      }
      cached = result;
      staticToolsListCache.set(cacheKey, cached);
    }

    return cloneToolsListResult(cached);
  });
}

function getRequestHandlers(server: McpServer): Map<string, RequestHandler> | undefined {
  const lowLevel: unknown = server.server;
  if (!isRecord(lowLevel) || !(lowLevel._requestHandlers instanceof Map)) {
    return undefined;
  }
  return lowLevel._requestHandlers as Map<string, RequestHandler>;
}

function hasCursor(request: unknown): boolean {
  return isRecord(request) && isRecord(request.params) && request.params.cursor !== undefined;
}

function isCachedToolsListResult(value: unknown): value is CachedToolsListResult {
  return (
    isRecord(value) &&
    Array.isArray(value.tools) &&
    value.tools.every(tool => isRecord(tool))
  );
}

function cloneToolsListResult(result: CachedToolsListResult): CachedToolsListResult {
  return {
    ...result,
    tools: result.tools.map(tool => ({ ...tool })),
  };
}
