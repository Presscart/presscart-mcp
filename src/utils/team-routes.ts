import { encodePathSegment } from './url-segments.js';

export function teamRoute(teamSlug: string, path = '') {
  return `/teams/${encodePathSegment(teamSlug, 'team slug', { trim: true })}${path}`;
}

export function teamIdRoute(teamId: string, path = '') {
  const encodedTeamId = encodePathSegment(teamId, 'team_id', { trim: true });
  const normalizedPath = path.length === 0 || path.startsWith('/') ? path : `/${path}`;
  return `/teams/${encodedTeamId}${normalizedPath}`;
}

export function teamBySlugRoute(teamSlug: string) {
  return `/teams/slug/${encodePathSegment(teamSlug, 'team slug', { trim: true })}`;
}
