import { spawnSync } from 'node:child_process';

const FIX =
  'Remove Co-Authored-By, Generated-by, and Claude-Session trailers that name Claude, Anthropic, Codex, or OpenAI. Commits are authored by people; delete the trailer.';

const AGENT_NAME = /\b(claude|anthropic|openai|chatgpt|codex)\b/i;
const AGENT_EMAIL_DOMAIN = /@(anthropic|openai)\.com$/i;
const ATTRIBUTION_TOKEN = /^(co-authored-by|generated-by)$/i;
const SESSION_TOKEN = /^claude-session$/i;
const TRAILER_LINE = /^(co-authored-by|generated-by|claude-session)\s*:/i;

export function trailerNoAgentAttribution(parsed, when = 'always') {
  const raw = typeof parsed.raw === 'string' ? parsed.raw : '';
  const hits = [...agentAttributionLines(raw).values()];
  const found = hits.length > 0;
  const valid = when === 'never' ? found : !found;
  if (valid) return [true];
  return [false, `${FIX} Found: ${hits.join(' | ')}.`];
}

function agentAttributionLines(raw) {
  const hits = new Map();
  for (const line of trailerLines(raw)) {
    const trimmed = line.trim();
    const match = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const token = match[1];
    const value = match[2] ?? '';
    if (SESSION_TOKEN.test(token) || (ATTRIBUTION_TOKEN.test(token) && namesAgent(value))) {
      const canonical = trimmed.replace(/\s*:\s*/, ': ').replace(/\s+/g, ' ');
      hits.set(canonical.toLowerCase(), canonical);
    }
  }
  return hits;
}

function namesAgent(value) {
  const address = /<([^<>]+)>/.exec(value);
  const bareEmail = /^\S+@\S+$/.test(value.trim()) ? value.trim() : '';
  const email = (address?.[1] ?? bareEmail).trim();
  if (AGENT_EMAIL_DOMAIN.test(email)) return true;
  const name = (address ? value.slice(0, address.index) : bareEmail ? '' : value).trim();
  return AGENT_NAME.test(name);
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
    if (TRAILER_LINE.test(trimmed)) lines.add(trimmed);
  }
  return lines;
}
