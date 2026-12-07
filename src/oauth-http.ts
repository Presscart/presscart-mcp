import {
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  verifyBearerToken,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';

import {
  createOAuthRouter,
  type OAuthRouter,
  type OAuthRouterOptions,
} from './oauth-router.js';

export type OAuthProtectedResource = {
  resource: URL;
  verifier: OAuthTokenVerifier;
};

export type OAuthHttpLayerOptions = Omit<OAuthRouterOptions, 'resources'> & {
  // Canonical MCP server URL; its metadata URL names the canonical /mcp challenge.
  serverUrl: URL;
  // Canonical /mcp resource first, then each enabled directory resource.
  protectedResources: readonly [OAuthProtectedResource, ...OAuthProtectedResource[]];
};

export type OAuthResourceGuard = {
  resource: URL;
  resourceMetadataUrl: string;
  authenticate: (request: Request) => Promise<AuthInfo | Response>;
};

export type OAuthHttpLayer = {
  router: OAuthRouter;
  guards: readonly [OAuthResourceGuard, ...OAuthResourceGuard[]];
};

export class OAuthSessionAuthError extends Error {
  readonly statusCode = 401;

  constructor(message: string) {
    super(message);
    this.name = 'OAuthSessionAuthError';
  }
}

export function createOAuthHttpLayer(options: OAuthHttpLayerOptions): OAuthHttpLayer {
  const { serverUrl, protectedResources, ...routerOptions } = options;
  const [canonical, ...directories] = protectedResources;

  return {
    router: createOAuthRouter({
      ...routerOptions,
      resources: [canonical.resource, ...directories.map(entry => entry.resource)],
    }),
    guards: [
      createGuard(canonical, getOAuthProtectedResourceMetadataUrl(serverUrl)),
      ...directories.map(entry =>
        createGuard(entry, getOAuthProtectedResourceMetadataUrl(entry.resource)),
      ),
    ],
  };
}

function createGuard(
  entry: OAuthProtectedResource,
  resourceMetadataUrl: string,
): OAuthResourceGuard {
  return {
    resource: entry.resource,
    resourceMetadataUrl,
    async authenticate(request: Request): Promise<AuthInfo | Response> {
      try {
        return await verifyBearerToken(request.headers.get('authorization'), {
          verifier: entry.verifier,
          expectedResource: entry.resource,
          requiredScopes: [],
          resourceMetadataUrl,
        });
      } catch (error) {
        return bearerAuthChallengeResponse(error, {
          requiredScopes: [],
          resourceMetadataUrl,
        });
      }
    },
  };
}

export function validateOAuthSessionAuth(
  sessionAuthInfo: AuthInfo | undefined,
  requestAuthInfo: AuthInfo | undefined,
): AuthInfo {
  if (!requestAuthInfo) {
    throw new OAuthSessionAuthError('Missing Authorization header');
  }

  const requestIdentity = readOAuthSessionIdentity(requestAuthInfo);
  if (!sessionAuthInfo) {
    return requestAuthInfo;
  }

  const sessionIdentity = readOAuthSessionIdentity(sessionAuthInfo);

  if (
    sessionIdentity.clientId !== requestIdentity.clientId ||
    sessionIdentity.subject !== requestIdentity.subject ||
    sessionIdentity.grantId !== requestIdentity.grantId
  ) {
    throw sessionIdentityError();
  }

  return requestAuthInfo;
}

function readAuthExtraValue(authInfo: AuthInfo, key: string) {
  const value = authInfo.extra?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readOAuthSessionIdentity(authInfo: AuthInfo) {
  const clientId = authInfo.clientId;
  const subject = readAuthExtraValue(authInfo, 'sub');
  const grantId = readAuthExtraValue(authInfo, 'oauth_grant_id');
  if (!clientId || !subject || !grantId) throw sessionIdentityError();
  return { clientId, subject, grantId };
}

function sessionIdentityError() {
  return new OAuthSessionAuthError(
    'Authorization token does not match the OAuth grant bound to the active MCP session.',
  );
}
