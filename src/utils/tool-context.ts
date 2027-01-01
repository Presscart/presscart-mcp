import { PresscartApiClient } from '../api.js';
import { getProcessEnv } from '../env.js';
import { isRecord } from './is-record.js';
import { teamIdRoute } from './team-routes.js';
import { teamSlugSchema } from './team-slug-schema.js';
import { z } from 'zod';

const uuidSchema = z.guid();
const TEAM_AUTORESOLVE_LIMIT = 10;
const MAX_DISPLAY_TEAM_NAME_LENGTH = 80;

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
    'team_id is required. Call list_teams and pass team_id explicitly.',
  );
}

type ResolvedTeamCandidate = {
  id: string | null;
  slug: string | null;
  name: string | null;
};

type TeamLookupResult = {
  records: ResolvedTeamCandidate[];
  totalRecords: number | undefined;
  validShape: boolean;
};

function sanitizeDisplayTeamName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > MAX_DISPLAY_TEAM_NAME_LENGTH
    ? `${normalized.slice(0, MAX_DISPLAY_TEAM_NAME_LENGTH - 3)}...`
    : normalized;
}

function parseTeamLookupResponse(response: unknown): TeamLookupResult {
  let rawRecords: unknown[] | null = null;
  let totalRecords: number | undefined;

  if (Array.isArray(response)) {
    rawRecords = response;
  } else if (isRecord(response) && Array.isArray(response.records)) {
    rawRecords = response.records;
    if (Object.hasOwn(response, 'total_records') && response.total_records !== undefined) {
      if (
        typeof response.total_records !== 'number' ||
        !Number.isInteger(response.total_records) ||
        response.total_records < 0
      ) {
        return { records: [], totalRecords: undefined, validShape: false };
      }
      totalRecords = response.total_records;
    }
  }

  if (!rawRecords) {
    return { records: [], totalRecords: undefined, validShape: false };
  }

  if (totalRecords !== undefined && rawRecords.length > totalRecords) {
    return { records: [], totalRecords: undefined, validShape: false };
  }

  const records = rawRecords.map((item): ResolvedTeamCandidate => {
    if (!isRecord(item)) return { id: null, slug: null, name: null };
    const parsedId =
      typeof item.id === 'string' ? uuidSchema.safeParse(item.id.trim()) : { success: false as const };
    const parsedSlug =
      typeof item.slug === 'string'
        ? teamSlugSchema.safeParse(item.slug)
        : { success: false as const };
    return {
      id: parsedId.success ? parsedId.data : null,
      slug: parsedSlug.success ? parsedSlug.data : null,
      name: sanitizeDisplayTeamName(item.name),
    };
  });

  return { records, totalRecords, validShape: true };
}

function formatTeamCandidates(records: ResolvedTeamCandidate[], totalRecords: number | undefined) {
  const parts = records
    .map(team => {
      const details = [
        team.slug ? `slug: ${team.slug}` : null,
        team.id ? `id: ${team.id}` : null,
      ].filter(Boolean);
      if (details.length === 0) return null;
      return team.name ? `${team.name} (${details.join(', ')})` : details.join(', ');
    })
    .filter((entry): entry is string => entry !== null);

  if (parts.length === 0) return '';
  const moreCount =
    totalRecords !== undefined && totalRecords > records.length ? totalRecords - records.length : 0;
  const suffix = moreCount > 0 ? `, and ${moreCount} more` : '';
  return ` (${parts.join('; ')}${suffix})`;
}

async function fetchAccountTeams(api: PresscartApiClient): Promise<TeamLookupResult> {
  const response = await api.get<unknown>('/teams', { limit: TEAM_AUTORESOLVE_LIMIT });
  return parseTeamLookupResponse(response);
}

export async function resolveTeamId(
  api: PresscartApiClient,
  explicitTeamId: string | undefined,
  extra: ToolExtraLike | undefined,
  options: ServerOptions,
): Promise<string> {
  if (typeof explicitTeamId === 'string' && explicitTeamId.trim().length > 0) {
    return explicitTeamId.trim();
  }

  const authInfo = getSessionAuthInfo(extra, options);
  const boundTeamId = authInfo?.extra?.team_id;
  if (typeof boundTeamId === 'string' && boundTeamId.trim().length > 0) {
    return boundTeamId.trim();
  }

  const lookup = await fetchAccountTeams(api);
  if (!lookup.validShape) {
    throw new Error('team_id is required. Call list_teams and pass team_id explicitly.');
  }

  if (lookup.records.length === 0) {
    if (lookup.totalRecords === undefined || lookup.totalRecords === 0) {
      throw new Error(
        'No Presscart team workspace was found for this account. Complete onboarding with complete_onboarding or in Presscart first.',
      );
    }
    throw new Error('team_id is required. Call list_teams and pass team_id explicitly.');
  }

  const hasSingleTeam =
    lookup.records.length === 1 && (lookup.totalRecords === undefined || lookup.totalRecords === 1);
  if (hasSingleTeam) {
    const resolvedId = lookup.records[0]?.id;
    if (resolvedId) return resolvedId;
    throw new Error('team_id is required. Call list_teams and pass team_id explicitly.');
  }

  const summary = formatTeamCandidates(lookup.records, lookup.totalRecords);
  throw new Error(
    `Multiple Presscart teams are available for this account${summary}. Pass team_id explicitly (or call list_teams).`,
  );
}

export async function resolveTeamSlug(
  api: PresscartApiClient,
  explicitTeamSlug: string | undefined,
  extra: ToolExtraLike | undefined,
  options: ServerOptions,
): Promise<string> {
  if (typeof explicitTeamSlug === 'string' && explicitTeamSlug.trim().length > 0) {
    return explicitTeamSlug.trim();
  }

  const authInfo = getSessionAuthInfo(extra, options);
  const boundTeamSlug = authInfo?.extra?.team_slug;
  if (typeof boundTeamSlug === 'string') {
    const parsedBoundSlug = teamSlugSchema.safeParse(boundTeamSlug);
    if (parsedBoundSlug.success) return parsedBoundSlug.data;
  }

  const boundTeamId =
    typeof authInfo?.extra?.team_id === 'string' && authInfo.extra.team_id.trim().length > 0
      ? authInfo.extra.team_id.trim()
      : undefined;

  if (boundTeamId) {
    let team: unknown;
    try {
      team = await api.get<unknown>(teamIdRoute(boundTeamId));
    } catch {
      throw new Error('team_slug is required. Call list_teams and pass team_slug explicitly.');
    }
    const slugValue = isRecord(team) ? team.slug : undefined;
    const parsedSlug = typeof slugValue === 'string' ? teamSlugSchema.safeParse(slugValue) : null;
    if (parsedSlug?.success) {
      return parsedSlug.data;
    }
    throw new Error('team_slug is required. Call list_teams and pass team_slug explicitly.');
  }

  const lookup = await fetchAccountTeams(api);
  if (!lookup.validShape) {
    throw new Error('team_slug is required. Call list_teams and pass team_slug explicitly.');
  }

  if (lookup.records.length === 0) {
    if (lookup.totalRecords === undefined || lookup.totalRecords === 0) {
      throw new Error(
        'No Presscart team workspace was found for this account. Complete onboarding with complete_onboarding or in Presscart first.',
      );
    }
    throw new Error('team_slug is required. Call list_teams and pass team_slug explicitly.');
  }

  const hasSingleTeam =
    lookup.records.length === 1 && (lookup.totalRecords === undefined || lookup.totalRecords === 1);
  if (hasSingleTeam) {
    const resolvedSlug = lookup.records[0]?.slug;
    if (resolvedSlug) return resolvedSlug;
    throw new Error('team_slug is required. Call list_teams and pass team_slug explicitly.');
  }

  const summary = formatTeamCandidates(lookup.records, lookup.totalRecords);
  throw new Error(
    `Multiple Presscart teams are available for this account${summary}. Pass team_slug explicitly (or call list_teams).`,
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
