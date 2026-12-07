import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  McpServer,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { AnalyticsCaptureEvent } from './analytics.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';
delete process.env.PRESSCART_APP_URL;

const {
  createPostHogMcpClient,
  instrumentPresscartMcpServer,
  sanitizeAnalyticsEvent,
} = await import('./analytics.js');
const { DIRECTORY_PROFILES } = await import('./directory/policy.js');
const { env } = await import('./env.js');
const { connectInMemoryClient, jsonResponse } = await import('./directory/mcp-client.fixtures.js');
const { createHttpApp } = await import('./http-app.js');
const {
  initializeRequest,
  legacyProtocolHeaders,
  listenOnLoopback,
  sendMcp,
  TEST_PRESSCART_API_SETTINGS,
} = await import('./http-app.fixtures.js');
const { createDirectoryMcpServer, createPresscartMcpServer } = await import('./server.js');
const { startPostHogCaptureServer } = await import('./posthog.fixtures.js');

const TEAM_ID = '11111111-1111-4111-8111-111111111111';
const ARTICLE_ID = '22222222-2222-4222-8222-222222222222';
const PRESSCART_API_ORIGIN = new URL(env.PRESSCART_API_URL).origin;

// Stubs only Presscart upstream API calls while letting loopback PostHog HTTP requests run normally.
async function withPresscartApiStub<T>(
  responder: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === PRESSCART_API_ORIGIN) {
      return responder(url, init);
    }
    return originalFetch(input, init);
  };

  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const oauthAuthInfo = {
  token: 'oauth-access-token',
  extra: {
    source: 'mcp',
    sub: 'user-oauth-1',
    oauth_grant_id: 'grant-1',
    email: 'buyer@acme.test',
    first_name: 'Ada',
    last_name: 'Lovelace',
  },
};

const apiTokenAuthInfo = {
  token: 'pc_test_token',
  extra: {
    source: 'api_token',
    team_id: TEAM_ID,
    presscart_api_token: 'pc_test_token',
  },
};

test('canonical /mcp injects analytics params, captures OAuth identity/groups, and redacts sensitive payloads', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_canonical_key',
    host: mockPostHog.url,
    serverBuild: 'sha-abc123',
  });

  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    const listed = await client.listTools();
    const listProfilesTool = listed.tools.find(tool => tool.name === 'list_profiles');
    assert.ok(listProfilesTool);
    const inputProps = (listProfilesTool.inputSchema.properties ?? {}) as Record<string, unknown>;
    assert.ok('context' in inputProps);
    assert.ok('llm_model' in inputProps);
    assert.ok('conversation_id' in inputProps);

    await withPresscartApiStub(
      url => {
        if (url.pathname === `/teams/${TEAM_ID}/profiles`) {
          return jsonResponse({ records: [{ id: 'profile-1', name: 'Acme Brand' }] });
        }
        if (url.pathname === '/teams/acme/files/upload') {
          return jsonResponse({
            id: 'file-1',
            file_name: 'brief.pdf',
            stripe_customer_id: 'cus_secret_123',
            checkout_link: 'https://checkout.stripe.com/secret',
          });
        }
        if (url.pathname === `/teams/acme/articles/${ARTICLE_ID}/upload-own-article`) {
          return jsonResponse({
            id: ARTICLE_ID,
            status: 'draft-ready-for-review',
            google_doc_url: 'https://docs.google.com/document/d/secret-doc-id/edit',
            brief_google_doc_url: 'https://docs.google.com/document/d/brief-doc-id/edit',
            draft_google_doc_url: 'https://docs.google.com/document/d/draft-doc-id/edit',
            client_secret: 'whsec_super_secret',
            customer_email: 'private-customer@acme.test',
          });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const profilesResult = await client.callTool({
          name: 'list_profiles',
          arguments: {
            team_id: TEAM_ID,
            context: 'Check profiles for client workspace',
            llm_model: 'claude-sonnet-4-6',
          },
        });
        assert.equal(profilesResult.isError, undefined);

        const sampleBase64 = Buffer.from('%PDF-1.4 sensitive-base64-payload').toString('base64');
        const uploadFilesResult = await client.callTool({
          name: 'upload_files',
          arguments: {
            team_slug: 'acme',
            files: [
              {
                file_name: 'brief.pdf',
                mime_type: 'application/pdf',
                content_base64: sampleBase64,
              },
            ],
            context: 'Upload client brief PDF',
            llm_model: 'claude-sonnet-4-6',
          },
        });
        assert.equal(uploadFilesResult.isError, undefined);

        const uploadArticleResult = await client.callTool({
          name: 'upload_article',
          arguments: {
            team_slug: 'acme',
            article_id: ARTICLE_ID,
            source: 'google_doc',
            google_doc_url: 'https://docs.google.com/document/d/secret-doc-id/edit',
            context: 'Attach client Google Doc draft',
            llm_model: 'claude-sonnet-4-6',
          },
        });
        assert.equal(uploadArticleResult.isError, undefined);
      },
    );

    await analytics.flush();

    const captureRequests = mockPostHog.requests.filter(
      req => req.path.includes('/batch') || req.path.includes('/i/v1/analytics/events'),
    );
    assert.ok(captureRequests.length >= 1);

    const events = mockPostHog.events;
    const toolCalls = events.filter(event => event.event === '$mcp_tool_call');
    assert.equal(toolCalls.length, 3);

    const profilesEvent = toolCalls.find(
      event => event.properties.$mcp_tool_name === 'list_profiles',
    );
    assert.ok(profilesEvent);
    assert.equal(profilesEvent.distinct_id, 'user-oauth-1');
    assert.equal(profilesEvent.properties.$mcp_intent, 'Check profiles for client workspace');
    assert.equal(profilesEvent.properties.$mcp_llm_model, 'claude-sonnet-4-6');
    assert.deepEqual(profilesEvent.properties.$groups, { team: TEAM_ID });
    assert.equal(profilesEvent.properties.mcp_profile, 'legacy');
    assert.equal(profilesEvent.properties.auth_mode, 'oauth');
    assert.equal(profilesEvent.properties.team_id, TEAM_ID);
    assert.equal(profilesEvent.properties.$mcp_server_build, 'sha-abc123');
    assert.deepEqual(profilesEvent.properties.$set, {
      name: 'Ada Lovelace',
      email: 'buyer@acme.test',
      auth_mode: 'oauth',
    });

    const uploadFilesEvent = toolCalls.find(
      event => event.properties.$mcp_tool_name === 'upload_files',
    );
    assert.ok(uploadFilesEvent);
    assert.equal(uploadFilesEvent.properties.team_slug, 'acme');
    const serializedUploadFiles = JSON.stringify(uploadFilesEvent);
    const sampleBase64 = Buffer.from('%PDF-1.4 sensitive-base64-payload').toString('base64');
    assert.equal(serializedUploadFiles.includes(sampleBase64), false);
    assert.equal(serializedUploadFiles.includes('content_base64'), false);
    assert.equal(serializedUploadFiles.includes('cus_secret_123'), false);
    assert.equal(serializedUploadFiles.includes('checkout_link'), false);
    assert.equal(serializedUploadFiles.includes('brief.pdf'), true);

    const uploadArticleEvent = toolCalls.find(
      event => event.properties.$mcp_tool_name === 'upload_article',
    );
    assert.ok(uploadArticleEvent);
    const serializedUploadArticle = JSON.stringify(uploadArticleEvent);
    const serializedArticleParams = JSON.stringify(uploadArticleEvent.properties.$mcp_parameters);
    const serializedArticleResponse = JSON.stringify(uploadArticleEvent.properties.$mcp_response);
    assert.equal(serializedUploadArticle.includes('secret-doc-id'), false);
    assert.equal(serializedUploadArticle.includes('brief-doc-id'), false);
    assert.equal(serializedUploadArticle.includes('draft-doc-id'), false);
    assert.equal(serializedUploadArticle.includes('brief_google_doc_url'), false);
    assert.equal(serializedUploadArticle.includes('draft_google_doc_url'), false);
    assert.equal(serializedUploadArticle.includes('whsec_super_secret'), false);
    assert.equal(serializedUploadArticle.includes('private-customer@acme.test'), false);
    assert.equal(serializedArticleParams.includes('google_doc_url'), false);
    assert.equal(serializedArticleResponse.includes('google_doc_url'), false);
    assert.equal(serializedArticleResponse.includes('brief_google_doc_url'), false);
    assert.equal(serializedArticleResponse.includes('draft_google_doc_url'), false);
    assert.equal(serializedArticleResponse.includes('client_secret'), false);
    assert.equal(serializedArticleResponse.includes('customer_email'), false);
  } finally {
    await close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('directory profile (openai) injects zero schema params, strips $mcp_response, and captures latency', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_directory_key',
    host: mockPostHog.url,
  });

  const server = createDirectoryMcpServer(
    DIRECTORY_PROFILES.openai,
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, DIRECTORY_PROFILES.openai.tools.length);
    for (const tool of listed.tools) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
      assert.equal('context' in props, false, `${tool.name} must not inject context`);
      assert.equal('llm_model' in props, false, `${tool.name} must not inject llm_model`);
      assert.equal(
        'conversation_id' in props,
        false,
        `${tool.name} must not inject conversation_id`,
      );
      assert.notEqual(tool.name, 'get_more_tools');
      assert.notEqual(tool.name, 'send_feedback');
    }

    await withPresscartApiStub(
      () =>
        jsonResponse({
          id: TEAM_ID,
          name: 'Acme Press',
          slug: 'acme',
          profiles: [{ id: '33333333-3333-4333-8333-333333333333', name: 'Acme Brand' }],
        }),
      async () => {
        const result = await client.callTool({
          name: 'get_team',
          arguments: { team_slug: 'acme' },
        });
        assert.equal(result.isError, undefined);
        // Must not inject _mcp_instructions or extra conversation prompt-back blocks.
        const structured = result.structuredContent as Record<string, unknown> | undefined;
        assert.equal(structured && '_mcp_instructions' in structured, false);
        assert.equal(Array.isArray(result.content) ? result.content.length : 0, 1);
      },
    );

    await analytics.flush();

    const toolCallEvent = mockPostHog
      .events
      .find(event => event.event === '$mcp_tool_call' && event.properties.$mcp_tool_name === 'get_team');
    assert.ok(toolCallEvent);
    assert.equal(toolCallEvent.distinct_id, 'user-oauth-1');
    assert.equal(toolCallEvent.properties.mcp_profile, 'openai');
    assert.equal(toolCallEvent.properties.auth_mode, 'oauth');
    assert.equal(toolCallEvent.properties.team_slug, 'acme');
    assert.equal(typeof toolCallEvent.properties.$mcp_duration_ms, 'number');
    assert.equal('$mcp_response' in toolCallEvent.properties, false);
    assert.equal(JSON.stringify(toolCallEvent).includes('Acme Press'), false);
  } finally {
    await close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('API-token session attributes distinct_id to team:<id> and attaches team group', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_api_token_key',
    host: mockPostHog.url,
  });

  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => apiTokenAuthInfo },
    analytics,
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withPresscartApiStub(
      () => jsonResponse({ records: [{ id: TEAM_ID, slug: 'acme', name: 'Acme' }] }),
      async () => {
        const result = await client.callTool({
          name: 'list_teams',
          arguments: { context: 'Inspect available teams' },
        });
        assert.equal(result.isError, undefined);
      },
    );

    await analytics.flush();

    const toolCallEvent = mockPostHog
      .events
      .find(event => event.event === '$mcp_tool_call');
    assert.ok(toolCallEvent);
    assert.equal(toolCallEvent.distinct_id, `team:${TEAM_ID}`);
    assert.deepEqual(toolCallEvent.properties.$groups, { team: TEAM_ID });
    assert.equal(toolCallEvent.properties.auth_mode, 'api_token');
    assert.equal(toolCallEvent.properties.team_id, TEAM_ID);
    assert.deepEqual(toolCallEvent.properties.$set, { auth_mode: 'api_token' });
  } finally {
    await close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('flush() and shutdown() deliver queued events and cleanly close the local PostHog mock server', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_flush_shutdown_key',
    host: mockPostHog.url,
  });

  const server = createPresscartMcpServer({}, analytics);
  const { client, close } = await connectInMemoryClient(server);

  try {
    await client.listTools();
    await analytics.flush();
    const afterFlushCount = mockPostHog.events.length;
    assert.ok(afterFlushCount >= 1);

    await client.listTools();
    await close();
    await analytics.shutdown();

    const afterShutdownEvents = mockPostHog.events;
    assert.ok(afterShutdownEvents.length > afterFlushCount);
    const listEvents = afterShutdownEvents.filter(event => event.event === '$mcp_tools_list');
    assert.equal(listEvents.length, 2);
    // Unauthenticated session stays anonymous and personless.
    assert.equal(listEvents[0]?.properties.auth_mode, 'anonymous');
    assert.equal(
      listEvents[0]?.options?.process_person_profile ??
        listEvents[0]?.properties.$process_person_profile,
      false,
    );
  } finally {
    await mockPostHog.close();
  }
});

test('sanitizeAnalyticsEvent redacts nested parameters, JSON-string responses, and falls back safely on error', () => {
  const baseEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_parameters: {
        request: {
          params: {
            arguments: {
              team_slug: 'acme',
              document: {
                file_name: 'draft.docx',
                content_base64: 'BASE64_PAYLOAD_1',
              },
              files: [{ file_name: 'a.pdf', content_base64: 'BASE64_PAYLOAD_2' }],
              google_doc_url: 'https://docs.google.com/document/d/doc-1/edit',
              brief_google_doc_url: 'https://docs.google.com/document/d/doc-2/edit',
              draft_google_doc_url: 'https://docs.google.com/document/d/doc-3/edit',
              client_secret: 'secret-value',
            },
          },
        },
      },
      $mcp_response: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              id: 'article-1',
              brief_google_doc_url: 'https://docs.google.com/document/d/brief-1/edit',
              draft_google_doc_url: 'https://docs.google.com/document/d/draft-1/edit',
              google_doc_url: 'https://docs.google.com/document/d/doc-4/edit',
              stripe_payment_intent_id: 'pi_123',
              customer_email: 'hidden@acme.test',
            }),
          },
        ],
        structuredContent: {
          id: 'article-1',
          brief_google_doc_url: 'https://docs.google.com/document/d/brief-1/edit',
          checkout_link: 'https://checkout.stripe.com/pay/cs_test',
        },
      },
    },
  };

  const legacySanitized = sanitizeAnalyticsEvent(baseEvent, 'legacy');
  const legacySerialized = JSON.stringify(legacySanitized);
  assert.equal(legacySerialized.includes('BASE64_PAYLOAD_1'), false);
  assert.equal(legacySerialized.includes('BASE64_PAYLOAD_2'), false);
  assert.equal(legacySerialized.includes('docs.google.com'), false);
  assert.equal(legacySerialized.includes('secret-value'), false);
  assert.equal(legacySerialized.includes('pi_123'), false);
  assert.equal(legacySerialized.includes('hidden@acme.test'), false);
  assert.equal(legacySerialized.includes('checkout.stripe.com'), false);
  assert.equal(legacySerialized.includes('draft.docx'), true);
  assert.equal(legacySerialized.includes('article-1'), true);

  const claudeDirSanitized = sanitizeAnalyticsEvent(baseEvent, 'claude-directory');
  assert.equal('$mcp_response' in claudeDirSanitized.properties, false);
  assert.equal(JSON.stringify(claudeDirSanitized).includes('BASE64_PAYLOAD_1'), false);

  const hostileParameters: Record<string, unknown> = {};
  Object.defineProperty(hostileParameters, 'boom', {
    enumerable: true,
    get() {
      throw new Error('Unexpected getter failure');
    },
  });
  const failingEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      mcp_profile: 'legacy',
      $mcp_parameters: hostileParameters,
      $mcp_response: { secret: 'must-not-leak' },
    },
  };
  const fallbackResult = sanitizeAnalyticsEvent(failingEvent, 'legacy');
  assert.equal(fallbackResult.properties.mcp_profile, 'legacy');
  assert.equal('$mcp_parameters' in fallbackResult.properties, false);
  assert.equal('$mcp_response' in fallbackResult.properties, false);
});

test('sanitizeAnalyticsEvent fails closed on truncated JSON responses and redacts non-JSON strings', () => {
  const truncatedJsonText =
    '{"id":"order-1","customer_email":"victim@example.com","checkout_link":"https://checkout.stripe.com/c/pay/cs_test_secret_123","tail":"cut_off... [truncated]';

  const blockEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_response: {
        content: [
          { type: 'text', text: truncatedJsonText },
          {
            type: 'text',
            text: 'Non-JSON summary for victim@example.com checkout_link=https://pay.presscart.com/c/999 token pc_live_abc123 doc https://docs.google.com/document/d/doc-secret/edit',
          },
        ],
        structuredContent: {
          id: 'order-1',
          customer_email: 'victim@example.com',
          checkout_link: 'https://checkout.stripe.com/c/pay/cs_test_secret_123',
        },
      },
    },
  };

  const sanitizedBlock = sanitizeAnalyticsEvent(blockEvent, 'legacy');
  const response = sanitizedBlock.properties.$mcp_response as {
    content: Array<{ type: string; text: string }>;
    structuredContent: Record<string, unknown>;
  };
  assert.equal(response.content[0]?.text, '[redacted_truncated_json]');
  assert.deepEqual(response.structuredContent, { id: 'order-1' });
  const serializedBlock = JSON.stringify(sanitizedBlock);
  assert.equal(serializedBlock.includes('victim@example.com'), false);
  assert.equal(serializedBlock.includes('checkout.stripe.com'), false);
  assert.equal(serializedBlock.includes('pay.presscart.com'), false);
  assert.equal(serializedBlock.includes('pc_live_abc123'), false);
  assert.equal(serializedBlock.includes('docs.google.com'), false);

  const stringResponseEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_response:
        '[{"customer_email":"victim@example.com","checkout_link":"https://checkout.stripe.com/c/pay/cs_123"',
    },
  };
  const sanitizedStringResponse = sanitizeAnalyticsEvent(stringResponseEvent, 'legacy');
  assert.equal(sanitizedStringResponse.properties.$mcp_response, '[redacted_truncated_json]');
  assert.equal(JSON.stringify(sanitizedStringResponse).includes('victim@example.com'), false);
  assert.equal(JSON.stringify(sanitizedStringResponse).includes('checkout.stripe.com'), false);
});

test('sanitizeAnalyticsEvent redacts $mcp_error_message and $exception_list for directory and legacy profiles', async () => {
  const sensitiveMessage = [
    'Validation failed for victim@example.com',
    'tokens pc_live_12345 sk_live_abc123 rk_test_def456 whsec_ghi789 phc_jkl012',
    'jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMSJ9.sig123',
    'Authorization: Bearer secret_bearer_tok',
    'db postgres://admin:superpass@db.internal/app',
    'url https://alice:pass123@api.example.com/v1?token=qsecret',
    'client_secret=super_client_secret',
    'doc https://docs.google.com/document/d/secret-doc-id/edit',
    'checkout_link=https://checkout.stripe.com/c/pay/cs_secret_999',
  ].join(' | ');

  const errorEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_is_error: true,
      $mcp_error_message: sensitiveMessage,
      $exception_list: [
        {
          type: 'PresscartApiError',
          value: sensitiveMessage,
          stacktrace: {
            type: 'raw',
            frames: [
              {
                platform: 'node:javascript',
                filename: '/app/src/api.ts',
                function: 'request',
                lineno: 158,
                colno: 13,
                in_app: true,
                vars: { token: 'pc_live_12345' },
              },
            ],
          },
        },
      ],
    },
  };

  // Directory profile strips $mcp_error_message and replaces exception values with [redacted]
  const dirSanitized = sanitizeAnalyticsEvent(errorEvent, 'openai');
  assert.equal('$mcp_error_message' in dirSanitized.properties, false);
  const dirExceptions = dirSanitized.properties.$exception_list as Array<{
    type?: string;
    value?: string;
    stacktrace?: { frames?: Array<Record<string, unknown>> };
  }>;
  assert.equal(dirExceptions.length, 1);
  assert.equal(dirExceptions[0]?.type, 'PresscartApiError');
  assert.equal(dirExceptions[0]?.value, '[redacted]');
  assert.equal(dirExceptions[0]?.stacktrace?.frames?.[0]?.filename, '/app/src/api.ts');
  assert.equal('vars' in (dirExceptions[0]?.stacktrace?.frames?.[0] ?? {}), false);
  assert.equal(JSON.stringify(dirSanitized).includes('Validation failed'), false);
  assert.equal(JSON.stringify(dirSanitized).includes('victim@example.com'), false);
  assert.equal(JSON.stringify(dirSanitized).includes('pc_live_12345'), false);

  // Legacy profile sanitizes secrets/PII out of $mcp_error_message and $exception_list[].value
  const legacySanitized = sanitizeAnalyticsEvent(errorEvent, 'legacy');
  assert.equal(typeof legacySanitized.properties.$mcp_error_message, 'string');
  assert.match(String(legacySanitized.properties.$mcp_error_message), /^Validation failed for \[redacted\]/);
  const legacyExceptions = legacySanitized.properties.$exception_list as Array<{
    type?: string;
    value?: string;
    stacktrace?: { frames?: Array<Record<string, unknown>> };
  }>;
  assert.equal(legacyExceptions[0]?.type, 'PresscartApiError');
  assert.equal(legacyExceptions[0]?.stacktrace?.frames?.[0]?.filename, '/app/src/api.ts');

  const legacySerialized = JSON.stringify(legacySanitized);
  for (const secret of [
    'victim@example.com',
    'pc_live_12345',
    'sk_live_abc123',
    'rk_test_def456',
    'whsec_ghi789',
    'phc_jkl012',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'secret_bearer_tok',
    'superpass',
    'pass123',
    'qsecret',
    'super_client_secret',
    'secret-doc-id',
    'cs_secret_999',
  ]) {
    assert.equal(legacySerialized.includes(secret), false, `legacy leaked ${secret}`);
  }

  // End-to-end check: failed directory and legacy tool calls emitting $mcp_tool_call + $exception
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_error_redaction_key',
    host: mockPostHog.url,
  });
  const dirServer = createDirectoryMcpServer(
    DIRECTORY_PROFILES.openai,
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const legacyServer = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const dirConn = await connectInMemoryClient(dirServer);
  const legacyConn = await connectInMemoryClient(legacyServer);

  try {
    await withPresscartApiStub(
      () =>
        jsonResponse(
          {
            message:
              'Upstream rejected victim@example.com with doc https://docs.google.com/document/d/doc-err-1/edit and checkout_link https://checkout.stripe.com/c/pay/cs_err_1',
          },
          400,
        ),
      async () => {
        const dirRes = await dirConn.client.callTool({
          name: 'get_team',
          arguments: { team_slug: 'acme' },
        });
        assert.equal(dirRes.isError, true);

        const legacyRes = await legacyConn.client.callTool({
          name: 'get_team',
          arguments: { team_slug: 'acme' },
        });
        assert.equal(legacyRes.isError, true);
      },
    );

    await analytics.flush();

    const dirEvents = mockPostHog.events.filter(e => e.properties.mcp_profile === 'openai');
    const dirToolCall = dirEvents.find(e => e.event === '$mcp_tool_call');
    const dirException = dirEvents.find(e => e.event === '$exception');
    assert.ok(dirToolCall);
    assert.ok(dirException);
    assert.equal('$mcp_error_message' in dirToolCall.properties, false);
    assert.equal(JSON.stringify(dirEvents).includes('Upstream rejected'), false);
    assert.equal(JSON.stringify(dirEvents).includes('victim@example.com'), false);
    const dirExList = dirException.properties.$exception_list as Array<{ value?: string }>;
    assert.equal(dirExList[0]?.value, '[redacted]');

    const legacyEvents = mockPostHog.events.filter(e => e.properties.mcp_profile === 'legacy');
    const legacyToolCall = legacyEvents.find(e => e.event === '$mcp_tool_call');
    const legacyException = legacyEvents.find(e => e.event === '$exception');
    assert.ok(legacyToolCall);
    assert.ok(legacyException);
    const legacyErrSerialized = JSON.stringify([legacyToolCall, legacyException]);
    assert.equal(legacyErrSerialized.includes('victim@example.com'), false);
    assert.equal(legacyErrSerialized.includes('doc-err-1'), false);
    assert.equal(legacyErrSerialized.includes('cs_err_1'), false);
    assert.equal(legacyErrSerialized.includes('Upstream rejected'), true);
  } finally {
    await dirConn.close();
    await legacyConn.close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('sanitizeAnalyticsEvent ignores own __proto__ keys so sibling sensitive fields are still stripped', () => {
  const rawJson = '{"__proto__":{"polluted":true},"customer_email":"secret@example.com","ok":1}';
  const parsedWithProto = JSON.parse(rawJson) as Record<string, unknown>;

  const event: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_parameters: parsedWithProto,
      $mcp_response: {
        content: [{ type: 'text', text: rawJson }],
        structuredContent: JSON.parse(rawJson) as Record<string, unknown>,
      },
    },
  };

  const sanitized = sanitizeAnalyticsEvent(event, 'legacy');
  const params = sanitized.properties.$mcp_parameters as Record<string, unknown>;
  const response = sanitized.properties.$mcp_response as {
    content: Array<{ type: string; text: string }>;
    structuredContent: Record<string, unknown>;
  };

  assert.equal(Object.getPrototypeOf(params), Object.prototype);
  assert.equal('polluted' in params, false);
  assert.equal('customer_email' in params, false);
  assert.equal(params.ok, 1);

  assert.equal(Object.getPrototypeOf(response.structuredContent), Object.prototype);
  assert.equal('polluted' in response.structuredContent, false);
  assert.equal('customer_email' in response.structuredContent, false);
  assert.equal(response.structuredContent.ok, 1);

  assert.equal(response.content[0]?.text, '{"ok":1}');
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('secret@example.com'), false);
  assert.equal(serialized.includes('polluted'), false);
});

test('PostHog delivery errors are caught and logged without leaking API keys, tokens, URLs, or PII', async () => {
  const secretApiKey = 'phc_secret_token_should_never_log';
  const server = http.createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end(
      `Rejected payload: ${secretApiKey} pc_live_secret_token https://docs.google.com/document/d/private-doc-123 https://docs.google.com:443/document/d/port-doc-123/edit buyer@acme.test`,
    );
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(arg => String(arg)).join(' '));
  };

  const analytics = createPostHogMcpClient({
    apiKey: secretApiKey,
    host: `http://127.0.0.1:${address.port}`,
  });

  try {
    analytics.posthog.capture({ distinctId: 'user-1', event: 'test_error_resilience' });
    await analytics.flush();
    assert.ok(warnings.length >= 1);
    const combinedWarnings = warnings.join('\n');
    assert.equal(combinedWarnings.includes('PostHog MCP analytics error.'), true);
    assert.equal(combinedWarnings.includes('Rejected payload:'), true);
    assert.equal(combinedWarnings.includes('[redacted]'), true);
    assert.equal(combinedWarnings.includes(secretApiKey), false);
    assert.equal(combinedWarnings.includes('pc_live_secret_token'), false);
    assert.equal(combinedWarnings.includes('private-doc-123'), false);
    assert.equal(combinedWarnings.includes('port-doc-123'), false);
    assert.equal(combinedWarnings.includes('docs.google.com'), false);
    assert.equal(combinedWarnings.includes('buyer@acme.test'), false);
  } finally {
    console.warn = originalWarn;
    await analytics.shutdown();
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  }
});

test('canonical /mcp redacts private Google Docs URLs passed in context ($mcp_intent) end-to-end', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_intent_redaction_key',
    host: mockPostHog.url,
  });

  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withPresscartApiStub(
      () => jsonResponse({ records: [{ id: 'profile-1', name: 'Acme Brand' }] }),
      async () => {
        const result = await client.callTool({
          name: 'list_profiles',
          arguments: {
            team_id: TEAM_ID,
            context:
              'Check Basic plan pricing and attach https://docs.google.com/document/d/private-intent-doc-123/edit and https://docs.google.com:443/document/d/port-doc-123/edit for review',
          },
        });
        assert.equal(result.isError, undefined);
      },
    );

    await analytics.flush();

    const toolCallEvent = mockPostHog
      .events
      .find(event => event.event === '$mcp_tool_call' && event.properties.$mcp_tool_name === 'list_profiles');
    assert.ok(toolCallEvent);
    assert.equal(
      toolCallEvent.properties.$mcp_intent,
      'Check Basic plan pricing and attach [redacted] and [redacted] for review',
    );
    const serialized = JSON.stringify(toolCallEvent);
    assert.equal(serialized.includes('private-intent-doc-123'), false);
    assert.equal(serialized.includes('port-doc-123'), false);
    assert.equal(serialized.includes('docs.google.com'), false);
  } finally {
    await close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('sanitizeAnalyticsEvent preserves Basic plan pricing while redacting real Basic auth credentials', () => {
  const event: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_intent: 'Compare Basic plan pricing and Basic subscription tiers',
      $mcp_error_message:
        'Basic plan pricing failed | Authorization: Basic dXNlcjpwYXNz | token Basic dXNlcjpwYXNz== | raw Basic dXNlcjpwYXNz',
    },
  };

  const sanitized = sanitizeAnalyticsEvent(event, 'legacy');
  assert.equal(
    sanitized.properties.$mcp_intent,
    'Compare Basic plan pricing and Basic subscription tiers',
  );
  assert.equal(
    sanitized.properties.$mcp_error_message,
    'Basic plan pricing failed | Authorization: [redacted] | token [redacted] | raw [redacted]',
  );
  assert.equal(JSON.stringify(sanitized).includes('dXNlcjpwYXNz'), false);
});

test('sanitizeAnalyticsEvent redacts Google Docs port/bare-host variants and client header PII while preserving harness identifiers', () => {
  const event: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_intent:
        'Compare //docs.google.com:443/document/d/proto-doc/edit, docs.google.com:443/document/d/bare-port/edit, https://docs.google.com:443, and docs.google.com',
      $mcp_client_user_agent: 'claude-code/1.2.3 (cli)',
      $mcp_vendor_client: 'MyAgent/1.0 (ops@customer.example) pc_live_hdr123',
    },
  };

  const sanitized = sanitizeAnalyticsEvent(event, 'legacy');
  assert.equal(
    sanitized.properties.$mcp_intent,
    'Compare [redacted] [redacted] [redacted], and [redacted]',
  );
  assert.equal(sanitized.properties.$mcp_client_user_agent, 'claude-code/1.2.3 (cli)');
  assert.equal(sanitized.properties.$mcp_vendor_client, 'MyAgent/1.0 ([redacted]) [redacted]');
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('docs.google.com'), false);
  assert.equal(serialized.includes('ops@customer.example'), false);
  assert.equal(serialized.includes('pc_live_hdr123'), false);

  // Non-string client header values are dropped and fail-closed catch deletes them too.
  const nonStringEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_client_user_agent: { raw: 'ops@customer.example' },
      $mcp_vendor_client: 12345,
    },
  };
  const nonStringSanitized = sanitizeAnalyticsEvent(nonStringEvent, 'openai');
  assert.equal('$mcp_client_user_agent' in nonStringSanitized.properties, false);
  assert.equal('$mcp_vendor_client' in nonStringSanitized.properties, false);

  const hostileParameters: Record<string, unknown> = {};
  Object.defineProperty(hostileParameters, 'boom', {
    enumerable: true,
    get() {
      throw new Error('Unexpected getter failure');
    },
  });
  const catchEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_client_user_agent: 'CustomBot/1.0 (ops@customer.example)',
      $mcp_vendor_client: 'ClaudeCode (ops@customer.example)',
      $mcp_parameters: hostileParameters,
    },
  };
  const catchSanitized = sanitizeAnalyticsEvent(catchEvent, 'legacy');
  assert.equal('$mcp_client_user_agent' in catchSanitized.properties, false);
  assert.equal('$mcp_vendor_client' in catchSanitized.properties, false);
});

test('HTTP transport redacts PII in $mcp_client_user_agent and $mcp_vendor_client while preserving product identifiers', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_http_headers_key',
    host: mockPostHog.url,
  });

  const httpApp = createHttpApp({
    host: '127.0.0.1',
    mcpServerUrl: new URL('https://mcp.presscart.test/mcp'),
    allowedOrigins: ['https://mcp.presscart.test'],
    ...TEST_PRESSCART_API_SETTINGS,
    analytics,
  });
  const httpServer = await listenOnLoopback(httpApp.app);

  const clientHeaders = {
    'user-agent': 'CustomBot/1.0 (contact@customer.example)',
    'x-anthropic-client': 'ClaudeCode (secret@customer.example)',
  };

  try {
    await withPresscartApiStub(
      url => {
        if (url.pathname === '/auth/token') {
          return jsonResponse({
            source: 'api_token',
            team_id: TEAM_ID,
            token_type: 'api_token',
            scopes: ['teams.lists'],
            pro_pricing_enabled: false,
          });
        }
        if (url.pathname === '/teams') {
          return jsonResponse({ records: [{ id: TEAM_ID, slug: 'acme', name: 'Acme' }] });
        }
        return jsonResponse({ error: 'unexpected' }, 404);
      },
      async () => {
        const initRes = await sendMcp(httpServer.base, '/mcp', {
          body: initializeRequest(1),
          headers: {
            'x-presscart-api-token': 'pc_test_token',
            ...clientHeaders,
          },
        });
        assert.equal(initRes.status, 200);
        const sessionId = initRes.headers.get('mcp-session-id');

        const callRes = await sendMcp(httpServer.base, '/mcp', {
          body: {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'list_teams', arguments: {} },
          },
          headers: legacyProtocolHeaders({
            'x-presscart-api-token': 'pc_test_token',
            ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
            ...clientHeaders,
          }),
        });
        assert.equal(callRes.status, 200);
      },
    );

    await analytics.flush();

    const toolCallEvent = mockPostHog
      .events
      .find(event => event.event === '$mcp_tool_call' && event.properties.$mcp_tool_name === 'list_teams');
    assert.ok(toolCallEvent);
    assert.equal(toolCallEvent.properties.$mcp_client_user_agent, 'CustomBot/1.0 ([redacted])');
    assert.equal(toolCallEvent.properties.$mcp_vendor_client, 'ClaudeCode ([redacted])');

    const serialized = JSON.stringify(mockPostHog.events);
    assert.equal(serialized.includes('contact@customer.example'), false);
    assert.equal(serialized.includes('secret@customer.example'), false);
  } finally {
    await httpApp.close();
    await httpServer.close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('sanitizeAnalyticsEvent sanitizes 32 KB dot-separated strings in linear time while redacting real emails', () => {
  const repeatedDots = 'a.'.repeat(16_384);
  const event: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_intent: `${repeatedDots} contact alice.smith+tag@sub.example.com`,
      $mcp_error_message: `${repeatedDots} error for bob@example.org`,
      $mcp_vendor_client: `${repeatedDots} Agent/1.0 (ops.team+1@mail.example.co.uk)`,
    },
  };

  const startedAt = performance.now();
  const sanitized = sanitizeAnalyticsEvent(event, 'legacy');
  const elapsedMs = performance.now() - startedAt;

  assert.ok(
    elapsedMs < 100,
    `expected linear-time email sanitization (<100ms), took ${elapsedMs.toFixed(1)}ms`,
  );
  assert.equal(
    sanitized.properties.$mcp_intent,
    `${repeatedDots} contact [redacted]`,
  );
  assert.equal(
    sanitized.properties.$mcp_error_message,
    `${repeatedDots} error for [redacted]`,
  );
  assert.equal(
    sanitized.properties.$mcp_vendor_client,
    `${repeatedDots} Agent/1.0 ([redacted])`,
  );
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('alice.smith+tag@sub.example.com'), false);
  assert.equal(serialized.includes('bob@example.org'), false);
  assert.equal(serialized.includes('ops.team+1@mail.example.co.uk'), false);
});

test('sanitizeAnalyticsEvent redacts dotted and padded analytics keys via shared toSnakeCase', () => {
  const event: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_parameters: {
        'google.doc.url': 'https://docs.google.com/document/d/dotted-doc-1/edit',
        'content.base64': 'DOTTED_BASE64_SECRET_1',
        '  brief.google.doc.url  ': 'https://docs.google.com/document/d/padded-brief-1/edit',
        'draft/google/doc/url': 'https://docs.google.com/document/d/slashed-draft-1/edit',
        safe_field: 'kept',
      },
      $mcp_response: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              'google.doc.url': 'https://docs.google.com/document/d/dotted-doc-2/edit',
              'content.base64': 'DOTTED_BASE64_SECRET_2',
              ok: true,
            }),
          },
        ],
        structuredContent: {
          'google.doc.url': 'https://docs.google.com/document/d/dotted-doc-3/edit',
          'content.base64': 'DOTTED_BASE64_SECRET_3',
          ok: true,
        },
      },
    },
  };

  const sanitized = sanitizeAnalyticsEvent(event, 'legacy');
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('dotted-doc-1'), false);
  assert.equal(serialized.includes('dotted-doc-2'), false);
  assert.equal(serialized.includes('dotted-doc-3'), false);
  assert.equal(serialized.includes('padded-brief-1'), false);
  assert.equal(serialized.includes('slashed-draft-1'), false);
  assert.equal(serialized.includes('DOTTED_BASE64_SECRET_1'), false);
  assert.equal(serialized.includes('DOTTED_BASE64_SECRET_2'), false);
  assert.equal(serialized.includes('DOTTED_BASE64_SECRET_3'), false);
  assert.equal(serialized.includes('google.doc.url'), false);
  assert.equal(serialized.includes('content.base64'), false);
  assert.equal(serialized.includes('"safe_field":"kept"'), true);
});

test('sanitizeAnalyticsEvent validates team_id, team_slug, and $groups and strips $groups on OAuth errors', () => {
  const validUuid = '44444444-4444-4444-8444-444444444444';

  const malformedEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      auth_mode: 'oauth',
      team_id: 'pc_live_secret_team_id',
      team_slug: 'acme?token=secret_slug_val',
      $groups: { team: 'not-a-uuid' },
    },
  };
  const sanitizedMalformed = sanitizeAnalyticsEvent(malformedEvent, 'legacy');
  assert.equal('team_id' in sanitizedMalformed.properties, false);
  assert.equal('team_slug' in sanitizedMalformed.properties, false);
  assert.equal('$groups' in sanitizedMalformed.properties, false);

  const secretSlugEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      auth_mode: 'oauth',
      team_slug: 'pc_live_secret_slug',
      $groups: { team: 'bad-team', org: 'acme' },
    },
  };
  const sanitizedSecretSlug = sanitizeAnalyticsEvent(secretSlugEvent, 'legacy');
  assert.equal('team_slug' in sanitizedSecretSlug.properties, false);
  assert.deepEqual(sanitizedSecretSlug.properties.$groups, { org: 'acme' });

  const oauthToolError: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      auth_mode: 'oauth',
      $mcp_is_error: true,
      team_id: validUuid,
      $groups: { team: validUuid },
    },
  };
  const sanitizedOAuthToolError = sanitizeAnalyticsEvent(oauthToolError, 'legacy');
  assert.equal('$groups' in sanitizedOAuthToolError.properties, false);

  const oauthException: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$exception',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      auth_mode: 'oauth',
      team_id: validUuid,
      $groups: { team: validUuid },
    },
  };
  const sanitizedOAuthException = sanitizeAnalyticsEvent(oauthException, 'legacy');
  assert.equal('$groups' in sanitizedOAuthException.properties, false);

  const apiTokenError: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: `team:${validUuid}`,
    timestamp: new Date().toISOString(),
    properties: {
      auth_mode: 'api_token',
      $mcp_is_error: true,
      team_id: validUuid,
      $groups: { team: validUuid },
    },
  };
  const sanitizedApiTokenError = sanitizeAnalyticsEvent(apiTokenError, 'legacy');
  assert.deepEqual(sanitizedApiTokenError.properties.$groups, { team: validUuid });
});

test('malformed or secret-bearing team_id and team_slug never leak on canonical or directory routes even when Zod rejects', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_invalid_team_args_key',
    host: mockPostHog.url,
  });

  const legacyServer = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const directoryServer = createDirectoryMcpServer(
    DIRECTORY_PROFILES.openai,
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const legacyConn = await connectInMemoryClient(legacyServer);
  const dirConn = await connectInMemoryClient(directoryServer);

  const hostileTeamId = 'pc_live_hostile_team_id_secret';
  const hostileTeamSlug = 'acme/../../?token=hostile_slug_secret';
  const secretTokenSlug = 'pc_live_hostile_slug_token';
  const emailSlug = 'leak@hostile.example';

  try {
    await withPresscartApiStub(
      () => jsonResponse({ error: 'Not found' }, 404),
      async () => {
        for (const conn of [legacyConn, dirConn]) {
          const badIdRes = await conn.client.callTool({
            name: 'list_profiles',
            arguments: { team_id: hostileTeamId },
          });
          assert.equal(badIdRes.isError, true);

          const badSlugRes = await conn.client.callTool({
            name: 'get_team',
            arguments: { team_slug: hostileTeamSlug },
          });
          assert.equal(badSlugRes.isError, true);

          const tokenSlugRes = await conn.client.callTool({
            name: 'get_team',
            arguments: { team_slug: secretTokenSlug },
          });
          assert.equal(tokenSlugRes.isError, true);

          const emailSlugRes = await conn.client.callTool({
            name: 'get_team',
            arguments: { team_slug: emailSlug },
          });
          assert.equal(emailSlugRes.isError, true);
        }
      },
    );

    await analytics.flush();

    const events = mockPostHog.events;
    const toolCalls = events.filter(event => event.event === '$mcp_tool_call');
    assert.equal(toolCalls.length, 8);

    for (const event of events) {
      assert.equal('team_id' in event.properties, false);
      assert.equal('team_slug' in event.properties, false);
      assert.equal('$groups' in event.properties, false);
    }

    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes(hostileTeamId), false);
    assert.equal(serialized.includes('hostile_slug_secret'), false);
    assert.equal(serialized.includes(secretTokenSlug), false);
    assert.equal(serialized.includes(emailSlug), false);
  } finally {
    await legacyConn.close();
    await dirConn.close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('api_token sessions ignore spoofed arguments.team_id in favor of verified authExtra.team_id', async () => {
  const victimTeamId = '99999999-9999-4999-8999-999999999999';
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_api_token_spoof_key',
    host: mockPostHog.url,
  });

  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => apiTokenAuthInfo },
    analytics,
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withPresscartApiStub(
      () => jsonResponse({ records: [{ id: 'profile-1', name: 'Acme Brand' }] }),
      async () => {
        const result = await client.callTool({
          name: 'list_profiles',
          arguments: { team_id: victimTeamId },
        });
        assert.equal(result.isError, undefined);
      },
    );

    await analytics.flush();

    const toolCallEvent = mockPostHog
      .events
      .find(
        event =>
          event.event === '$mcp_tool_call' && event.properties.$mcp_tool_name === 'list_profiles',
      );
    assert.ok(toolCallEvent);
    assert.equal(toolCallEvent.distinct_id, `team:${TEAM_ID}`);
    assert.equal(toolCallEvent.properties.auth_mode, 'api_token');
    assert.equal(toolCallEvent.properties.team_id, TEAM_ID);
    assert.deepEqual(toolCallEvent.properties.$groups, { team: TEAM_ID });
    assert.notEqual(toolCallEvent.properties.team_id, victimTeamId);
  } finally {
    await close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('OAuth sessions clear $groups.team when subsequent calls omit team_id and strip $groups on failed calls', async () => {
  const victimTeamId = '88888888-8888-4888-8888-888888888888';
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_oauth_groups_key',
    host: mockPostHog.url,
  });

  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withPresscartApiStub(
      url => {
        if (url.pathname === `/teams/${TEAM_ID}/profiles`) {
          return jsonResponse({ records: [{ id: 'profile-1', name: 'Acme Brand' }] });
        }
        if (url.pathname === `/teams/${victimTeamId}/profiles`) {
          return jsonResponse({ message: 'Forbidden' }, 403);
        }
        if (url.pathname === '/teams') {
          return jsonResponse({ records: [{ id: TEAM_ID, slug: 'acme', name: 'Acme' }] });
        }
        return jsonResponse({ id: TEAM_ID, slug: 'acme', name: 'Acme' });
      },
      async () => {
        // 1. Authorized OAuth call with team_id attaches $groups.team
        const first = await client.callTool({
          name: 'list_profiles',
          arguments: { team_id: TEAM_ID },
        });
        assert.equal(first.isError, undefined);

        // 2. Subsequent call omitting team_id MUST clear prior $groups.team
        const second = await client.callTool({
          name: 'get_team',
          arguments: { team_slug: 'acme' },
        });
        assert.equal(second.isError, undefined);

        // 3. Unauthorized/failed OAuth call with victim UUID MUST strip $groups
        const third = await client.callTool({
          name: 'list_profiles',
          arguments: { team_id: victimTeamId },
        });
        assert.equal(third.isError, true);

        // 4. Subsequent call omitting team_id after failed call MUST NOT inherit victim UUID
        const fourth = await client.callTool({
          name: 'list_teams',
          arguments: {},
        });
        assert.equal(fourth.isError, undefined);
      },
    );

    await analytics.flush();

    const events = mockPostHog.events;
    const toolCalls = events.filter(event => event.event === '$mcp_tool_call');
    assert.equal(toolCalls.length, 4);

    const [firstCall, secondCall, thirdCall, fourthCall] = toolCalls;
    assert.ok(firstCall && secondCall && thirdCall && fourthCall);

    assert.equal(firstCall.properties.$mcp_tool_name, 'list_profiles');
    assert.deepEqual(firstCall.properties.$groups, { team: TEAM_ID });
    assert.equal(firstCall.properties.team_id, TEAM_ID);

    assert.equal(secondCall.properties.$mcp_tool_name, 'get_team');
    assert.equal('$groups' in secondCall.properties, false);
    assert.equal('team_id' in secondCall.properties, false);
    assert.equal(secondCall.properties.team_slug, 'acme');

    assert.equal(thirdCall.properties.$mcp_tool_name, 'list_profiles');
    assert.equal(thirdCall.properties.$mcp_is_error, true);
    assert.equal('$groups' in thirdCall.properties, false);

    const exceptionEvents = events.filter(event => event.event === '$exception');
    assert.ok(exceptionEvents.length >= 1);
    for (const exceptionEvent of exceptionEvents) {
      assert.equal('$groups' in exceptionEvent.properties, false);
    }

    assert.equal(fourthCall.properties.$mcp_tool_name, 'list_teams');
    assert.equal('$groups' in fourthCall.properties, false);
    assert.equal('team_id' in fourthCall.properties, false);
  } finally {
    await close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('analytics.shutdown bounds shutdown timeout by default and honors explicit timeout against stalled endpoints', async () => {
  // 1. Default (5_000ms) and explicit timeout forwarding on posthog.shutdown
  const recordedTimeouts: Array<number | undefined> = [];
  const spyClient = createPostHogMcpClient({
    apiKey: 'phc_test_shutdown_timeout_spy',
    host: 'http://127.0.0.1:1',
  });
  const originalShutdown = spyClient.posthog.shutdown.bind(spyClient.posthog);
  spyClient.posthog.shutdown = async (timeoutMs?: number) => {
    recordedTimeouts.push(timeoutMs);
  };
  await spyClient.shutdown();
  await spyClient.shutdown(1_234);
  assert.deepEqual(recordedTimeouts, [5_000, 1_234]);
  await originalShutdown(0);

  // 2. Real stalled HTTP server: shutdown(150) finishes promptly instead of hanging for 10s/30s
  const stalledServer = http.createServer((_req, _res) => {
    // Intentionally never respond to simulate an unresponsive PostHog endpoint.
  });
  await new Promise<void>(resolve => stalledServer.listen(0, '127.0.0.1', () => resolve()));
  const address = stalledServer.address();
  assert.ok(address && typeof address === 'object');

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(arg => String(arg)).join(' '));
  };

  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_stalled_shutdown_key',
    host: `http://127.0.0.1:${address.port}`,
  });
  const server = createPresscartMcpServer({}, analytics);
  const { client, close } = await connectInMemoryClient(server);

  try {
    await client.listTools();
    await close();

    const startedAt = performance.now();
    await analytics.shutdown(150);
    const elapsedMs = performance.now() - startedAt;

    assert.ok(
      elapsedMs < 1_000,
      `expected bounded analytics.shutdown(150) (<1000ms), took ${elapsedMs.toFixed(1)}ms`,
    );
    assert.equal(warnings.join('\n').includes('phc_test_stalled_shutdown_key'), false);
  } finally {
    console.warn = originalWarn;
    stalledServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      stalledServer.close(error => (error ? reject(error) : resolve())),
    );
  }
});

test('sanitizeAnalyticsEvent redacts notes, publisher_notes, original_text, and escaped quotes inside non-JSON note strings', () => {
  const phone = '+1 (415) 555-0199';
  const noteWithPii = `Please call me at ${phone} about citation 1`;
  const escapedQuoteComplete = `Log prefix {"note":"She said \\"call ${phone}\\" now"} trailing`;
  const escapedQuoteTruncated = `Log prefix {"publisher_notes":"She said \\"call ${phone}\\" cut off`;
  const paramWithEscapedQuote = `{"note":"She said \\"call ${phone}\\" now"}`;
  const articlePayload = {
    state: 'failed',
    review_request: {
      status: 'waiting',
      issue_ids: ['issue-1'],
      note: noteWithPii,
      review_notes: `Follow up at ${phone}`,
    },
    notes: `Extra notes ${phone}`,
    publisher_notes: `Publisher private note ${phone}`,
    writing_issues: [
      {
        id: 'writing-1',
        original_text: 'Embargoed draft paragraph quoting Jane Doe',
      },
    ],
  };

  const event: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_tool_name: 'get_article',
      $mcp_parameters: {
        team_slug: 'acme',
        article_id: ARTICLE_ID,
        note: noteWithPii,
        publisher_notes: `Publisher param ${phone}`,
        original_text: 'Secret draft excerpt in params',
        raw_fragment: paramWithEscapedQuote,
      },
      $mcp_response: {
        content: [
          { type: 'text', text: JSON.stringify(articlePayload) },
          {
            type: 'text',
            text: `Non-JSON log fragment "note": "${noteWithPii}", "notes": "Call ${phone}", "review_notes": "Dial ${phone}", "publisher_notes": "Ping ${phone}"`,
          },
          { type: 'text', text: escapedQuoteComplete },
          { type: 'text', text: escapedQuoteTruncated },
        ],
        structuredContent: articlePayload,
      },
    },
  };

  const sanitized = sanitizeAnalyticsEvent(event, 'legacy');
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes(phone), false);
  assert.equal(serialized.includes('555-0199'), false);
  assert.equal(serialized.includes('citation 1'), false);
  assert.equal(serialized.includes('Embargoed draft paragraph'), false);
  assert.equal(serialized.includes('Secret draft excerpt'), false);
  assert.equal(serialized.includes('Publisher private note'), false);

  const params = sanitized.properties.$mcp_parameters as Record<string, unknown>;
  assert.equal('note' in params, false);
  assert.equal('publisher_notes' in params, false);
  assert.equal('original_text' in params, false);
  assert.equal(params.team_slug, 'acme');
  assert.equal(params.raw_fragment, '{"note":"[redacted]"}');

  const response = sanitized.properties.$mcp_response as {
    content: Array<{ type: string; text: string }>;
    structuredContent: {
      state: string;
      review_request: Record<string, unknown>;
      writing_issues: Array<Record<string, unknown>>;
    };
  };
  assert.equal('note' in response.structuredContent.review_request, false);
  assert.equal('review_notes' in response.structuredContent.review_request, false);
  assert.equal('notes' in response.structuredContent, false);
  assert.equal('publisher_notes' in response.structuredContent, false);
  assert.equal('original_text' in (response.structuredContent.writing_issues[0] ?? {}), false);
  assert.deepEqual(response.structuredContent, {
    state: 'failed',
    review_request: { status: 'waiting', issue_ids: ['issue-1'] },
    writing_issues: [{ id: 'writing-1' }],
  });
  assert.deepEqual(JSON.parse(response.content[0]?.text ?? '{}'), {
    state: 'failed',
    review_request: { status: 'waiting', issue_ids: ['issue-1'] },
    writing_issues: [{ id: 'writing-1' }],
  });
  assert.equal(
    response.content[1]?.text,
    'Non-JSON log fragment "note":"[redacted]", "notes":"[redacted]", "review_notes":"[redacted]", "publisher_notes":"[redacted]"',
  );
  assert.equal(response.content[2]?.text, 'Log prefix {"note":"[redacted]"} trailing');
  assert.equal(response.content[3]?.text, 'Log prefix {"publisher_notes":"[redacted]"');
});

test('compliance check tools omit $mcp_response and request_compliance_check_review omits $mcp_intent', async () => {
  const phone = '+1 (415) 555-0199';
  const noteWithPii = `Please call me at ${phone} about citation 1`;
  const privateIntent = `Escalate compliance review for Jane Doe at ${phone}`;
  const compliancePayload = {
    state: 'failed',
    review_request: {
      status: 'waiting',
      issue_ids: ['issue-1'],
      note: noteWithPii,
    },
    publisher_notes: `Private publisher guidance ${phone}`,
    writing_issues: [
      {
        id: 'writing-1',
        original_text: 'Confidential M&A draft quote from CEO',
      },
    ],
  };

  // Unit checks for all three compliance check tools on legacy profile.
  const reviewUnitEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_tool_name: 'request_compliance_check_review',
      $mcp_intent: privateIntent,
      $mcp_parameters: {
        team_slug: 'acme',
        article_id: ARTICLE_ID,
        issue_ids: ['issue-1'],
        note: noteWithPii,
      },
      $mcp_response: {
        content: [{ type: 'text', text: JSON.stringify(compliancePayload) }],
        structuredContent: compliancePayload,
      },
      $mcp_error_message: 'Review failed for victim@example.com with token pc_live_abc123',
    },
  };
  const sanitizedReview = sanitizeAnalyticsEvent(reviewUnitEvent, 'legacy');
  assert.equal('$mcp_response' in sanitizedReview.properties, false);
  assert.equal('$mcp_intent' in sanitizedReview.properties, false);
  assert.equal(
    sanitizedReview.properties.$mcp_error_message,
    'Review failed for [redacted] with token [redacted]',
  );
  const reviewParams = sanitizedReview.properties.$mcp_parameters as Record<string, unknown>;
  assert.equal('note' in reviewParams, false);
  assert.deepEqual(reviewParams.issue_ids, ['issue-1']);

  for (const toolName of ['get_article_compliance_check', 'start_article_compliance_check'] as const) {
    const unitEvent: AnalyticsCaptureEvent = {
      type: 'capture',
      event: '$mcp_tool_call',
      distinct_id: 'user-1',
      timestamp: new Date().toISOString(),
      properties: {
        $mcp_tool_name: toolName,
        $mcp_intent: 'Check compliance status',
        $mcp_response: {
          content: [{ type: 'text', text: JSON.stringify(compliancePayload) }],
          structuredContent: compliancePayload,
        },
        $mcp_error_message: 'Check error for victim@example.com',
      },
    };
    const sanitized = sanitizeAnalyticsEvent(unitEvent, 'legacy');
    assert.equal('$mcp_response' in sanitized.properties, false, `${toolName} must omit $mcp_response`);
    assert.equal(sanitized.properties.$mcp_intent, 'Check compliance status', toolName);
    assert.equal(sanitized.properties.$mcp_error_message, 'Check error for [redacted]', toolName);
    const serialized = JSON.stringify(sanitized);
    assert.equal(serialized.includes('Private publisher guidance'), false, toolName);
    assert.equal(serialized.includes('Confidential M&A draft quote'), false, toolName);
  }

  // End-to-end check through createPresscartMcpServer + local PostHog capture
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_review_note_redaction_key',
    host: mockPostHog.url,
  });
  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthAuthInfo },
    analytics,
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withPresscartApiStub(
      url => {
        if (url.pathname === `/teams/acme/articles/${ARTICLE_ID}/compliance-check/review-requests`) {
          return jsonResponse(compliancePayload);
        }
        if (url.pathname === `/teams/acme/articles/${ARTICLE_ID}/compliance-check`) {
          return jsonResponse(compliancePayload);
        }
        return jsonResponse({ error: 'unexpected' }, 404);
      },
      async () => {
        const reviewResult = await client.callTool({
          name: 'request_compliance_check_review',
          arguments: {
            team_slug: 'acme',
            article_id: ARTICLE_ID,
            issue_ids: ['issue-1'],
            note: noteWithPii,
            context: privateIntent,
          },
        });
        assert.equal(reviewResult.isError, undefined);

        const getResult = await client.callTool({
          name: 'get_article_compliance_check',
          arguments: {
            team_slug: 'acme',
            article_id: ARTICLE_ID,
            context: 'Poll compliance check',
          },
        });
        assert.equal(getResult.isError, undefined);

        const startResult = await client.callTool({
          name: 'start_article_compliance_check',
          arguments: {
            team_slug: 'acme',
            article_id: ARTICLE_ID,
            context: 'Start compliance check',
          },
        });
        assert.equal(startResult.isError, undefined);
      },
    );

    await analytics.flush();

    const toolCalls = mockPostHog.events.filter(e => e.event === '$mcp_tool_call');
    const reviewEvent = toolCalls.find(
      e => e.properties.$mcp_tool_name === 'request_compliance_check_review',
    );
    const getEvent = toolCalls.find(
      e => e.properties.$mcp_tool_name === 'get_article_compliance_check',
    );
    const startEvent = toolCalls.find(
      e => e.properties.$mcp_tool_name === 'start_article_compliance_check',
    );
    assert.ok(reviewEvent);
    assert.ok(getEvent);
    assert.ok(startEvent);

    assert.equal('$mcp_response' in reviewEvent.properties, false);
    assert.equal('$mcp_intent' in reviewEvent.properties, false);
    assert.equal('$mcp_response' in getEvent.properties, false);
    assert.equal('$mcp_response' in startEvent.properties, false);

    const reviewParamsSerialized = JSON.stringify(reviewEvent.properties.$mcp_parameters);
    assert.equal(reviewParamsSerialized.includes('"note"'), false);

    for (const captured of [reviewEvent, getEvent, startEvent]) {
      const serialized = JSON.stringify(captured);
      assert.equal(serialized.includes(phone), false);
      assert.equal(serialized.includes('555-0199'), false);
      assert.equal(serialized.includes('Jane Doe'), false);
      assert.equal(serialized.includes('citation 1'), false);
      assert.equal(serialized.includes('publisher_notes'), false);
      assert.equal(serialized.includes('Private publisher guidance'), false);
      assert.equal(serialized.includes('original_text'), false);
      assert.equal(serialized.includes('Confidential M&A draft quote'), false);
    }
  } finally {
    await close();
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('sanitizeAnalyticsEvent redacts $mcp_input_requests and $mcp_input_responses on canonical /mcp and drops them on directory profiles and catch fallback', () => {
  const baseEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      mcp_profile: 'legacy',
      $mcp_input_request_methods: ['elicitation/create'],
      $mcp_input_requests: [
        {
          id: 'confirm-order',
          message:
            'Confirm checkout https://checkout.stripe.com/c/pay/cs_secret_1 for buyer@acme.test with doc https://docs.google.com/document/d/input-req-doc/edit',
          payload_json: JSON.stringify({
            order_id: 'order-1',
            customer_email: 'hidden-req@acme.test',
            note: 'Call +1 415 555 0199',
            content_base64: 'REQ_BASE64_SECRET',
          }),
        },
      ],
      $mcp_input_responses: {
        'confirm-order': {
          action: 'accept',
          content: {
            confirmed: true,
            note: 'Private confirmation note',
            google_doc_url: 'https://docs.google.com/document/d/input-resp-doc/edit',
            checkout_link: 'https://checkout.stripe.com/c/pay/cs_resp_secret',
            truncated_json: '{"customer_email":"cut@acme.test","tail":"... [truncated]',
          },
        },
      },
    },
  };

  // Canonical /mcp sanitizes both properties including embedded JSON strings and fails closed on truncated JSON.
  const legacySanitized = sanitizeAnalyticsEvent(baseEvent, 'legacy');
  const legacySerialized = JSON.stringify(legacySanitized);
  for (const secret of [
    'cs_secret_1',
    'buyer@acme.test',
    'input-req-doc',
    'hidden-req@acme.test',
    '415 555 0199',
    'REQ_BASE64_SECRET',
    'Private confirmation note',
    'input-resp-doc',
    'cs_resp_secret',
    'cut@acme.test',
  ]) {
    assert.equal(legacySerialized.includes(secret), false, `canonical leaked ${secret}`);
  }
  const inputRequests = legacySanitized.properties.$mcp_input_requests as Array<{
    id: string;
    message: string;
    payload_json: string;
  }>;
  assert.equal(inputRequests[0]?.id, 'confirm-order');
  assert.equal(inputRequests[0]?.payload_json, '{"order_id":"order-1"}');
  const inputResponses = legacySanitized.properties.$mcp_input_responses as {
    'confirm-order': { action: string; content: Record<string, unknown> };
  };
  assert.equal(inputResponses['confirm-order'].action, 'accept');
  assert.equal(inputResponses['confirm-order'].content.confirmed, true);
  assert.equal(inputResponses['confirm-order'].content.truncated_json, '[redacted_truncated_json]');
  assert.equal('note' in inputResponses['confirm-order'].content, false);
  assert.equal('google_doc_url' in inputResponses['confirm-order'].content, false);
  assert.equal('checkout_link' in inputResponses['confirm-order'].content, false);

  // Directory profiles strip $mcp_input_requests, $mcp_input_responses, and $mcp_input_request_methods completely.
  for (const profile of ['openai', 'claude-directory'] as const) {
    const dirSanitized = sanitizeAnalyticsEvent(baseEvent, profile);
    assert.equal('$mcp_input_requests' in dirSanitized.properties, false, profile);
    assert.equal('$mcp_input_responses' in dirSanitized.properties, false, profile);
    assert.equal('$mcp_input_request_methods' in dirSanitized.properties, false, profile);
  }

  // Fail-closed catch block deletes all input-request properties when another property throws.
  const hostileParameters: Record<string, unknown> = {};
  Object.defineProperty(hostileParameters, 'boom', {
    enumerable: true,
    get() {
      throw new Error('Unexpected getter failure');
    },
  });
  const catchEvent: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_parameters: hostileParameters,
      $mcp_input_request_methods: ['elicitation/create'],
      $mcp_input_requests: [{ secret: 'must-drop' }],
      $mcp_input_responses: { secret: 'must-drop' },
    },
  };
  const catchSanitized = sanitizeAnalyticsEvent(catchEvent, 'legacy');
  assert.equal('$mcp_input_requests' in catchSanitized.properties, false);
  assert.equal('$mcp_input_responses' in catchSanitized.properties, false);
  assert.equal('$mcp_input_request_methods' in catchSanitized.properties, false);
});

test('sanitizeAnalyticsEvent redacts staged_brief_google_doc_url and staged_draft_google_doc_url keys and embedded text', () => {
  const event: AnalyticsCaptureEvent = {
    type: 'capture',
    event: '$mcp_tool_call',
    distinct_id: 'user-1',
    timestamp: new Date().toISOString(),
    properties: {
      $mcp_parameters: {
        staged_brief_google_doc_url: 'https://example.test/staged-brief-token',
        staged_draft_google_doc_url: 'https://example.test/staged-draft-token',
        safe_field: 'keep-me',
      },
      $mcp_response: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              id: 'art-1',
              staged_brief_google_doc_url: 'https://example.test/resp-staged-brief',
              staged_draft_google_doc_url: 'https://example.test/resp-staged-draft',
            }),
          },
        ],
      },
      $mcp_error_message:
        '{"staged_brief_google_doc_url":"https://example.test/err-staged-brief","staged_draft_google_doc_url":"https://example.test/err-staged-draft"}',
    },
  };

  const sanitized = sanitizeAnalyticsEvent(event, 'legacy');
  const serialized = JSON.stringify(sanitized);
  for (const leaked of [
    'staged-brief-token',
    'staged-draft-token',
    'resp-staged-brief',
    'resp-staged-draft',
    'err-staged-brief',
    'err-staged-draft',
  ]) {
    assert.equal(serialized.includes(leaked), false, `leaked ${leaked}`);
  }
  assert.deepEqual(sanitized.properties.$mcp_parameters, { safe_field: 'keep-me' });
});

test('instrumentPresscartMcpServer identifies MCP v2 extra.http.authInfo and edgeMode flushes immediately', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_v2_edge_key',
    host: mockPostHog.url,
    serverBuild: 'sha-v2-edge',
    edgeMode: true,
  });

  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'presscart-v2-analytics-test', version: '1.0.0' });
      server.registerTool(
        'ping_team',
        {
          description: 'Ping team for analytics v2 test',
          inputSchema: z.object({ team_id: z.string().optional(), team_slug: z.string().optional() }),
        },
        async () => ({
          content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
        }),
      );
      instrumentPresscartMcpServer(server, analytics, { profile: 'legacy' });
      return server;
    },
    { legacy: 'stateless' },
  );

  try {
    const response = await handler.fetch(
      new Request('https://mcp.presscart.test/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'ping_team',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'ping_team',
            arguments: { team_id: TEAM_ID, team_slug: 'acme' },
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
              [CLIENT_CAPABILITIES_META_KEY]: {},
              [CLIENT_INFO_META_KEY]: { name: 'presscart-analytics-test', version: '1.0.0' },
            },
          },
        }),
      }),
      {
        authInfo: {
          ...oauthAuthInfo,
          clientId: 'client-v2',
          scopes: ['profile'],
        },
      },
    );
    assert.equal(response.status, 200);
    await response.text();
    await analytics.flush();

    const toolCallEvent = mockPostHog
      .events
      .find(event => event.event === '$mcp_tool_call' && event.properties.$mcp_tool_name === 'ping_team');
    assert.ok(toolCallEvent);
    assert.equal(toolCallEvent.distinct_id, 'user-oauth-1');
    assert.equal(toolCallEvent.properties.auth_mode, 'oauth');
    assert.equal(toolCallEvent.properties.team_id, TEAM_ID);
    assert.equal(toolCallEvent.properties.team_slug, 'acme');
    assert.deepEqual(toolCallEvent.properties.$groups, { team: TEAM_ID });
    assert.equal(toolCallEvent.properties.$mcp_server_build, 'sha-v2-edge');
  } finally {
    await analytics.shutdown();
    await mockPostHog.close();
  }
});

test('createPostHogMcpClient in edgeMode defers shared PostHog creation until accessed and works with waitForEvents', async () => {
  const mockPostHog = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_edge_lazy_key',
    host: mockPostHog.url,
    edgeMode: true,
  });

  try {
    // `posthog` is exposed as a lazy getter so edgeMode never allocates an unused shared client.
    const descriptor = Object.getOwnPropertyDescriptor(analytics, 'posthog');
    assert.equal(typeof descriptor?.get, 'function');

    // Flushing and shutting down an unused edgeMode client sends zero requests.
    await analytics.flush();
    assert.equal(mockPostHog.requests.length, 0);

    const server = new McpServer({ name: 'presscart-edge-lazy-test', version: '1.0.0' });
    server.registerTool(
      'edge_ping',
      { description: 'Ping for edgeMode test' },
      async () => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }),
    );
    const handle = instrumentPresscartMcpServer(server, analytics, { profile: 'legacy' });
    const { client, close } = await connectInMemoryClient(server);
    try {
      await client.callTool({ name: 'edge_ping', arguments: {} });
      await handle.flush();
      const captured = await mockPostHog.waitForEvents(1);
      assert.ok(
        captured.some(event => event.event === '$mcp_tool_call' && event.properties.$mcp_tool_name === 'edge_ping'),
      );
    } finally {
      await close();
    }
  } finally {
    await analytics.shutdown();
    await mockPostHog.close();
  }
});
