import { encodePathSegment } from './url-segments.js';

export function teamRoute(teamSlug: string, path = '') {
  return `/teams/${encodePathSegment(teamSlug, 'team slug', { trim: true })}${path}`;
}

export function teamBySlugRoute(teamSlug: string) {
  return `/teams/slug/${encodePathSegment(teamSlug, 'team slug', { trim: true })}`;
}
