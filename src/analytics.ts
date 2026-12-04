import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  PostHog,
  instrument,
  type BeforeSendFn,
  type McpAnalytics,
  type MCPAnalyticsOptions,
  type UserIdentity,
} from '@posthog/mcp';

import { isRecord } from './utils/is-record.js';
import { sanitizeSensitiveFields } from './utils/sensitive-fields.js';
import type { AuthInfoLike } from './utils/tool-context.js';

const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';
const MAX_SERVER_BUILD_LENGTH = 256;
const MAX_ERROR_LOG_LENGTH = 300;
const MAX_TEAM_SLUG_LENGTH = 128;

const REDACTED_PLACEHOLDER = '[redacted]';

const REDACTED_ANALYTICS_KEYS = new Set([
  'content_base64',
  'google_doc_url',
  'brief_google_doc_url',
  'draft_google_doc_url',
]);

const GOOGLE_DOC_URL_PATTERN = /https?:\/\/docs\.google\.com\/[^\s"'\\<>]+/gi;
const TRUNCATED_REDACTED_JSON_FIELD_PATTERN =
  /"((?:brief_|draft_)?google_doc_url|content_base64)"\s*:\s*"[^"]*"?/gi;
const SENSITIVE_ERROR_PATTERNS = [
  /\bph[csx]_[A-Za-z0-9_-]+\b/g,
  /\bbearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /(https?:\/\/)([^/\s@]+@)/gi,
  /\?[^\s"']+/g,
];

export type PostHogMcpProfile = 'legacy' | 'openai' | 'claude-directory';

export type PostHogMcpClientConfig = {
  apiKey: string;
  host?: string;
  serverBuild?: string;
};

export type PostHogMcpAnalyticsClient = {
  readonly posthog: PostHog;
  readonly serverBuild?: string;
  flush: () => Promise<void>;
  shutdown: () => Promise<void>;
};

export type InstrumentPresscartMcpServerConfig = {
  profile: PostHogMcpProfile;
  getSessionAuthInfo?: (sessionId?: string) => AuthInfoLike | undefined;
};

export type AnalyticsCaptureEvent = Parameters<BeforeSendFn>[0];

type TrackedServerRegistry = {
  track: (server: McpServer, handle: McpAnalytics) => void;
  flushTracked: () => Promise<void>;
};

const clientRegistries = new WeakMap<PostHogMcpAnalyticsClient, TrackedServerRegistry>();

function createTrackedServerRegistry(): TrackedServerRegistry {
  const handles = new WeakMap<McpServer, McpAnalytics>();
  const serverRefs = new Set<WeakRef<McpServer>>();
  const finalizer = new FinalizationRegistry<WeakRef<McpServer>>(ref => {
    serverRefs.delete(ref);
  });

  return {
    track(server, handle) {
      if (handles.has(server)) return;
      handles.set(server, handle);
      const ref = new WeakRef(server);
      serverRefs.add(ref);
      finalizer.register(server, ref);
    },
    async flushTracked() {
      const activeHandles: McpAnalytics[] = [];
      for (const ref of serverRefs) {
        const server = ref.deref();
        if (!server) {
          serverRefs.delete(ref);
          continue;
        }
        const handle = handles.get(server);
        if (handle) {
          activeHandles.push(handle);
        }
      }
      if (activeHandles.length > 0) {
        await Promise.allSettled(activeHandles.map(handle => handle.flush()));
      }
    },
  };
}

export function createPostHogMcpClient(
  config: PostHogMcpClientConfig,
): PostHogMcpAnalyticsClient {
  const host = config.host ?? DEFAULT_POSTHOG_HOST;
  const serverBuild = normalizeServerBuild(config.serverBuild);
  const posthog = new PostHog(config.apiKey, { host });

  posthog.on('error', (error: unknown) => {
    try {
      console.warn(
        JSON.stringify({
          message: 'PostHog MCP analytics error.',
          error: sanitizePostHogError(error, config.apiKey),
        }),
      );
    } catch {
      // Analytics error logging must never interrupt MCP request handling.
    }
  });

  const registry = createTrackedServerRegistry();

  const client: PostHogMcpAnalyticsClient = {
    posthog,
    ...(serverBuild ? { serverBuild } : {}),
    async flush() {
      await registry.flushTracked();
      await posthog.flush();
    },
    async shutdown() {
      await registry.flushTracked();
      await posthog.shutdown();
    },
  };

  clientRegistries.set(client, registry);
  return client;
}

export function instrumentPresscartMcpServer(
  server: McpServer,
  client: PostHogMcpAnalyticsClient,
  config: InstrumentPresscartMcpServerConfig,
): McpAnalytics {
  const isLegacy = config.profile === 'legacy';

  const options: MCPAnalyticsOptions = {
    serverBuild: client.serverBuild,
    enableExceptionAutocapture: true,
    reportMissing: false,
    collectFeedback: false,
    // Directory profiles strictly avoid adding extra tool arguments or result text blocks.
    context: isLegacy,
    captureModel: isLegacy,
    enableConversationId: isLegacy,
    identify: async (request, extra): Promise<UserIdentity | null> => {
      const authInfo = resolveAuthInfo(extra, config.getSessionAuthInfo);
      const authExtra = isRecord(authInfo?.extra) ? authInfo.extra : undefined;

      if (isOAuthExtra(authExtra)) {
        const sub = readNonEmptyString(authExtra?.sub);
        if (!sub) return null;

        const name = readAccountDisplayName(authExtra);
        const email = readNonEmptyString(authExtra?.email);
        const teamId = readRequestArgumentString(request, 'team_id');

        return {
          distinctId: sub,
          properties: {
            ...(name ? { name } : {}),
            ...(email ? { email } : {}),
            auth_mode: 'oauth',
          },
          ...(teamId ? { groups: { team: teamId } } : {}),
        };
      }

      if (authExtra?.source === 'api_token') {
        const teamId = readNonEmptyString(authExtra.team_id);
        if (!teamId) return null;

        return {
          distinctId: `team:${teamId}`,
          properties: { auth_mode: 'api_token' },
          groups: { team: teamId },
        };
      }

      return null;
    },
    eventProperties: (request, extra) => {
      const authInfo = resolveAuthInfo(extra, config.getSessionAuthInfo);
      const authExtra = isRecord(authInfo?.extra) ? authInfo.extra : undefined;
      const authMode = resolveAuthMode(authExtra);
      const rawTeamSlug = readRequestArgumentString(request, 'team_slug');
      const teamSlug =
        rawTeamSlug && rawTeamSlug.length <= MAX_TEAM_SLUG_LENGTH ? rawTeamSlug : undefined;
      const teamId =
        readRequestArgumentString(request, 'team_id') ??
        (authMode === 'api_token' ? readNonEmptyString(authExtra?.team_id) : undefined);

      return {
        mcp_profile: config.profile,
        auth_mode: authMode,
        ...(teamSlug ? { team_slug: teamSlug } : {}),
        ...(teamId ? { team_id: teamId } : {}),
      };
    },
    beforeSend: event => sanitizeAnalyticsEvent(event, config.profile),
  };

  const handle = instrument(server, client.posthog, options);
  clientRegistries.get(client)?.track(server, handle);
  return handle;
}

export function sanitizeAnalyticsEvent(
  event: AnalyticsCaptureEvent,
  profile: PostHogMcpProfile,
): AnalyticsCaptureEvent {
  const properties: Record<string, unknown> = isRecord(event.properties)
    ? { ...event.properties }
    : {};

  try {
    if ('$mcp_parameters' in properties && properties.$mcp_parameters !== undefined) {
      properties.$mcp_parameters = sanitizeAnalyticsPayload(properties.$mcp_parameters, {
        parseJsonStrings: false,
      });
    }

    if (profile !== 'legacy') {
      delete properties.$mcp_response;
    } else if ('$mcp_response' in properties && properties.$mcp_response !== undefined) {
      properties.$mcp_response = sanitizeAnalyticsPayload(properties.$mcp_response, {
        parseJsonStrings: true,
      });
    }
  } catch {
    delete properties.$mcp_parameters;
    delete properties.$mcp_response;
  }

  return {
    ...event,
    properties,
  };
}

function sanitizeAnalyticsPayload(
  value: unknown,
  options: { parseJsonStrings: boolean },
  seen = new WeakSet<object>(),
): unknown {
  const redacted = stripRedactedAnalyticsValues(value, options, seen);
  return sanitizeSensitiveFields(redacted);
}

function stripRedactedAnalyticsValues(
  value: unknown,
  options: { parseJsonStrings: boolean },
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string') {
    return sanitizeAnalyticsString(value, options.parseJsonStrings, seen);
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      return value.map(item => stripRedactedAnalyticsValues(item, options, seen));
    } finally {
      seen.delete(value);
    }
  }

  if (!isRecord(value)) {
    return value;
  }

  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    const cleaned: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (isRedactedAnalyticsKey(key)) {
        continue;
      }
      cleaned[key] = stripRedactedAnalyticsValues(entryValue, options, seen);
    }
    return cleaned;
  } finally {
    seen.delete(value);
  }
}

function sanitizeAnalyticsString(
  value: string,
  parseJsonStrings: boolean,
  seen: WeakSet<object>,
): string {
  if (parseJsonStrings) {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed) || isRecord(parsed)) {
          const sanitized = sanitizeAnalyticsPayload(parsed, { parseJsonStrings: true }, seen);
          return JSON.stringify(sanitized);
        }
      } catch {
        // Fall through to string-level redaction (e.g. for truncated JSON payloads).
      }
    }
  }

  return value
    .replace(TRUNCATED_REDACTED_JSON_FIELD_PATTERN, `"$1":"${REDACTED_PLACEHOLDER}"`)
    .replace(GOOGLE_DOC_URL_PATTERN, REDACTED_PLACEHOLDER);
}

function toSnakeCase(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
}

function isRedactedAnalyticsKey(key: string): boolean {
  return REDACTED_ANALYTICS_KEYS.has(toSnakeCase(key));
}

function normalizeServerBuild(serverBuild: string | undefined): string | undefined {
  const trimmed = serverBuild?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_SERVER_BUILD_LENGTH);
}

function resolveAuthInfo(
  extra: Record<string, unknown> | undefined,
  getSessionAuthInfo: ((sessionId?: string) => AuthInfoLike | undefined) | undefined,
): AuthInfoLike | undefined {
  const directAuthInfo = extra && isAuthInfoLike(extra.authInfo) ? extra.authInfo : undefined;
  if (directAuthInfo) return directAuthInfo;

  const sessionId = typeof extra?.sessionId === 'string' ? extra.sessionId : undefined;
  return getSessionAuthInfo?.(sessionId);
}

function isAuthInfoLike(value: unknown): value is AuthInfoLike {
  return isRecord(value) && typeof value.token === 'string';
}

function isOAuthExtra(extra: Record<string, unknown> | undefined): boolean {
  return (
    extra?.source === 'mcp' ||
    typeof extra?.sub === 'string' ||
    typeof extra?.oauth_grant_id === 'string'
  );
}

function resolveAuthMode(
  extra: Record<string, unknown> | undefined,
): 'oauth' | 'api_token' | 'anonymous' {
  if (isOAuthExtra(extra)) return 'oauth';
  if (extra?.source === 'api_token') return 'api_token';
  return 'anonymous';
}

function readAccountDisplayName(extra: Record<string, unknown> | undefined): string | undefined {
  const explicitName = readNonEmptyString(extra?.name);
  if (explicitName) return explicitName;

  const parts = [readNonEmptyString(extra?.first_name), readNonEmptyString(extra?.last_name)].filter(
    (part): part is string => part !== undefined,
  );
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function readRequestArgumentString(
  request: { params?: { arguments?: Record<string, unknown> } },
  key: string,
): string | undefined {
  const args = request.params?.arguments;
  if (!isRecord(args)) return undefined;
  return readNonEmptyString(args[key]);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizePostHogError(error: unknown, apiKey: string): string {
  const raw =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === 'string'
        ? error
        : 'Unknown PostHog error';

  let sanitized = raw.replace(/\s+/g, ' ').trim();
  if (apiKey.length > 0) {
    sanitized = sanitized.split(apiKey).join(REDACTED_PLACEHOLDER);
  }
  for (const pattern of SENSITIVE_ERROR_PATTERNS) {
    sanitized = sanitized.replace(pattern, match =>
      match.includes('://') ? match.replace(/[^/\s@]+@/, `${REDACTED_PLACEHOLDER}@`) : REDACTED_PLACEHOLDER,
    );
  }

  return sanitized.length > MAX_ERROR_LOG_LENGTH
    ? `${sanitized.slice(0, MAX_ERROR_LOG_LENGTH - 3).trimEnd()}...`
    : sanitized;
}
