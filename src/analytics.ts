import type { McpServer } from '@modelcontextprotocol/server';
import {
  PostHog,
  instrument,
  type BeforeSendFn,
  type McpAnalytics,
  type MCPAnalyticsOptions,
  type UserIdentity,
} from '@posthog/mcp';

import { teamSlugSchema } from './tools/schemas.js';
import { isRecord } from './utils/is-record.js';
import { sanitizeSensitiveFields, toSnakeCase } from './utils/sensitive-fields.js';
import {
  containsSensitiveErrorText,
  EMAIL_ADDRESS_PATTERN,
  REDACTED_PLACEHOLDER,
  SHARED_CREDENTIAL_REPLACEMENTS,
  type SensitiveTextReplacement,
} from './utils/sensitive-text.js';
import type { AuthInfoLike } from './utils/tool-context.js';

const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_SERVER_BUILD_LENGTH = 256;
const MAX_ERROR_LOG_LENGTH = 300;

const REDACTED_TRUNCATED_JSON_PLACEHOLDER = '[redacted_truncated_json]';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UNSAFE_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SAFE_STACK_FRAME_KEYS = new Set([
  'platform',
  'filename',
  'abs_path',
  'function',
  'module',
  'lineno',
  'colno',
  'in_app',
  'instruction_addr',
  'addr_mode',
  'chunk_id',
]);

const REDACTED_ANALYTICS_KEYS = new Set([
  'content_base64',
  'google_doc_url',
  'brief_google_doc_url',
  'draft_google_doc_url',
  'staged_brief_google_doc_url',
  'staged_draft_google_doc_url',
  'note',
  'notes',
  'review_notes',
  'publisher_notes',
  'original_text',
]);

const REDACTED_RESPONSE_TOOL_NAMES = new Set([
  'get_article_compliance_check',
  'start_article_compliance_check',
  'request_compliance_check_review',
]);

const REDACTED_INTENT_TOOL_NAMES = new Set([
  'request_compliance_check_review',
]);

const GOOGLE_DOC_URL_PATTERN =
  /(?:(?:https?:)?\/\/(?:[^\s"'\\<>/@]+@)?|(?<![A-Za-z0-9._@-]))docs\.google\.com(?::\d+)?(?:[/?#][^\s"'\\<>]*|(?![A-Za-z0-9:-]|\.[A-Za-z0-9-]))/gi;

const SANITIZED_TEXT_EVENT_PROPERTIES = [
  '$mcp_intent',
  '$mcp_client_user_agent',
  '$mcp_vendor_client',
] as const;

const SENSITIVE_TEXT_REPLACEMENTS: ReadonlyArray<SensitiveTextReplacement> = [
  {
    pattern:
      /"((?:(?:staged_)?(?:brief_|draft_))?google_doc_url|content_base64|(?:[a-z0-9_]+_)?notes?)"\s*:\s*"(?:\\.|[^"\\])*"?/gi,
    replacement: `"$1":"${REDACTED_PLACEHOLDER}"`,
  },
  {
    pattern: GOOGLE_DOC_URL_PATTERN,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /https?:\/\/checkout\.stripe\.com\/[^\s"'\\<>]+/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /("?checkout_(?:link|url)"?(?:\s*[:=]\s*|\s+)["']?)https?:\/\/[^\s"'\\<>]+/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  ...SHARED_CREDENTIAL_REPLACEMENTS,
  {
    pattern: EMAIL_ADDRESS_PATTERN,
    replacement: REDACTED_PLACEHOLDER,
  },
];

const ERROR_QUERY_STRING_PATTERN = /\?[^\s"']+/g;

export type PostHogMcpProfile = 'legacy' | 'openai' | 'claude-directory';

export type PostHogMcpClientConfig = {
  apiKey: string;
  host?: string;
  serverBuild?: string;
  edgeMode?: boolean;
};

export type PostHogMcpAnalyticsClient = {
  readonly posthog: PostHog;
  readonly serverBuild?: string;
  flush: () => Promise<void>;
  shutdown: (timeoutMs?: number) => Promise<void>;
};

export type InstrumentPresscartMcpServerConfig = {
  profile: PostHogMcpProfile;
  getSessionAuthInfo?: (sessionId?: string) => AuthInfoLike | undefined;
};

export type AnalyticsCaptureEvent = Parameters<BeforeSendFn>[0];

type TrackedServerRegistry = {
  track: (server: McpServer, handle: McpAnalytics) => void;
  hasTracked: () => boolean;
  flushTracked: () => Promise<void>;
  createRequestPostHog?: () => PostHog;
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
    hasTracked() {
      return serverRefs.size > 0;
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

function createPostHogInstance(
  apiKey: string,
  host: string,
  edgeMode: boolean,
): PostHog {
  const posthog = new PostHog(
    apiKey,
    edgeMode ? { host, flushAt: 1, flushInterval: 0 } : { host },
  );

  posthog.on('error', (error: unknown) => {
    try {
      console.warn(
        JSON.stringify({
          message: 'PostHog MCP analytics error.',
          error: sanitizePostHogError(error, apiKey),
        }),
      );
    } catch {
      // Analytics error logging must never interrupt MCP request handling.
    }
  });

  return posthog;
}

export function createPostHogMcpClient(
  config: PostHogMcpClientConfig,
): PostHogMcpAnalyticsClient {
  const host = config.host ?? DEFAULT_POSTHOG_HOST;
  const serverBuild = normalizeServerBuild(config.serverBuild);
  const edgeMode = config.edgeMode === true;
  // In edgeMode (Cloudflare Workers / workerd), every request gets its own per-request PostHog
  // instance via registry.createRequestPostHog(), so skip eagerly constructing an unused shared
  // PostHog client unless a caller explicitly accesses `client.posthog`.
  let sharedPostHog: PostHog | undefined = edgeMode
    ? undefined
    : createPostHogInstance(config.apiKey, host, false);

  const getSharedPostHog = (): PostHog => {
    if (!sharedPostHog) {
      sharedPostHog = createPostHogInstance(config.apiKey, host, edgeMode);
    }
    return sharedPostHog;
  };

  const registry = createTrackedServerRegistry();
  if (edgeMode) {
    // In Cloudflare Workers (workerd), each request runs inside its own IoContext.
    // Creating a lightweight per-request PostHog instance (flushAt: 1, flushInterval: 0)
    // avoids cross-request flushPromise/queue sharing and IoContext isolation hazards.
    registry.createRequestPostHog = () => createPostHogInstance(config.apiKey, host, true);
  }

  const client: PostHogMcpAnalyticsClient = {
    get posthog() {
      return getSharedPostHog();
    },
    ...(serverBuild ? { serverBuild } : {}),
    async flush() {
      await registry.flushTracked();
      if (sharedPostHog) {
        await sharedPostHog.flush();
      }
    },
    async shutdown(timeoutMs?: number) {
      const shutdownTimeoutMs =
        timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0
          ? timeoutMs
          : DEFAULT_SHUTDOWN_TIMEOUT_MS;
      if (!registry.hasTracked()) {
        if (sharedPostHog) {
          await sharedPostHog.shutdown(shutdownTimeoutMs);
        }
        return;
      }
      const deadline = Date.now() + shutdownTimeoutMs;
      await raceWithTimeout(registry.flushTracked(), shutdownTimeoutMs);
      const remainingMs = Math.max(0, deadline - Date.now());
      if (sharedPostHog) {
        await sharedPostHog.shutdown(remainingMs);
      }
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
        const validTeamId = parseValidUuid(readRequestArgument(request, 'team_id'));

        return {
          distinctId: sub,
          properties: {
            ...(name ? { name } : {}),
            ...(email ? { email } : {}),
            auth_mode: 'oauth',
          },
          // Always return `groups` explicitly so @posthog/mcp's mergeIdentities
          // (`next.groups ?? previous.groups`) clears any prior team group when
          // a subsequent request omits or fails validation for team_id.
          groups: validTeamId ? { team: validTeamId } : {},
        };
      }

      if (authExtra?.source === 'api_token') {
        const teamId = parseValidUuid(authExtra.team_id);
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
      const teamSlug = parseValidTeamSlug(readRequestArgument(request, 'team_slug'));
      const verifiedApiTokenTeamId =
        authMode === 'api_token' ? parseValidUuid(authExtra?.team_id) : undefined;
      // On api_token sessions, always trust the verified authExtra.team_id over caller args.
      const teamId =
        authMode === 'api_token'
          ? verifiedApiTokenTeamId
          : parseValidUuid(readRequestArgument(request, 'team_id'));

      return {
        mcp_profile: config.profile,
        auth_mode: authMode,
        ...(teamSlug ? { team_slug: teamSlug } : {}),
        ...(teamId ? { team_id: teamId } : {}),
      };
    },
    beforeSend: event => sanitizeAnalyticsEvent(event, config.profile),
  };

  const registry = clientRegistries.get(client);
  const targetPostHog = registry?.createRequestPostHog?.() ?? client.posthog;
  const handle = instrument(server, targetPostHog, options);
  registry?.track(server, handle);
  return handle;
}

export function sanitizeAnalyticsEvent(
  event: AnalyticsCaptureEvent,
  profile: PostHogMcpProfile,
): AnalyticsCaptureEvent {
  const properties: Record<string, unknown> = {};
  if (isRecord(event.properties)) {
    for (const key of Object.keys(event.properties)) {
      if (!Object.hasOwn(event.properties, key) || isUnsafePrototypeKey(key)) {
        continue;
      }
      setOwnProperty(properties, key, event.properties[key]);
    }
  }

  const isDirectoryProfile = profile !== 'legacy';
  const toolName =
    typeof properties.$mcp_tool_name === 'string' ? properties.$mcp_tool_name : undefined;

  try {
    if (toolName !== undefined && REDACTED_INTENT_TOOL_NAMES.has(toolName)) {
      delete properties.$mcp_intent;
    }

    for (const key of SANITIZED_TEXT_EVENT_PROPERTIES) {
      if (key in properties && properties[key] !== undefined) {
        if (typeof properties[key] === 'string') {
          properties[key] = sanitizeSensitiveText(properties[key]);
        } else {
          delete properties[key];
        }
      }
    }

    if ('team_id' in properties) {
      const validTeamId = parseValidUuid(properties.team_id);
      if (validTeamId) {
        properties.team_id = validTeamId;
      } else {
        delete properties.team_id;
      }
    }

    if ('team_slug' in properties) {
      const validTeamSlug = parseValidTeamSlug(properties.team_slug);
      if (validTeamSlug) {
        properties.team_slug = validTeamSlug;
      } else {
        delete properties.team_slug;
      }
    }

    if ('$groups' in properties) {
      const isOAuthError =
        properties.auth_mode === 'oauth' &&
        (event.event === '$exception' || properties.$mcp_is_error === true);

      if (isOAuthError || !isRecord(properties.$groups)) {
        delete properties.$groups;
      } else {
        const sanitizedGroups = sanitizeGroupsRecord(properties.$groups);
        if (sanitizedGroups) {
          properties.$groups = sanitizedGroups;
        } else {
          delete properties.$groups;
        }
      }
    }

    if ('$mcp_parameters' in properties && properties.$mcp_parameters !== undefined) {
      properties.$mcp_parameters = sanitizeAnalyticsPayload(properties.$mcp_parameters, {
        parseJsonStrings: false,
      });
    }

    if (isDirectoryProfile) {
      delete properties.$mcp_input_requests;
      delete properties.$mcp_input_responses;
      delete properties.$mcp_input_request_methods;
    } else {
      if ('$mcp_input_requests' in properties && properties.$mcp_input_requests !== undefined) {
        properties.$mcp_input_requests = sanitizeAnalyticsPayload(properties.$mcp_input_requests, {
          parseJsonStrings: true,
        });
      }
      if ('$mcp_input_responses' in properties && properties.$mcp_input_responses !== undefined) {
        properties.$mcp_input_responses = sanitizeAnalyticsPayload(
          properties.$mcp_input_responses,
          {
            parseJsonStrings: true,
          },
        );
      }
    }

    if (
      isDirectoryProfile ||
      (toolName !== undefined && REDACTED_RESPONSE_TOOL_NAMES.has(toolName))
    ) {
      delete properties.$mcp_response;
    } else if ('$mcp_response' in properties && properties.$mcp_response !== undefined) {
      properties.$mcp_response = sanitizeAnalyticsResponse(properties.$mcp_response);
    }

    if (isDirectoryProfile) {
      delete properties.$mcp_error_message;
    } else if ('$mcp_error_message' in properties && properties.$mcp_error_message !== undefined) {
      if (typeof properties.$mcp_error_message === 'string') {
        properties.$mcp_error_message = sanitizeSensitiveText(properties.$mcp_error_message);
      } else {
        delete properties.$mcp_error_message;
      }
    }

    if ('$exception_list' in properties && properties.$exception_list !== undefined) {
      const sanitizedList = sanitizeExceptionList(properties.$exception_list, isDirectoryProfile);
      if (sanitizedList) {
        properties.$exception_list = sanitizedList;
      } else {
        delete properties.$exception_list;
      }
    }
  } catch {
    for (const key of SANITIZED_TEXT_EVENT_PROPERTIES) {
      delete properties[key];
    }
    delete properties.team_id;
    delete properties.team_slug;
    delete properties.$groups;
    delete properties.$mcp_parameters;
    delete properties.$mcp_input_requests;
    delete properties.$mcp_input_responses;
    delete properties.$mcp_input_request_methods;
    delete properties.$mcp_response;
    delete properties.$mcp_error_message;
    delete properties.$exception_list;
  }

  return {
    ...event,
    properties,
  };
}

function withCycleGuard<T extends object, R, F>(
  value: T,
  seen: WeakSet<object>,
  fallback: F,
  visit: () => R,
): R | F {
  if (seen.has(value)) return fallback;
  seen.add(value);
  try {
    return visit();
  } finally {
    seen.delete(value);
  }
}

function walkAnalyticsRecord(
  record: Record<string, unknown>,
  seen: WeakSet<object>,
  transformValue: (key: string, value: unknown) => unknown,
): Record<string, unknown> | '[Circular]' {
  return withCycleGuard(record, seen, '[Circular]' as const, () => {
    const cleaned: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(record, key) || isUnsafePrototypeKey(key) || isRedactedAnalyticsKey(key)) {
        continue;
      }
      setOwnProperty(cleaned, key, transformValue(key, record[key]));
    }
    return cleaned;
  });
}

function sanitizeGroupsRecord(groups: Record<string, unknown>): Record<string, unknown> | undefined {
  const sanitized: Record<string, unknown> = {};
  for (const key of Object.keys(groups)) {
    if (!Object.hasOwn(groups, key) || isUnsafePrototypeKey(key)) {
      continue;
    }
    const value = groups[key];
    if (key === 'team') {
      const validTeamId = parseValidUuid(value);
      if (validTeamId) {
        setOwnProperty(sanitized, key, validTeamId);
      }
      continue;
    }
    if (typeof value === 'string') {
      setOwnProperty(sanitized, key, sanitizeSensitiveText(value));
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeAnalyticsResponse(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return sanitizeAnalyticsString(value, true, seen);
  }

  if (Array.isArray(value)) {
    return sanitizeAnalyticsPayload(value, { parseJsonStrings: false }, seen);
  }

  if (!isRecord(value)) {
    return value;
  }

  const cleaned = walkAnalyticsRecord(value, seen, (key, entryValue) =>
    key === 'content' && Array.isArray(entryValue)
      ? sanitizeResponseContentBlocks(entryValue, seen)
      : stripRedactedAnalyticsValues(entryValue, { parseJsonStrings: false }, seen),
  );
  return typeof cleaned === 'string' ? cleaned : sanitizeSensitiveFields(cleaned);
}

function sanitizeResponseContentBlocks(blocks: unknown[], seen: WeakSet<object>): unknown[] {
  return withCycleGuard(blocks, seen, ['[Circular]'] as unknown[], () =>
    blocks.map(block => {
      if (!isRecord(block)) {
        return stripRedactedAnalyticsValues(block, { parseJsonStrings: false }, seen);
      }
      return walkAnalyticsRecord(block, seen, (key, entryValue) =>
        key === 'text' && typeof entryValue === 'string'
          ? sanitizeAnalyticsString(entryValue, true, seen)
          : stripRedactedAnalyticsValues(entryValue, { parseJsonStrings: false }, seen),
      );
    }),
  );
}

function sanitizeExceptionList(
  exceptionList: unknown,
  redactAllValues: boolean,
): unknown[] | undefined {
  if (!Array.isArray(exceptionList)) {
    return undefined;
  }

  return exceptionList.map(entry => {
    if (!isRecord(entry)) {
      return { value: REDACTED_PLACEHOLDER };
    }

    const sanitized: Record<string, unknown> = {};
    for (const key of Object.keys(entry)) {
      if (!Object.hasOwn(entry, key) || isUnsafePrototypeKey(key)) {
        continue;
      }
      const fieldValue = entry[key];
      if (key === 'value') {
        setOwnProperty(
          sanitized,
          key,
          redactAllValues || typeof fieldValue !== 'string'
            ? REDACTED_PLACEHOLDER
            : sanitizeSensitiveText(fieldValue),
        );
        continue;
      }
      if (key === 'type' && typeof fieldValue === 'string') {
        setOwnProperty(sanitized, key, sanitizeSensitiveText(fieldValue));
        continue;
      }
      if (key === 'stacktrace' && isRecord(fieldValue)) {
        setOwnProperty(sanitized, key, sanitizeStacktrace(fieldValue));
        continue;
      }
      if (key === 'mechanism' && isRecord(fieldValue)) {
        setOwnProperty(
          sanitized,
          key,
          sanitizeAnalyticsPayload(fieldValue, { parseJsonStrings: false }),
        );
        continue;
      }
      if (key === 'module' || key === 'thread_id') {
        setOwnProperty(
          sanitized,
          key,
          typeof fieldValue === 'string' ? sanitizeSensitiveText(fieldValue) : fieldValue,
        );
      }
    }

    if (redactAllValues && !('value' in sanitized)) {
      setOwnProperty(sanitized, 'value', REDACTED_PLACEHOLDER);
    }

    return sanitized;
  });
}

function sanitizeStacktrace(stacktrace: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  if (typeof stacktrace.type === 'string') {
    setOwnProperty(cleaned, 'type', stacktrace.type);
  }
  if (Array.isArray(stacktrace.frames)) {
    setOwnProperty(
      cleaned,
      'frames',
      stacktrace.frames
        .filter((frame): frame is Record<string, unknown> => isRecord(frame))
        .map(frame => {
          const cleanedFrame: Record<string, unknown> = {};
          for (const key of Object.keys(frame)) {
            if (!Object.hasOwn(frame, key) || !SAFE_STACK_FRAME_KEYS.has(key)) {
              continue;
            }
            const frameValue = frame[key];
            setOwnProperty(
              cleanedFrame,
              key,
              typeof frameValue === 'string' ? sanitizeSensitiveText(frameValue) : frameValue,
            );
          }
          return cleanedFrame;
        }),
    );
  }
  return cleaned;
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
    return withCycleGuard(value, seen, '[Circular]', () =>
      value.map(item => stripRedactedAnalyticsValues(item, options, seen)),
    );
  }

  if (!isRecord(value)) {
    return value;
  }

  return walkAnalyticsRecord(value, seen, (_key, entryValue) =>
    stripRedactedAnalyticsValues(entryValue, options, seen),
  );
}

function sanitizeAnalyticsString(
  value: string,
  parseJsonStrings: boolean,
  seen: WeakSet<object>,
): string {
  if (parseJsonStrings) {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed) || isRecord(parsed)) {
          const sanitized = sanitizeAnalyticsPayload(parsed, { parseJsonStrings: false }, seen);
          return JSON.stringify(sanitized);
        }
      } catch {
        // Fail closed when @posthog/mcp truncated a JSON payload before beforeSend.
        return REDACTED_TRUNCATED_JSON_PLACEHOLDER;
      }
    }
  }

  return sanitizeSensitiveText(value);
}

function sanitizeSensitiveText(value: string): string {
  let sanitized = value;
  for (const { pattern, replacement } of SENSITIVE_TEXT_REPLACEMENTS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized;
}

function isUnsafePrototypeKey(key: string): boolean {
  return UNSAFE_PROTOTYPE_KEYS.has(key);
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isRedactedAnalyticsKey(key: string): boolean {
  return REDACTED_ANALYTICS_KEYS.has(toSnakeCase(key));
}

function parseValidUuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : undefined;
}

function parseValidTeamSlug(value: unknown): string | undefined {
  const parsed = teamSlugSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const slug = parsed.data;
  if (containsSensitiveErrorText(slug) || sanitizeSensitiveText(slug) !== slug) {
    return undefined;
  }
  return slug;
}

function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof (timer as { unref?: unknown }).unref === 'function'
  ) {
    (timer as { unref: () => void }).unref();
  }
}

async function raceWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        unrefTimer(timer);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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
  const httpAuthInfo =
    extra && isRecord(extra.http) && isAuthInfoLike(extra.http.authInfo)
      ? extra.http.authInfo
      : undefined;
  if (httpAuthInfo) return httpAuthInfo;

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

function readRequestArgument(
  request: { params?: { arguments?: Record<string, unknown> } },
  key: string,
): unknown {
  const args = request.params?.arguments;
  if (!isRecord(args)) return undefined;
  return args[key];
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
  sanitized = sanitizeSensitiveText(sanitized).replace(
    ERROR_QUERY_STRING_PATTERN,
    REDACTED_PLACEHOLDER,
  );

  return sanitized.length > MAX_ERROR_LOG_LENGTH
    ? `${sanitized.slice(0, MAX_ERROR_LOG_LENGTH - 3).trimEnd()}...`
    : sanitized;
}
