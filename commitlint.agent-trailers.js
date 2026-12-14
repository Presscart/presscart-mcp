import { spawnSync } from 'node:child_process';

const FIX =
  'Remove Co-Authored-By, Generated-by, and Claude-Session trailers that name Claude, Anthropic, Codex, or OpenAI. Commits are authored by people; delete the trailer.';

const AGENT_IDENTITY = /^(?:claude|anthropic|openai|chatgpt|codex)$/i;
const AGENT_PRODUCT =
  /^claude(?:\s+(?:fable|opus|sonnet|haiku|code)(?:\s+[\d.]+)?)?$/i;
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
  return AGENT_IDENTITY.test(name) || AGENT_PRODUCT.test(name);
}

function trailerLines(raw) {
  const parsed = spawnSync('git', ['interpret-trailers', '--parse'], {
    input: raw,
    encoding: 'utf8',
  });
  if (parsed.status === 0 && typeof parsed.stdout === 'string') {
    return parsed.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0);
  }
  return trailingTrailerBlock(raw);
}

function trailingTrailerBlock(raw) {
  const lines = raw.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const block = [];
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index].trim();
    if (!TRAILER_LINE.test(trimmed)) break;
    block.unshift(trimmed);
  }
  return block;
}
