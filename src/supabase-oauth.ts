import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

export type SupabaseJwkSet = ReturnType<typeof createRemoteJWKSet>;

export type SupabaseOAuthVerifierOptions = {
  issuerUrl: URL;
  audiences: readonly [URL, ...URL[]];
  resource: URL;
  jwks?: SupabaseJwkSet;
  now?: () => number;
};

const ALLOWED_JWT_ALGORITHMS = ['ES256', 'RS256', 'ES384', 'RS384', 'ES512', 'RS512'];
const VERIFIED_TOKEN_CACHE_TTL_MS = 15_000;
const MAX_VERIFIED_TOKEN_CACHE_ENTRIES = 2_000;

export function createSupabaseJwkSet(issuerUrl: URL): SupabaseJwkSet {
  return createRemoteJWKSet(new URL('.well-known/jwks.json', ensureTrailingSlash(issuerUrl)));
}

type CachedVerifiedToken = {
  resolved: Promise<AuthInfo>;
  expiresAtMs: number;
};

export class SupabaseOAuthVerifier {
  private readonly jwks: SupabaseJwkSet;
  private readonly normalizedIssuer: string;
  private readonly acceptedAudiences: string[];
  private readonly customNow: (() => number) | undefined;
  private readonly verifiedCache = new Map<string, CachedVerifiedToken>();

  constructor(private readonly options: SupabaseOAuthVerifierOptions) {
    this.jwks = options.jwks ?? createSupabaseJwkSet(options.issuerUrl);
    this.normalizedIssuer = normalizeIssuer(options.issuerUrl);
    this.acceptedAudiences = options.audiences.map(normalizeAudience);
    this.customNow = options.now;
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const cached = this.verifiedCache.get(token);
    if (cached !== undefined) {
      const nowMs = this.customNow === undefined ? Date.now() : this.customNow();
      if (nowMs < cached.expiresAtMs) {
        return cached.resolved;
      }
      this.verifiedCache.delete(token);
    }

    return this.verifyAccessTokenUncached(token);
  }

  private async verifyAccessTokenUncached(token: string): Promise<AuthInfo> {
    const nowMs = this.customNow === undefined ? Date.now() : this.customNow();
    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: this.normalizedIssuer,
        audience: this.acceptedAudiences,
        algorithms: ALLOWED_JWT_ALGORITHMS,
        ...(this.customNow === undefined ? {} : { currentDate: new Date(nowMs) }),
      });

      const authInfo = toAuthInfo(token, payload, this.options.resource);
      const postVerifyNowMs = this.customNow === undefined ? Date.now() : this.customNow();
      const ttlMs = Math.min(
        VERIFIED_TOKEN_CACHE_TTL_MS,
        authInfo.expiresAt * 1_000 - postVerifyNowMs,
      );
      if (ttlMs > 0) {
        this.cacheVerifiedToken(token, authInfo, postVerifyNowMs + ttlMs, postVerifyNowMs);
      }

      return authInfo;
    } catch (error) {
      if (error instanceof InvalidTokenError) throw error;
      if (error instanceof joseErrors.JOSEError) {
        throw new InvalidTokenError('Invalid or expired token');
      }

      throw error;
    }
  }

  private cacheVerifiedToken(
    token: string,
    authInfo: AuthInfo,
    expiresAtMs: number,
    nowMs: number,
  ) {
    if (
      this.verifiedCache.size >= MAX_VERIFIED_TOKEN_CACHE_ENTRIES
      && !this.verifiedCache.has(token)
    ) {
      for (const [key, entry] of this.verifiedCache) {
        if (nowMs >= entry.expiresAtMs) {
          this.verifiedCache.delete(key);
        }
      }
      while (this.verifiedCache.size >= MAX_VERIFIED_TOKEN_CACHE_ENTRIES) {
        const oldestKey = this.verifiedCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.verifiedCache.delete(oldestKey);
      }
    }
    this.verifiedCache.delete(token);
    this.verifiedCache.set(token, {
      resolved: Promise.resolve(authInfo),
      expiresAtMs,
    });
  }
}

function toAuthInfo(
  token: string,
  payload: JWTPayload,
  resource: URL,
): AuthInfo & { expiresAt: number } {
  const clientId = readStringClaim(payload, 'client_id');
  const grantId = readStringClaim(payload, 'grant_id');
  const subject = readStringClaim(payload, 'sub');
  const scopes = readScopeClaim(payload);
  const exp = payload.exp;

  if (!clientId || !grantId || !subject || typeof exp !== 'number' || !Number.isFinite(exp)) {
    throw new InvalidTokenError('Invalid token claims');
  }

  return {
    token,
    clientId,
    scopes,
    expiresAt: exp,
    resource,
    extra: {
      source: 'mcp',
      sub: subject,
      oauth_client_id: clientId,
      oauth_grant_id: grantId,
      scope: readStringClaim(payload, 'scope'),
      email: readStringClaim(payload, 'email'),
      first_name: readUserMetadataStringClaim(payload, 'first_name'),
      last_name: readUserMetadataStringClaim(payload, 'last_name'),
    },
  };
}

function readStringClaim(payload: JWTPayload, key: string) {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readScopeClaim(payload: JWTPayload) {
  const scope = readStringClaim(payload, 'scope');
  return scope?.split(/\s+/).filter(Boolean) ?? [];
}

function readUserMetadataStringClaim(payload: JWTPayload, key: string) {
  const userMetadata = payload.user_metadata;
  if (!userMetadata || typeof userMetadata !== 'object' || Array.isArray(userMetadata)) {
    return undefined;
  }

  const value = (userMetadata as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function ensureTrailingSlash(url: URL) {
  return url.href.endsWith('/') ? url : new URL(`${url.href}/`);
}

function normalizeIssuer(url: URL) {
  return url.href.endsWith('/') ? url.href.slice(0, -1) : url.href;
}

function normalizeAudience(url: URL) {
  return url.href.endsWith('/') ? url.href.slice(0, -1) : url.href;
}
