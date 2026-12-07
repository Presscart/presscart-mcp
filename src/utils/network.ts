const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_PATTERN = new RegExp(
  `^${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}$`,
);
const IPV6_HEXTET_PATTERN = /^[0-9a-fA-F]{1,4}$/;

export function isIpv4(value: string): boolean {
  return IPV4_PATTERN.test(value);
}

export function isIpv6(value: string): boolean {
  if (value.length < 2) return false;

  const parts = value.split('::');
  if (parts.length > 2) return false;

  const hasCompression = parts.length === 2;
  const leftPart = parts[0];
  const rightPart = parts[1] ?? '';

  if (
    leftPart.startsWith(':') ||
    leftPart.endsWith(':') ||
    rightPart.startsWith(':') ||
    rightPart.endsWith(':')
  ) {
    return false;
  }

  const leftGroups = leftPart.length === 0 ? [] : leftPart.split(':');
  const rightGroups = rightPart.length === 0 ? [] : rightPart.split(':');
  const tailGroups = hasCompression ? rightGroups : leftGroups;

  let groupCount = 0;
  if (tailGroups.length > 0 && tailGroups[tailGroups.length - 1].includes('.')) {
    const ipv4Tail = tailGroups.pop();
    if (ipv4Tail === undefined || !isIpv4(ipv4Tail)) {
      return false;
    }
    groupCount += 2;
  }

  for (const group of leftGroups) {
    if (!IPV6_HEXTET_PATTERN.test(group)) return false;
  }
  for (const group of rightGroups) {
    if (!IPV6_HEXTET_PATTERN.test(group)) return false;
  }

  groupCount += leftGroups.length + rightGroups.length;
  return hasCompression ? groupCount < 8 : groupCount === 8;
}

export function isLoopbackHostname(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  const normalized = trimmed === '[::1]' ? '::1' : trimmed;
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    (isIpv4(normalized) && normalized.startsWith('127.'))
  );
}

export function formatHostForOrigin(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  return isIpv6(lower) ? `[${lower}]` : lower;
}
