import assert from 'node:assert/strict';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';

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

export type ToolConfig = {
  title?: string;
  description: string;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
  inputSchema: z.ZodRawShape;
};

export type RegisteredTool = {
  config: ToolConfig;
  handler: (input: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
};

export type ToolRegistrar = (server: McpServer, options: ServerOptions) => void;

export function createToolHarness(
  register: ToolRegistrar,
  options: ServerOptions = {}
): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();

  register(
    {
      registerTool(
        toolName: string,
        config: ToolConfig,
        handler: RegisteredTool['handler']
      ) {
        tools.set(toolName, { config, handler });
      },
    } as unknown as McpServer,
    options
  );

  return tools;
}

export function getRegisteredTool(
  register: ToolRegistrar,
  name: string,
  options: ServerOptions = {}
): RegisteredTool {
  const tool = createToolHarness(register, options).get(name);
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
