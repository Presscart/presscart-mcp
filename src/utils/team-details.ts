import type { AppUrlConfig } from './article-urls.js';
import { isRecord } from './is-record.js';
import { buildMediaListAccessGuidance, readMediaListAccess } from './media-list-access.js';

/**
 * Builds the curated `get_team` output from a `GET /teams/slug/{slug}` response.
 *
 * `has_media_list_access` is included only when the API reported it, and
 * `media_list_access_guidance` only when that access is missing.
 */
export function toTeamDetailsResponse(team: unknown, runtimeEnv?: AppUrlConfig) {
  const record = isRecord(team) ? team : {};
  const hasMediaListAccess = readMediaListAccess(record);

  return {
    name: record.name,
    type: record.type,
    billing_email: record.billing_email,
    contact_email: record.contact_email,
    ...(hasMediaListAccess === undefined ? {} : { has_media_list_access: hasMediaListAccess }),
    ...(hasMediaListAccess === false
      ? { media_list_access_guidance: buildMediaListAccessGuidance(record, runtimeEnv) }
      : {}),
  };
}
