import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

process.env.PRESSCART_API_URL ??= 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN ??= 'internal-token-placeholder';
delete process.env.PRESSCART_APP_URL;

const { encodePathSegment } = await import('./url-segments.js');
const { registerPresscartTools } = await import('../tools/index.js');
const { DIRECTORY_TOOL_DEFINITIONS } = await import('../directory/tools/index.js');

const UNSAFE_PATH_INPUTS = [
  '',
  '   ',
  '.',
  '..',
  '...',
  '../orders',
  'a/b',
  'a\\b',
  'a?x=1',
  'a#frag',
  'a%2fb',
  'a&b=1',
  'a b',
  'a\nb',
  'a\x00b',
];

const VALID_TEAM_SLUGS = ['acme', 'acme.co', "o'neil", 'team~1', 'abc-123_456'];

test('encodePathSegment percent-encodes special characters and rejects empty, dot-only, or control-char segments', () => {
  assert.equal(encodePathSegment("o'neil.co:team@café", 'team_slug'), "o'neil.co%3Ateam%40caf%C3%A9");
  assert.equal(encodePathSegment('../settings', 'article_id'), '..%2Fsettings');

  for (const invalid of ['', '.', '..', '...', 'bad\nseg', 'bad\x00seg']) {
    assert.throws(() => encodePathSegment(invalid, 'segment'), /Invalid segment/);
  }
});

test('every registered canonical and directory tool rejects unsafe team_slug and comment_id path inputs', () => {
  const registered = new Map<string, z.ZodType>();

  registerPresscartTools(
    {
      registerTool(name: string, config: { inputSchema?: z.ZodType }, _handler: unknown) {
        if (config.inputSchema) registered.set(`canonical:${name}`, config.inputSchema);
      },
    } as never,
    {}
  );

  for (const definition of DIRECTORY_TOOL_DEFINITIONS.values()) {
    registered.set(`directory:${definition.name}`, definition.inputSchema);
  }

  let checkedSchemas = 0;
  for (const [toolName, inputSchema] of registered) {
    for (const fieldName of ['team_slug', 'comment_id'] as const) {
      const fieldSchema = schemaField(inputSchema, fieldName);
      if (!fieldSchema) continue;
      checkedSchemas += 1;

      for (const invalid of UNSAFE_PATH_INPUTS) {
        assert.equal(
          fieldSchema.safeParse(invalid).success,
          false,
          `${toolName}.${fieldName} must reject ${JSON.stringify(invalid)}`
        );
      }

      if (fieldName === 'team_slug') {
        for (const valid of VALID_TEAM_SLUGS) {
          assert.equal(
            fieldSchema.safeParse(valid).success,
            true,
            `${toolName}.team_slug must accept ${JSON.stringify(valid)}`
          );
        }
      }
    }
  }

  assert.ok(checkedSchemas >= 40, `expected to check at least 40 tool path schemas, checked ${checkedSchemas}`);
});

function schemaField(schema: z.ZodType, fieldName: string): z.ZodType | undefined {
  if (!(schema instanceof z.ZodObject)) return undefined;
  const field: unknown = schema.shape[fieldName];
  return field instanceof z.ZodType ? field : undefined;
}
