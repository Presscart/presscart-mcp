import assert from 'node:assert/strict';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  jsonResponse,
  withStubbedFetch,
  type FetchResponder,
  type RecordedRequest,
} from '../directory/mcp-client.fixtures.js';
import { isRecord } from '../utils/is-record.js';
import type { ServerOptions } from '../utils/tool-context.js';

export { isRecord, jsonResponse, withStubbedFetch, type FetchResponder, type RecordedRequest };

export type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
};

export type ToolInputSchema = z.ZodRawShape | z.ZodType;
export type ToolObjectInputSchema = z.ZodObject<Record<string, z.ZodType>>;

export type ToolConfig<TSchema extends ToolInputSchema = ToolObjectInputSchema> = {
  title?: string;
  description: string;
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
  inputSchema: TSchema;
  outputSchema?: z.ZodType;
};

export type RegisteredTool<TSchema extends ToolInputSchema = ToolObjectInputSchema> = {
  config: ToolConfig<TSchema>;
  handler: (input: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
};

export type ToolRegistrar = (server: McpServer, options: ServerOptions) => void;

function isZodSchema(schema: ToolInputSchema): schema is z.ZodType {
  return 'safeParse' in schema && typeof schema.safeParse === 'function';
}

export function toInputSchema(schema: ToolInputSchema): z.ZodType {
  return isZodSchema(schema) ? schema : z.object(schema);
}

export function createToolHarness<TSchema extends ToolInputSchema = ToolObjectInputSchema>(
  register: ToolRegistrar,
  options: ServerOptions = {}
): Map<string, RegisteredTool<TSchema>> {
  const tools = new Map<string, RegisteredTool<TSchema>>();

  register(
    {
      registerTool(
        toolName: string,
        config: ToolConfig<TSchema>,
        handler: RegisteredTool<TSchema>['handler']
      ) {
        tools.set(toolName, { config, handler });
      },
    } as unknown as McpServer,
    options
  );

  return tools;
}

export function getRegisteredTool<TSchema extends ToolInputSchema = ToolObjectInputSchema>(
  register: ToolRegistrar,
  name: string,
  options: ServerOptions = {}
): RegisteredTool<TSchema> {
  const tool = createToolHarness<TSchema>(register, options).get(name);
  assert.ok(tool, `${name} should be registered`);
  return tool;
}

export function apiTokenExtra(teamId?: string) {
  return {
    authInfo: {
      token: 'api-token-placeholder',
      extra: {
        source: 'api_token',
        presscart_api_token: 'api-token-placeholder',
        ...(teamId ? { team_id: teamId } : {}),
      },
    },
  };
}

export function oauthExtra(grantId = 'grant-1') {
  return {
    authInfo: {
      token: 'access-token-placeholder',
      extra: {
        source: 'mcp',
        sub: 'user-oauth-1',
        oauth_grant_id: grantId,
      },
    },
  };
}

export function toolOutput(result: ToolResult | undefined): Record<string, unknown> {
  assert.ok(result, 'tool handler should return a result');
  const parsed: unknown = JSON.parse(result.content[0]?.text ?? 'null');
  assert.deepEqual(result.structuredContent, parsed);
  assert.ok(isRecord(parsed), 'tool output should be a JSON object');
  return parsed;
}

export function toolArrayOutput(result: ToolResult | undefined): unknown[] {
  assert.ok(result, 'tool handler should return a result');
  const parsed: unknown = JSON.parse(result.content[0]?.text ?? 'null');
  assert.ok(Array.isArray(parsed), 'tool output should be a JSON array');
  assert.deepEqual(result.structuredContent, { records: parsed });
  return parsed;
}

export function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (isRecord(value)) {
    for (const [key, nested] of Object.entries(value)) {
      keys.add(key);
      collectKeys(nested, keys);
    }
  }
  return keys;
}
