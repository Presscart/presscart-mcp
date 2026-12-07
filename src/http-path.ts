import type { DirectoryProfile, DirectoryProfileId } from './directory/policy.js';

export const HEALTH_PATH = '/health';
export const CANONICAL_MCP_PATH = '/mcp';
export const OPENAI_APPS_CHALLENGE_PATH = '/.well-known/openai-apps-challenge';
export const SERVER_CARD_MCP_PATH = '/mcp/server-card';
export const SERVER_CARD_WELL_KNOWN_PATH = '/.well-known/mcp/server-card.json';
export const OAUTH_PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
export const OAUTH_AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server';
export const OPENID_CONFIGURATION_PATH = '/.well-known/openid-configuration';
export const OAUTH_AUTHORIZE_PATH = '/oauth/authorize';
export const OAUTH_REGISTER_PATH = '/oauth/register';
export const OAUTH_TOKEN_PATH = '/oauth/token';

const SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*$/;

export type ClassifyRequestPathOptions = {
  directoryProfiles: readonly DirectoryProfile[];
  translatorEnabled: boolean;
  oauthEnabled: boolean;
  openaiAppsChallengeEnabled: boolean;
};

export type ClassifiedRequestPath =
  | { kind: 'health' }
  | { kind: 'openai-apps-challenge' }
  | { kind: 'server-card'; variant: 'mcp' | 'well-known' }
  | { kind: 'mcp'; profile: 'legacy' }
  | { kind: 'mcp'; profile: DirectoryProfileId; directoryProfile: DirectoryProfile }
  | { kind: 'oauth-protected-resource'; profile: 'legacy' }
  | {
      kind: 'oauth-protected-resource';
      profile: DirectoryProfileId;
      directoryProfile: DirectoryProfile;
    }
  | { kind: 'oauth-authorization-server'; profile: 'legacy' }
  | {
      kind: 'oauth-authorization-server';
      profile: DirectoryProfileId;
      directoryProfile: DirectoryProfile;
    }
  | { kind: 'oauth-authorize' }
  | { kind: 'oauth-register' }
  | { kind: 'oauth-token' }
  | { kind: 'not-found' };

/**
 * Extracts the literal, undecoded pathname directly from a full URL or origin-form request target.
 * Performs ZERO percent-decoding, case folding, slash collapsing, or dot-segment resolution.
 */
export function extractRawPathname(requestUrl: string): string {
  const withoutHash = stripAfterFirst(requestUrl, '#');
  const withoutQuery = stripAfterFirst(withoutHash, '?');
  const pathStart = findPathStart(withoutQuery);
  if (pathStart === -1) return '/';
  const rawPath = withoutQuery.slice(pathStart);
  return rawPath.length === 0 ? '/' : rawPath;
}

/**
 * Extracts the literal, undecoded path + query string (excluding hash), suitable for
 * enforcing request URL length limits while honoring a raw Node `IncomingMessage.url` override.
 */
export function extractRawRequestTarget(requestUrl: string, rawIncomingTarget?: string): string {
  const targetFromUrl = extractTargetSlice(requestUrl);
  if (rawIncomingTarget === undefined) {
    return targetFromUrl;
  }

  const incomingSlice = extractTargetSlice(rawIncomingTarget);
  if (incomingSlice.includes('?')) {
    return incomingSlice;
  }

  const queryIndex = targetFromUrl.indexOf('?');
  return queryIndex === -1 ? incomingSlice : `${incomingSlice}${targetFromUrl.slice(queryIndex)}`;
}

/**
 * Canonical route matcher: case-insensitive ASCII + optional single trailing slash ONLY.
 * Rejects percent-encoded characters, repeated slashes, backslashes, and dot segments.
 */
export function matchCanonicalPath(rawPathname: string, canonicalPath: string): boolean {
  if (
    rawPathname.includes('%') ||
    rawPathname.includes('//') ||
    rawPathname.includes('\\')
  ) {
    return false;
  }

  const lower = rawPathname.toLowerCase();
  return lower === canonicalPath || lower === `${canonicalPath}/`;
}

export type OAuthDiscoveryMatch =
  | { kind: 'oauth-protected-resource'; suffix: string | undefined }
  | { kind: 'oauth-authorization-server'; suffix: string | undefined };

export function matchOAuthDiscoveryRoute(
  rawPathname: string,
  options: {
    directorySuffixes: readonly string[];
    translatorEnabled: boolean;
  },
): OAuthDiscoveryMatch | undefined {
  for (const suffix of options.directorySuffixes) {
    if (rawPathname === `${OAUTH_PROTECTED_RESOURCE_PATH}${suffix}`) {
      return { kind: 'oauth-protected-resource', suffix };
    }
  }

  if (
    matchCanonicalPath(rawPathname, OAUTH_PROTECTED_RESOURCE_PATH) ||
    matchCanonicalPath(rawPathname, `${OAUTH_PROTECTED_RESOURCE_PATH}${CANONICAL_MCP_PATH}`)
  ) {
    return { kind: 'oauth-protected-resource', suffix: undefined };
  }

  if (options.translatorEnabled) {
    for (const suffix of options.directorySuffixes) {
      if (
        rawPathname === `${OAUTH_AUTHORIZATION_SERVER_PATH}${suffix}` ||
        rawPathname === `${OPENID_CONFIGURATION_PATH}${suffix}`
      ) {
        return { kind: 'oauth-authorization-server', suffix };
      }
    }

    if (
      matchCanonicalPath(rawPathname, OAUTH_AUTHORIZATION_SERVER_PATH) ||
      matchCanonicalPath(rawPathname, `${OAUTH_AUTHORIZATION_SERVER_PATH}${CANONICAL_MCP_PATH}`) ||
      matchCanonicalPath(rawPathname, OPENID_CONFIGURATION_PATH) ||
      matchCanonicalPath(rawPathname, `${OPENID_CONFIGURATION_PATH}${CANONICAL_MCP_PATH}`)
    ) {
      return { kind: 'oauth-authorization-server', suffix: undefined };
    }
  }

  return undefined;
}

export function classifyRequestPath(
  rawPathname: string,
  options: ClassifyRequestPathOptions,
): ClassifiedRequestPath {
  if (rawPathname === HEALTH_PATH) {
    return { kind: 'health' };
  }

  if (options.openaiAppsChallengeEnabled && rawPathname === OPENAI_APPS_CHALLENGE_PATH) {
    return { kind: 'openai-apps-challenge' };
  }

  if (rawPathname === SERVER_CARD_MCP_PATH) {
    return { kind: 'server-card', variant: 'mcp' };
  }
  if (rawPathname === SERVER_CARD_WELL_KNOWN_PATH) {
    return { kind: 'server-card', variant: 'well-known' };
  }

  for (const profile of options.directoryProfiles) {
    if (rawPathname === profile.path) {
      return { kind: 'mcp', profile: profile.id, directoryProfile: profile };
    }
  }

  if (matchCanonicalPath(rawPathname, CANONICAL_MCP_PATH)) {
    return { kind: 'mcp', profile: 'legacy' };
  }

  if (options.oauthEnabled) {
    const discoveryMatch = matchOAuthDiscoveryRoute(rawPathname, {
      directorySuffixes: options.directoryProfiles.map(profile => profile.path),
      translatorEnabled: options.translatorEnabled,
    });
    if (discoveryMatch !== undefined) {
      if (discoveryMatch.suffix === undefined) {
        return { kind: discoveryMatch.kind, profile: 'legacy' };
      }
      const directoryProfile = options.directoryProfiles.find(
        profile => profile.path === discoveryMatch.suffix,
      );
      if (directoryProfile !== undefined) {
        return {
          kind: discoveryMatch.kind,
          profile: directoryProfile.id,
          directoryProfile,
        };
      }
    }

    if (options.translatorEnabled) {
      if (rawPathname === OAUTH_AUTHORIZE_PATH) {
        return { kind: 'oauth-authorize' };
      }
      if (rawPathname === OAUTH_REGISTER_PATH) {
        return { kind: 'oauth-register' };
      }
      if (rawPathname === OAUTH_TOKEN_PATH) {
        return { kind: 'oauth-token' };
      }
    }
  }

  return { kind: 'not-found' };
}

function stripAfterFirst(value: string, delimiter: string): string {
  const index = value.indexOf(delimiter);
  return index === -1 ? value : value.slice(0, index);
}

function findPathStart(withoutQueryOrHash: string): number {
  const schemeSeparator = withoutQueryOrHash.indexOf('://');
  if (schemeSeparator > 0) {
    const scheme = withoutQueryOrHash.slice(0, schemeSeparator);
    if (SCHEME_PATTERN.test(scheme)) {
      return withoutQueryOrHash.indexOf('/', schemeSeparator + 3);
    }
  }
  return 0;
}

function extractTargetSlice(value: string): string {
  const withoutHash = stripAfterFirst(value, '#');
  const queryIndex = withoutHash.indexOf('?');
  const prefix = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : withoutHash.slice(queryIndex);
  const pathStart = findPathStart(prefix);
  const pathname = pathStart === -1 ? '/' : prefix.slice(pathStart) || '/';
  return `${pathname}${query}`;
}
