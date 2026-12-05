import { isIP } from 'node:net';

export function isLoopbackHostname(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  const normalized = trimmed === '[::1]' ? '::1' : trimmed;
  return (
    normalized === 'localhost'
    || normalized === '::1'
    || (isIP(normalized) === 4 && normalized.startsWith('127.'))
  );
}

export function formatHostForOrigin(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  return isIP(lower) === 6 ? `[${lower}]` : lower;
}
