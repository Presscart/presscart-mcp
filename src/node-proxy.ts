import { isIpv4, isIpv6 } from './utils/network.js';

export type TrustProxyPolicy =
  | { mode: 'disabled' }
  | { mode: 'loopback' }
  | { mode: 'private' }
  | { mode: 'allowlist'; ips: ReadonlySet<string> };

type ParsedIp =
  | { family: 4; octets: readonly [number, number, number, number]; canonical: string }
  | { family: 6; hextets: readonly number[]; canonical: string };

const IPV6_ZONE_PATTERN = /^([^%]+)%[A-Za-z0-9._-]+$/;

export function parseTrustProxyPolicy(raw?: string): TrustProxyPolicy {
  if (raw === undefined) {
    return { mode: 'disabled' };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { mode: 'disabled' };
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0') {
    return { mode: 'disabled' };
  }
  if (lower === 'loopback') {
    return { mode: 'loopback' };
  }
  if (lower === 'private') {
    return { mode: 'private' };
  }

  const parts = trimmed.split(',');
  const ips = new Set<string>();
  for (const part of parts) {
    const entry = part.trim();
    const parsed = entry.length > 0 ? parseIpAddress(entry, false) : undefined;
    if (parsed === undefined) {
      throw new Error(
        `Invalid MCP_TRUST_PROXY value "${raw}": expected "false", "0", "loopback", "private", or a comma-separated list of IP addresses.`,
      );
    }
    ips.add(parsed.canonical);
  }

  return { mode: 'allowlist', ips };
}

export function isLoopbackIpAddress(address: string | undefined): boolean {
  const parsed = parseIpAddress(address, true);
  if (parsed === undefined) return false;
  return isParsedLoopback(parsed);
}

export function isTrustedProxyPeer(
  remoteAddress: string | undefined,
  policy: TrustProxyPolicy,
): boolean {
  if (policy.mode === 'disabled') {
    return false;
  }

  const parsed = parseIpAddress(remoteAddress, true);
  if (parsed === undefined) {
    return false;
  }

  switch (policy.mode) {
    case 'loopback':
      return isParsedLoopback(parsed);
    case 'private':
      return isParsedPrivate(parsed);
    case 'allowlist':
      return policy.ips.has(parsed.canonical);
  }
}

export function resolveNodeClientIp(
  request: Request,
  remoteAddress: string | undefined,
  policy: TrustProxyPolicy,
): string | undefined {
  if (isTrustedProxyPeer(remoteAddress, policy)) {
    const rightmostHop = readRightmostHeaderToken(request.headers.get('x-forwarded-for'));
    if (rightmostHop !== undefined) {
      return normalizeReturnedIp(rightmostHop);
    }
  }

  if (remoteAddress === undefined) return undefined;
  const trimmed = remoteAddress.trim();
  return trimmed.length > 0 ? normalizeReturnedIp(trimmed) : undefined;
}

export function isNodeRequestSecure(
  request: Request,
  socketEncrypted: boolean,
  remoteAddress: string | undefined,
  policy: TrustProxyPolicy,
): boolean {
  if (socketEncrypted) {
    return true;
  }

  if (isTrustedProxyPeer(remoteAddress, policy)) {
    const rightmostProto = readRightmostHeaderToken(request.headers.get('x-forwarded-proto'));
    if (rightmostProto !== undefined) {
      return rightmostProto.toLowerCase() === 'https';
    }
  }

  // Strictly based on the real socket peer; never derived from X-Forwarded-For.
  return isLoopbackIpAddress(remoteAddress);
}

function readRightmostHeaderToken(headerValue: string | null): string | undefined {
  if (headerValue === null) return undefined;
  return headerValue
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .at(-1);
}

function normalizeReturnedIp(value: string): string {
  const parsed = parseIpAddress(value, true);
  if (parsed !== undefined && parsed.family === 4) {
    return parsed.canonical;
  }
  return value;
}

function parseIpAddress(value: string | undefined, allowZone: boolean): ParsedIp | undefined {
  if (value === undefined) return undefined;
  let normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return undefined;

  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }

  if (isIpv4(normalized)) {
    return parseIpv4(normalized);
  }

  if (allowZone && normalized.includes('%')) {
    const match = IPV6_ZONE_PATTERN.exec(normalized);
    if (match === null) return undefined;
    normalized = match[1];
  }

  if (!isIpv6(normalized)) {
    return undefined;
  }

  const hextets = expandIpv6Hextets(normalized);
  if (hextets === undefined) return undefined;

  // Unwrap IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:yyyy) to canonical IPv4.
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const octets: readonly [number, number, number, number] = [
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ];
    return {
      family: 4,
      octets,
      canonical: octets.join('.'),
    };
  }

  return {
    family: 6,
    hextets,
    canonical: hextets.map(group => group.toString(16).padStart(4, '0')).join(':'),
  };
}

function parseIpv4(value: string): ParsedIp {
  const parts = value.split('.').map(Number);
  const octets: readonly [number, number, number, number] = [
    parts[0],
    parts[1],
    parts[2],
    parts[3],
  ];
  return {
    family: 4,
    octets,
    canonical: octets.join('.'),
  };
}

function expandIpv6Hextets(value: string): number[] | undefined {
  const halves = value.split('::');
  if (halves.length > 2) return undefined;

  const parseSegment = (segment: string): number[] | undefined => {
    if (segment.length === 0) return [];
    const tokens = segment.split(':');
    const result: number[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.includes('.')) {
        if (index !== tokens.length - 1 || !isIpv4(token)) return undefined;
        const octets = token.split('.').map(Number);
        result.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        const parsed = Number.parseInt(token, 16);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) return undefined;
        result.push(parsed);
      }
    }
    return result;
  };

  const left = parseSegment(halves[0]);
  const right = halves.length === 2 ? parseSegment(halves[1]) : [];
  if (left === undefined || right === undefined) return undefined;

  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isParsedLoopback(parsed: ParsedIp): boolean {
  if (parsed.family === 4) {
    return parsed.octets[0] === 127;
  }
  return (
    parsed.hextets[0] === 0 &&
    parsed.hextets[1] === 0 &&
    parsed.hextets[2] === 0 &&
    parsed.hextets[3] === 0 &&
    parsed.hextets[4] === 0 &&
    parsed.hextets[5] === 0 &&
    parsed.hextets[6] === 0 &&
    parsed.hextets[7] === 1
  );
}

function isParsedPrivate(parsed: ParsedIp): boolean {
  if (isParsedLoopback(parsed)) {
    return true;
  }

  if (parsed.family === 4) {
    const [o0, o1] = parsed.octets;
    return (
      o0 === 10 ||
      (o0 === 172 && o1 >= 16 && o1 <= 31) ||
      (o0 === 192 && o1 === 168) ||
      (o0 === 169 && o1 === 254)
    );
  }

  const h0 = parsed.hextets[0];
  // fc00::/7 (ULA) or fe80::/10 (link-local)
  return (h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80;
}
