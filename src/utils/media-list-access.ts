import { PresscartApiError, type PresscartApiClient } from '../api.js';
import { getPresscartAppUrl, type AppUrlConfig } from './article-urls.js';
import { isRecord } from './is-record.js';
import { teamBySlugRoute } from './team-routes.js';

// All buyer team types unlock the media list by accepting the client NDA; see the API's
// packages/types/src/media-list-access.ts and services/agreement/get-has-media-list-access.ts.
const MEDIA_LIST_NDA_TEAM_TYPES = new Set(['agency', 'business', 'individual']);

function isPermanentTeamLookupFailure(error: unknown): boolean {
  return (
    error instanceof PresscartApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

/**
 * Reads the media list entitlement from a `GET /teams/slug/{slug}` response.
 *
 * @returns The entitlement, or undefined when the API did not report one.
 */
export function readMediaListAccess(team: unknown): boolean | undefined {
  if (!isRecord(team)) return undefined;
  return typeof team.has_media_list_access === 'boolean' ? team.has_media_list_access : undefined;
}

/**
 * Explains what a human has to do in Presscart before a team without media list access can
 * use the marketplace tools. An agent cannot grant this access itself.
 */
export function buildMediaListAccessGuidance(team: unknown, runtimeEnv?: AppUrlConfig): string {
  const appUrl = getPresscartAppUrl(runtimeEnv);
  const ndaTeamType = readNdaTeamType(team);

  if (ndaTeamType) {
    const teamSlug =
      isRecord(team) && typeof team.slug === 'string' && team.slug.trim() ? team.slug.trim() : null;
    const marketplaceHint = teamSlug
      ? `open ${appUrl}/${encodeURIComponent(teamSlug)}/marketplace to accept the media-list NDA`
      : 'open the marketplace to accept the media-list NDA';
    return `This ${ndaTeamType} team does not currently have Presscart media list access, so marketplace listings are locked for MCP and API access (has_media_list_access is false). This usually means the media-list NDA has not been accepted yet. An agent cannot grant access or accept the NDA. Ask the user to sign in to Presscart (${appUrl}), ${marketplaceHint} (or finish team setup / contact Presscart support if no NDA prompt appears), then retry.`;
  }

  return `This team does not have Presscart media list access, so marketplace listings are locked for MCP and API access (has_media_list_access is false). An agent cannot grant it. Ask the user to finish setting up the team account in Presscart (${appUrl}) or to contact Presscart support, then retry.`;
}

function readNdaTeamType(team: unknown): string | null {
  if (!isRecord(team)) return null;
  const rawType = typeof team.type_prefix === 'string' ? team.type_prefix : team.type;
  if (typeof rawType !== 'string') return null;
  const normalized = rawType.trim().toLowerCase();
  return MEDIA_LIST_NDA_TEAM_TYPES.has(normalized) ? normalized : null;
}

/**
 * Runs a marketplace API request and, when it is refused with 403, replaces the opaque error
 * with the reason and the fix.
 *
 * The API answers 403 with the same body for a missing permission and for a team without media
 * list access, so the team is looked up to tell the two apart. The request is never retried and
 * the 403 status is preserved.
 *
 * @throws {PresscartApiError} The original error, or a 403 carrying media list guidance.
 */
export async function withMediaListAccessGuidance<T>(
  request: () => Promise<T>,
  context: { api: PresscartApiClient; teamSlug: string; runtimeEnv?: AppUrlConfig }
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof PresscartApiError) || error.status !== 403) throw error;

    let team: unknown = null;
    try {
      team = await context.api.get<unknown>(teamBySlugRoute(context.teamSlug));
    } catch (lookupError) {
      if (isPermanentTeamLookupFailure(lookupError)) {
        const guidance = `Marketplace access was denied and the team lookup was rejected, so media list access could not be confirmed. Verify team membership, team_slug, and marketplace/team permissions (or ask the user to verify access in Presscart at ${getPresscartAppUrl(context.runtimeEnv)}). Do not retry the denied request or get_team with the same credentials.`;
        throw new PresscartApiError(`${error.message}. ${guidance}`, error.status, error.body);
      }
    }

    const hasAccess = readMediaListAccess(team);

    // The team has media list access, so the 403 is a real permission problem.
    if (hasAccess === true) throw error;

    const guidance =
      hasAccess === false
        ? buildMediaListAccessGuidance(team, context.runtimeEnv)
        : `Marketplace tools need media list access, which could not be confirmed for this team. Call get_team and check has_media_list_access; if it is false, relay get_team.media_list_access_guidance to the user (or ask the user to sign in to Presscart (${getPresscartAppUrl(context.runtimeEnv)}) to complete any required media-list NDA or account setup), then retry.`;

    throw new PresscartApiError(`${error.message}. ${guidance}`, error.status, error.body);
  }
}
