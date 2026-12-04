function encodeTeamSlug(teamSlug: string): string {
  const trimmed = teamSlug.trim();
  if (trimmed.length === 0 || /^\.+$/.test(trimmed)) {
    throw new Error('Invalid team slug.');
  }

  try {
    return encodeURIComponent(teamSlug);
  } catch {
    throw new Error('Invalid team slug.');
  }
}

export function teamRoute(teamSlug: string, path = '') {
  return `/teams/${encodeTeamSlug(teamSlug)}${path}`;
}

export function teamBySlugRoute(teamSlug: string) {
  return `/teams/slug/${encodeTeamSlug(teamSlug)}`;
}
