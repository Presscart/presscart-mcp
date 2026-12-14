import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import lint from '@commitlint/lint';
import load from '@commitlint/load';
import type { LintOptions } from '@commitlint/types';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const loaded = await load({}, { cwd: repoRoot });
const rawParserOpts = loaded.parserPreset?.parserOpts;
const parserOpts: LintOptions['parserOpts'] =
  rawParserOpts !== null && typeof rawParserOpts === 'object'
    ? (rawParserOpts as LintOptions['parserOpts'])
    : undefined;

const FIX =
  'Remove Co-Authored-By, Generated-by, and Claude-Session trailers that name Claude, Anthropic, Codex, or OpenAI.';

// 0d68758cf4044cde7786963b26fedc2a1e410e93
const PROMPT_PARAMETER_COMMIT = `fix(auth): accept the OIDC prompt parameter on facade authorize

MCP clients such as Claude Code send prompt=consent on the authorization
request. The facade's fail-closed parameter allowlist rejected it with
invalid_request before the request reached Supabase, breaking the hosted
OAuth flow for every such client. Accept prompt, validate its value
against the OIDC-defined set, and forward it upstream.

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
`;

// 479561db261ecd0965fcc16909619b02e0abe153
const REGISTRY_METADATA_COMMIT = `chore: add registry metadata (server.json, glama.json)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_018MyBj9q77Wvxa3UzJfigmf
`;

async function lintMessage(message: string) {
  return lint(message, loaded.rules, {
    parserOpts,
    plugins: loaded.plugins,
  });
}

function agentTrailerError(report: Awaited<ReturnType<typeof lintMessage>>) {
  return report.errors.find(error => error.name === 'trailer-no-agent-attribution');
}

test('rejects the Co-Authored-By Claude trailer from 0d68758', async () => {
  const report = await lintMessage(PROMPT_PARAMETER_COMMIT);
  const error = agentTrailerError(report);
  assert.ok(error, 'trailer-no-agent-attribution must fail this commit');
  assert.ok(error.message?.includes(FIX), error.message);
});

test('rejects the Claude-Session trailer from 479561d', async () => {
  const report = await lintMessage(REGISTRY_METADATA_COMMIT);
  assert.equal(report.valid, false);
  assert.ok(agentTrailerError(report));
});

test('rejects a Claude-Session trailer with no co-author line', async () => {
  const report = await lintMessage(`chore: add registry metadata

Claude-Session: https://claude.ai/code/session_example
`);
  assert.equal(report.valid, false);
  assert.ok(agentTrailerError(report));
});

test('rejects Generated-by and Codex co-author trailers', async () => {
  const generatedBy = await lintMessage(`fix(auth): forward the prompt parameter

Generated-by: Claude Fable 5 <noreply@anthropic.com>
`);
  const codex = await lintMessage(`fix(auth): forward the prompt parameter

Co-authored-by: Codex <noreply@openai.com>
`);
  const nameOnly = await lintMessage(`fix(auth): forward the prompt parameter

Co-authored-by: ChatGPT <bot@example.com>
`);
  const claudeOnly = await lintMessage(`fix(auth): forward the prompt parameter

Co-authored-by: Claude <bot@example.com>
`);
  const domainOnly = await lintMessage(`fix(auth): forward the prompt parameter

Generated-by: Build Bot <bot@openai.com>
`);
  assert.ok(agentTrailerError(generatedBy));
  assert.ok(agentTrailerError(codex));
  assert.ok(agentTrailerError(nameOnly));
  assert.ok(agentTrailerError(claudeOnly));
  assert.ok(agentTrailerError(domainOnly));
});

test('allows Claude Code mentions that are not attribution trailers', async () => {
  const sentence = await lintMessage(`fix(auth): forward the prompt parameter

Generated with Claude Code is the stock footer, not a trailer.
`);
  const bracketed = await lintMessage(`fix(auth): forward the prompt parameter

Generated with [Claude Code](https://claude.com/claude-code)
`);
  const localPart = await lintMessage(`fix(auth): forward the prompt parameter

Co-authored-by: Maria <maria.claude@presscart.com>
`);
  const signedOff = await lintMessage(`fix(auth): forward the prompt parameter

Signed-off-by: Jane Doe <jane@example.com>
`);
  const humanNamedClaude = await lintMessage(`fix(auth): forward the prompt parameter

Co-authored-by: Claude Dupont <cd@example.com>
`);
  const quotedTrailer = await lintMessage(`fix(auth): document the forbidden trailer

The line below is an example, not metadata.

\`\`\`
Co-Authored-By: Claude <claude@anthropic.com>
\`\`\`

That example is not a trailer.
`);
  assert.equal(sentence.valid, true, sentence.errors.map(error => error.message).join('\n'));
  assert.equal(bracketed.valid, true, bracketed.errors.map(error => error.message).join('\n'));
  assert.equal(localPart.valid, true, localPart.errors.map(error => error.message).join('\n'));
  assert.equal(signedOff.valid, true, signedOff.errors.map(error => error.message).join('\n'));
  assert.equal(humanNamedClaude.valid, true, humanNamedClaude.errors.map(error => error.message).join('\n'));
  assert.equal(quotedTrailer.valid, true, quotedTrailer.errors.map(error => error.message).join('\n'));
});

test('allows the 0d68758 message once the Claude trailer is gone', async () => {
  const report = await lintMessage(PROMPT_PARAMETER_COMMIT.replace(/^Co-Authored-By:.*\n/m, ''));
  assert.equal(report.valid, true, report.errors.map(error => error.message).join('\n'));
});

test('allows human co-authors and product names in the body', async () => {
  const devrenzz = await lintMessage(`feat(directory): return the account display name

Co-authored-by: devrenzz <renz@presscart.com>
`);
  const edgar = await lintMessage(`feat(directory): return the account display name

Co-authored-by: Edgar <liedgarh@gmail.com>
`);
  const productNames = await lintMessage(`fix(plugin): load the server in ChatGPT and Codex

ChatGPT and Codex both read the plugin manifest.
`);
  const release = await lintMessage('chore(release): 1.5.0 [skip ci]\n');
  assert.equal(devrenzz.valid, true, devrenzz.errors.map(error => error.message).join('\n'));
  assert.equal(edgar.valid, true, edgar.errors.map(error => error.message).join('\n'));
  assert.equal(productNames.valid, true, productNames.errors.map(error => error.message).join('\n'));
  assert.equal(release.valid, true, release.errors.map(error => error.message).join('\n'));
});
