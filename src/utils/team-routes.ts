import { encodePathSegment } from './path-segments.js';

export function teamRoute(teamSlug: string, path = '') {
  return `/teams/${encodePathSegment(teamSlug, 'team_slug')}${path}`;
}

export function teamBySlugRoute(teamSlug: string) {
  return `/teams/slug/${encodePathSegment(teamSlug, 'team_slug')}`;
}
