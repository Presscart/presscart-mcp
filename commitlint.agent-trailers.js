import { spawnSync } from 'node:child_process';

const FIX =
  'Remove Co-Authored-By, Generated-by, and Claude-Session trailers that name Claude, Anthropic, Codex, or OpenAI. Commits are authored by people; delete the trailer.';

const AGENT_VALUE = /\b(claude|anthropic|openai|chatgpt|codex)\b|@(anthropic|openai)\.com\b/i;
const ATTRIBUTION_TOKEN = /^(co-authored-by|generated-by|signed-off-by)$/i;
const SESSION_TOKEN = /^claude-session$/i;
const TRAILER_LINE = /^(co-authored-by|generated-by|signed-off-by|claude-session)\s*:/i;
const GENERATED_WITH_LINE = /^\s*generated with (?:\[claude code\]|claude code)\b/i;

export function trailerNoAgentAttribution(parsed, when = 'always') {
  const raw = typeof parsed.raw === 'string' ? parsed.raw : '';
  const hits = agentAttributionLines(raw);
  const found = hits.length > 0;
  const valid = when === 'never' ? found : !found;
  if (valid) return [true];
  const listed = hits.length > 0 ? ` Found: ${hits.join(' | ')}.` : '';
  return [false, `${FIX}${listed}`];
}

function agentAttributionLines(raw) {
  const hits = new Set();
  for (const line of trailerLines(raw)) {
    const trimmed = line.trim();
    if (GENERATED_WITH_LINE.test(trimmed)) {
      hits.add(trimmed);
      continue;
    }
    const match = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const token = match[1];
    const value = match[2] ?? '';
    if (SESSION_TOKEN.test(token) || (ATTRIBUTION_TOKEN.test(token) && AGENT_VALUE.test(value))) {
      hits.add(trimmed);
    }
  }
  return [...hits];
}

function trailerLines(raw) {
  const lines = new Set();
  const parsed = spawnSync('git', ['interpret-trailers', '--parse'], {
    input: raw,
    encoding: 'utf8',
  });
  if (parsed.status === 0 && typeof parsed.stdout === 'string') {
    for (const line of parsed.stdout.split(/\r?\n/)) {
      if (line.trim()) lines.add(line.trim());
    }
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (GENERATED_WITH_LINE.test(trimmed) || TRAILER_LINE.test(trimmed)) lines.add(trimmed);
  }
  return lines;
}
