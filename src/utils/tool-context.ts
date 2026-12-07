import { PresscartApiClient } from '../api.js';
import { getProcessEnv } from '../env.js';

export type RuntimeApiConfig = {
  presscartApiUrl: string;
  presscartAppUrl?: string;
  presscartApiTimeoutMs: number;
  mcpInternalAuthToken?: string;
  presscartApiFetch?: typeof fetch;
};

export type AuthInfoLike = {
  token: string;
  clientId?: string;
  scopes?: string[];
  extra?: Record<string, unknown>;
};

export type ToolExtraLike = {
  authInfo?: AuthInfoLike;
  http?: { authInfo?: AuthInfoLike; req?: Request };
  sessionId?: string;
};

export type ServerOptions = {
  getSessionAuthInfo?: (sessionId?: string) => AuthInfoLike | undefined;
  runtimeEnv?: RuntimeApiConfig;
  hasPublisherTeam?: boolean;
};

export class MissingSessionCredentialError extends Error {
  constructor() {
    super(
      'No Presscart API credential is bound to the request. Authenticate with MCP OAuth or send X-Presscart-API-Token on every request when OAuth is disabled.',
    );
    this.name = 'MissingSessionCredentialError';
  }
}

export function resolveRuntimeApiConfig(options: ServerOptions = {}): RuntimeApiConfig {
  if (options.runtimeEnv) {
    return options.runtimeEnv;
  }

  const processEnv = getProcessEnv();
  return {
    presscartApiUrl: processEnv.PRESSCART_API_URL,
    presscartAppUrl: processEnv.PRESSCART_APP_URL,
    presscartApiTimeoutMs: processEnv.PRESSCART_API_TIMEOUT_MS,
    mcpInternalAuthToken: processEnv.MCP_INTERNAL_AUTH_TOKEN,
  };
}

export function createPresscartApiClient(extra: ToolExtraLike | undefined, options: ServerOptions) {
  const authInfo = getSessionAuthInfo(extra, options);
  if (!authInfo) {
    throw new MissingSessionCredentialError();
  }

  const runtimeConfig = resolveRuntimeApiConfig(options);
  const credential = resolvePresscartApiCredential(authInfo, runtimeConfig);

  if (!credential) {
    throw new MissingSessionCredentialError();
  }

  return new PresscartApiClient(
    runtimeConfig.presscartApiUrl,
    credential,
    runtimeConfig.presscartApiTimeoutMs,
    runtimeConfig.presscartApiFetch,
  );
}

export function requireTeamId(extra: ToolExtraLike | undefined, options: ServerOptions) {
  const authInfo = getSessionAuthInfo(extra, options);
  const teamId = authInfo?.extra?.team_id;
  if (typeof teamId === 'string' && teamId.length > 0) return teamId;

  throw new Error(
    'team_id is required. Pass team_id explicitly or bind the Presscart credential to the MCP session.',
  );
}

export function requirePermission(
  extra: ToolExtraLike | undefined,
  options: ServerOptions,
  permission: string,
) {
  void extra;
  void options;
  void permission;
}

export function resolveProfileId(profileId: string | undefined) {
  if (profileId) return profileId;

  throw new Error(
    'profile_id is required. Call list_teams, then list_profiles, and pass the selected profile_id.',
  );
}

export function getSessionAuthInfo(extra: ToolExtraLike | undefined, options: ServerOptions) {
  return extra?.http?.authInfo ?? extra?.authInfo ?? options.getSessionAuthInfo?.(extra?.sessionId);
}

export function isOAuthSession(authInfo: AuthInfoLike | undefined) {
  return (
    authInfo?.extra?.source === 'mcp' ||
    typeof authInfo?.extra?.oauth_grant_id === 'string'
  );
}

function resolvePresscartApiCredential(
  authInfo: AuthInfoLike,
  runtimeConfig: RuntimeApiConfig,
) {
  if (typeof authInfo.extra?.presscart_api_token === 'string') {
    return authInfo.extra.presscart_api_token;
  }

  if (isOAuthSession(authInfo)) {
    const grantId = authInfo.extra?.oauth_grant_id;
    if (typeof grantId !== 'string' || grantId.length === 0) return undefined;

    if (!runtimeConfig.mcpInternalAuthToken) {
      console.error('Missing MCP_INTERNAL_AUTH_TOKEN while MCP OAuth is enabled.');
      throw new Error('Unable to complete this request right now. Please try again later.');
    }

    return {
      bearerToken: runtimeConfig.mcpInternalAuthToken,
      oauthGrantId: grantId,
    };
  }

  return authInfo.token;
}
