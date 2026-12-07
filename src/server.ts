import { McpServer, type ListToolsResult } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import type { McpAnalytics } from '@posthog/mcp';

import {
  instrumentPresscartMcpServer,
  type PostHogMcpAnalyticsClient,
  type PostHogMcpProfile,
} from './analytics.js';
import { DIRECTORY_SERVER_INSTRUCTIONS } from './directory/instructions.js';
import { DIRECTORY_PROFILES, type DirectoryProfile } from './directory/policy.js';
import { registerDirectoryTools } from './directory/tools/index.js';
import { CANONICAL_SERVER_INSTRUCTIONS, getPresscartSkillsCatalog } from './skills/index.js';
import {
  PUBLISHER_ONLY_TOOL_NAMES,
  registerPresscartTools,
  resolveToolCatalogMode,
} from './tools/index.js';
import { isRecord } from './utils/is-record.js';
import type { ServerOptions } from './utils/tool-context.js';
import { PACKAGE_VERSION } from './version.js';

export type McpExchangeTracker = {
  setAnalyticsHandle: (handle: McpAnalytics) => void;
  trackHandler: (promise: Promise<unknown>) => void;
};

export type CreateMcpServerOptions = ServerOptions & {
  skillsCatalog?: SkillCatalog;
  exchangeTracker?: McpExchangeTracker;
};

type RequestHandler = (request: unknown, extra: unknown) => Promise<unknown>;

type CachedToolsListResult = {
  tools: ReadonlyArray<Record<string, unknown>>;
  [key: string]: unknown;
};

type RegisteredToolSnapshot = {
  name: string;
  title: unknown;
  description: unknown;
  inputSchema: unknown;
  outputSchema: unknown;
  annotations: unknown;
  execution: unknown;
  meta: unknown;
  enabled: unknown;
};

type CachedToolMetadata = {
  name: string;
  title: unknown;
  description: unknown;
};

type CachedToolsListEntry = {
  toolMetadata: ReadonlyArray<CachedToolMetadata>;
  result: CachedToolsListResult;
};

const staticToolsListCache = new Map<string, CachedToolsListEntry>();

export function createPresscartMcpServer(
  options: CreateMcpServerOptions = {},
  analytics?: PostHogMcpAnalyticsClient,
): McpServer {
  const mode = resolveToolCatalogMode(options.hasPublisherTeam);
  const server = new McpServer(
    {
      name: 'presscart',
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: { listChanged: false },
        ...(options.skillsCatalog ? { resources: { listChanged: false } } : {}),
      },
      instructions: CANONICAL_SERVER_INSTRUCTIONS,
      cacheHints: {
        'server/discover': { ttlMs: 300_000, cacheScope: 'public' },
        'tools/list': { ttlMs: 60_000, cacheScope: 'private' },
      },
    },
  );

  registerPresscartTools(server, options);
  // Attach Skills ONLY on canonical /mcp before connecting, instrumentation, and handler tracking.
  options.skillsCatalog?.attach(server);
  // Wrap the SDK's static tools/list schema compilation via setRequestHandler BEFORE @posthog/mcp
  // wraps tools/list, so repeated sessions reuse compiled JSON schemas, Server._wrapHandler still
  // attaches cacheHints on 2026-07-28 responses, and PostHog still observes every listing.
  // In buyer-only ('client') mode, publisher-only tools are hidden from tools/list only so direct
  // tools/call remains available for live backend permission enforcement.
  cacheStaticToolsList(
    server,
    `legacy:${mode}`,
    mode === 'client' ? PUBLISHER_ONLY_TOOL_NAMES : undefined,
  );
  attachAnalyticsAndTracker(server, 'legacy', options, analytics);

  return server;
}

export async function createPresscartMcpServerWithSkills(
  options: CreateMcpServerOptions = {},
  analytics?: PostHogMcpAnalyticsClient,
): Promise<McpServer> {
  const skillsCatalog =
    options.skillsCatalog ??
    (await getPresscartSkillsCatalog(resolveToolCatalogMode(options.hasPublisherTeam)));
  return createPresscartMcpServer(
    {
      ...options,
      skillsCatalog,
    },
    analytics,
  );
}

export function createDirectoryMcpServer(
  profile: DirectoryProfile,
  options: CreateMcpServerOptions = {},
  analytics?: PostHogMcpAnalyticsClient,
): McpServer {
  const server = new McpServer(
    {
      name: 'presscart',
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: { listChanged: false },
      },
      instructions: DIRECTORY_SERVER_INSTRUCTIONS,
      cacheHints: {
        'server/discover': { ttlMs: 300_000, cacheScope: 'public' },
        'tools/list': { ttlMs: 300_000, cacheScope: 'public' },
      },
    },
  );

  registerDirectoryTools(server, profile, options);
  if (profile === DIRECTORY_PROFILES[profile.id]) {
    cacheStaticToolsList(server, `${profile.id}:${profile.tools.join(',')}`);
  }
  attachAnalyticsAndTracker(server, profile.id, options, analytics);

  return server;
}

function attachAnalyticsAndTracker(
  server: McpServer,
  profile: PostHogMcpProfile,
  options: CreateMcpServerOptions,
  analytics?: PostHogMcpAnalyticsClient,
): void {
  if (analytics) {
    const handle = instrumentPresscartMcpServer(server, analytics, {
      profile,
      getSessionAuthInfo: options.getSessionAuthInfo,
    });
    options.exchangeTracker?.setAnalyticsHandle(handle);
  }

  if (options.exchangeTracker) {
    installExchangeTracker(server, options.exchangeTracker);
  }
}

function cacheStaticToolsList(
  server: McpServer,
  cacheKey: string,
  omittedToolNames?: ReadonlySet<string>,
) {
  const handlers = getRequestHandlers(server);
  const originalHandler = handlers?.get('tools/list');
  const baselineSnapshot = getRegisteredToolSnapshots(server);
  if (!handlers || !originalHandler) return;

  server.server.setRequestHandler('tools/list', async (request, extra) => {
    if (!baselineSnapshot || hasCursor(request)) {
      return filterToolsListResult(
        await originalHandler(request, extra),
        omittedToolNames,
      ) as ListToolsResult;
    }

    const currentSnapshot = getRegisteredToolSnapshots(server);
    if (!currentSnapshot || !sameToolSnapshots(currentSnapshot, baselineSnapshot)) {
      return filterToolsListResult(
        await originalHandler(request, extra),
        omittedToolNames,
      ) as ListToolsResult;
    }

    let cached = staticToolsListCache.get(cacheKey);
    if (cached && !sameToolMetadata(cached.toolMetadata, currentSnapshot)) {
      return filterToolsListResult(
        await originalHandler(request, extra),
        omittedToolNames,
      ) as ListToolsResult;
    }

    if (!cached) {
      const result = await originalHandler(request, extra);
      if (!isCachedToolsListResult(result)) {
        return result as ListToolsResult;
      }
      const filteredResult = filterToolsListResult(result, omittedToolNames);
      if (!isCachedToolsListResult(filteredResult)) {
        return filteredResult as ListToolsResult;
      }
      cached = {
        toolMetadata: currentSnapshot.map(({ name, title, description }) => ({
          name,
          title,
          description,
        })),
        result: cloneToolsListResult(filteredResult),
      };
      staticToolsListCache.set(cacheKey, cached);
    }

    return cloneToolsListResult(cached.result) as ListToolsResult;
  });
}

function filterToolsListResult(
  result: unknown,
  omittedToolNames?: ReadonlySet<string>,
): unknown {
  if (!omittedToolNames || omittedToolNames.size === 0 || !isCachedToolsListResult(result)) {
    return result;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(result)) {
    copy[key] = result[key];
  }
  copy.tools = result.tools
    .filter(tool => typeof tool.name !== 'string' || !omittedToolNames.has(tool.name))
    .map(tool => ({ ...tool }));
  return copy as CachedToolsListResult;
}

function installExchangeTracker(server: McpServer, tracker: McpExchangeTracker) {
  const handlers = getRequestHandlers(server);
  if (!handlers) return;

  for (const [method, handler] of [...handlers.entries()]) {
    handlers.set(method, wrapTrackedHandler(handler, tracker));
  }

  const lowLevel = server.server as unknown as {
    setRequestHandler?: (...args: unknown[]) => unknown;
  };
  if (typeof lowLevel.setRequestHandler === 'function') {
    const originalSetRequestHandler = lowLevel.setRequestHandler.bind(server.server);
    lowLevel.setRequestHandler = (...args: unknown[]) => {
      const result = originalSetRequestHandler(...args);
      const method = typeof args[0] === 'string' ? args[0] : undefined;
      if (method !== undefined) {
        const registered = handlers.get(method);
        if (registered) {
          handlers.set(method, wrapTrackedHandler(registered, tracker));
        }
      }
      return result;
    };
  }
}

function wrapTrackedHandler(
  handler: RequestHandler,
  tracker: McpExchangeTracker,
): RequestHandler {
  return (request, extra) => {
    let invocation: Promise<unknown>;
    try {
      invocation = Promise.resolve(handler(request, extra));
    } catch (error) {
      const rejected = Promise.reject(error);
      tracker.trackHandler(
        rejected.then(
          () => undefined,
          () => undefined,
        ),
      );
      return rejected;
    }

    tracker.trackHandler(
      invocation.then(
        () => undefined,
        () => undefined,
      ),
    );
    return invocation;
  };
}

function getRegisteredToolSnapshots(server: McpServer): RegisteredToolSnapshot[] | undefined {
  const registeredTools = (
    server as unknown as { _registeredTools?: Record<string, unknown> }
  )._registeredTools;
  if (!isRecord(registeredTools)) {
    return undefined;
  }
  const snapshots: RegisteredToolSnapshot[] = [];
  for (const name of Object.keys(registeredTools)) {
    const entry = registeredTools[name];
    if (!isRecord(entry)) {
      return undefined;
    }
    if (entry.enabled === false) continue;
    snapshots.push({
      name,
      title: entry.title,
      description: entry.description,
      inputSchema: entry.inputSchema,
      outputSchema: entry.outputSchema,
      annotations: entry.annotations,
      execution: entry.execution,
      meta: entry._meta,
      enabled: entry.enabled,
    });
  }
  return snapshots;
}

function sameToolSnapshots(
  a: ReadonlyArray<RegisteredToolSnapshot>,
  b: ReadonlyArray<RegisteredToolSnapshot>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      !left ||
      !right ||
      left.name !== right.name ||
      left.title !== right.title ||
      left.description !== right.description ||
      left.inputSchema !== right.inputSchema ||
      left.outputSchema !== right.outputSchema ||
      left.annotations !== right.annotations ||
      left.execution !== right.execution ||
      left.meta !== right.meta ||
      left.enabled !== right.enabled
    ) {
      return false;
    }
  }
  return true;
}

function sameToolMetadata(
  a: ReadonlyArray<CachedToolMetadata>,
  b: ReadonlyArray<RegisteredToolSnapshot>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      !left ||
      !right ||
      left.name !== right.name ||
      left.title !== right.title ||
      left.description !== right.description
    ) {
      return false;
    }
  }
  return true;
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
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(result)) {
    copy[key] = result[key];
  }
  copy.tools = result.tools.map(tool => ({ ...tool }));
  return copy as CachedToolsListResult;
}
