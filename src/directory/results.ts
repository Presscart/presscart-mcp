import {
  getArticleLiveUrl,
  parseSafeHttpUrl,
  safeBuildCampaignArticlePageUrl,
  type AppUrlConfig,
} from '../utils/article-urls.js';
import { asRecord } from '../utils/is-record.js';
import type { AuthInfoLike } from '../utils/tool-context.js';
import type {
  GetCampaignArticleStatusResult,
  GetCampaignResult,
  GetOrderResult,
  GetTeamResult,
  GetUserResult,
  GetVisibilityOverviewResult,
  GetVisibilityPanelStateResult,
  ListCampaignArticlesResult,
  ListCampaignsResult,
  ListProfileOrdersResult,
  ListProfilesResult,
  ListTeamsResult,
} from './output-schemas.js';

// Builders construct new objects from named fields only. They never spread, copy,
// or pass through API objects, so fields the API adds later cannot leak.
type ApiRecord = Record<string, unknown>;

type Pagination = {
  total_records: number | null;
  total_pages: number | null;
  current_page: number | null;
  next_page: number | null;
  previous_page: number | null;
};

export type CampaignArticleUrlContext = {
  teamSlug: string;
  campaignId: string;
  profileId?: string;
};

const DIRECTORY_RECORDS_CAP = 25;

// accountName comes from Presscart (fetchAccountName); token claims are the fallback.
export function buildOAuthUserResult(
  authInfo: AuthInfoLike | undefined,
  accountName: string | null
): GetUserResult {
  const claims = asRecord(authInfo?.extra);
  const id = readString(claims, 'sub');
  const trimmedAccountName = accountName?.trim() ?? '';
  const claimName = [
    readTrimmedNonEmptyString(claims, 'first_name'),
    readTrimmedNonEmptyString(claims, 'last_name'),
  ]
    .filter((part): part is string => part !== null)
    .join(' ');
  const name = trimmedAccountName.length > 0 ? trimmedAccountName : claimName;

  return {
    ...(id === null ? {} : { id }),
    ...(name.length > 0 ? { name } : {}),
  };
}

export function buildApiTokenUserResult(response: unknown): GetUserResult {
  const session = asRecord(response);
  if (readString(session, 'source') !== 'api_token') return {};
  const teamId = readString(session, 'team_id');
  return teamId === null ? {} : { team_id: teamId };
}

export function buildListTeamsResult(response: unknown): ListTeamsResult {
  const envelope = asRecord(response);
  return {
    records: readRecords(envelope, 'records', DIRECTORY_RECORDS_CAP).map(team => ({
      id: readString(team, 'id'),
      name: readString(team, 'name'),
      slug: readString(team, 'slug'),
      type: readString(team, 'type'),
      is_publisher: readBoolean(team, 'is_publisher'),
      role: readString(team, 'role'),
      profiles: readProfileRefs(team),
    })),
    ...readPagination(envelope),
  };
}

export function buildGetTeamResult(response: unknown): GetTeamResult {
  const team = asRecord(response);
  return {
    id: readString(team, 'id'),
    name: readString(team, 'name'),
    slug: readString(team, 'slug'),
    type: readString(team, 'type'),
    profiles: readProfileRefs(team),
  };
}

export function buildListProfilesResult(response: unknown): ListProfilesResult {
  const envelope = asRecord(response);
  return {
    records: readRecords(envelope, 'records', DIRECTORY_RECORDS_CAP).map(profile => ({
      id: readString(profile, 'id'),
      name: readString(profile, 'name'),
      team_id: readString(profile, 'team_id'),
      type: readString(profile, 'type'),
      website_url: readHttpUrl(profile, 'website_url'),
    })),
    ...readPagination(envelope),
  };
}

export function buildListProfileOrdersResult(response: unknown): ListProfileOrdersResult {
  const envelope = asRecord(response);
  return {
    records: readRecords(envelope, 'records', DIRECTORY_RECORDS_CAP).map(order => ({
      ...readOrderFields(order),
      line_items: readOptionalRecords(order, 'line_items')?.map(readOrderLineItem) ?? null,
    })),
    ...readPagination(envelope),
  };
}

export function buildGetOrderResult(response: unknown): GetOrderResult {
  const order = asRecord(response);
  return {
    ...readOrderFields(order),
    line_items:
      readOptionalRecords(order, 'line_items')?.map(lineItem => ({
        ...readOrderLineItem(lineItem),
        order_items:
          readOptionalRecords(lineItem, 'order_items')?.map(orderItem => ({
            id: readString(orderItem, 'id'),
            campaign_id: readString(orderItem, 'campaign_id'),
          })) ?? null,
      })) ?? null,
  };
}

export function buildListCampaignsResult(response: unknown): ListCampaignsResult {
  const envelope = asRecord(response);
  return {
    records: readRecords(envelope, 'records', DIRECTORY_RECORDS_CAP).map(campaign => {
      const articles = readOptionalRecords(campaign, 'articles');
      return {
        id: readString(campaign, 'id'),
        name: readString(campaign, 'name'),
        reference: readString(campaign, 'reference'),
        profile_id: readString(campaign, 'profile_id'),
        created_at: readString(campaign, 'created_at'),
        updated_at: readString(campaign, 'updated_at'),
        article_count: articles === null ? null : articles.length,
        published_count:
          articles === null
            ? null
            : articles.filter(article => getArticleLiveUrl(article) !== null).length,
      };
    }),
    ...readPagination(envelope),
  };
}

export function buildGetCampaignResult(response: unknown): GetCampaignResult {
  const campaign = asRecord(response);
  const profile = readRecord(campaign, 'profile');
  return {
    id: readString(campaign, 'id'),
    name: readString(campaign, 'name'),
    reference: readString(campaign, 'reference'),
    status: readString(campaign, 'status'),
    description: readString(campaign, 'description'),
    target_date: readString(campaign, 'target_date'),
    profile:
      profile === undefined
        ? null
        : { id: readString(profile, 'id'), name: readString(profile, 'name') },
    objectives: readString(campaign, 'objectives'),
    keywords: readString(campaign, 'keywords'),
    target_audience: readString(campaign, 'target_audience'),
    tone: readString(campaign, 'tone'),
    total_articles: readNumber(campaign, 'total_articles'),
  };
}

export function buildListCampaignArticlesResult(
  response: unknown,
  context: CampaignArticleUrlContext,
  appUrlConfig?: AppUrlConfig
): ListCampaignArticlesResult {
  const envelope = asRecord(response);
  return {
    records: readRecords(envelope, 'records', DIRECTORY_RECORDS_CAP).map(article => {
      const articleId = readString(article, 'id');
      const orderItem = readRecord(article, 'order_item');
      const outlet = readRecord(orderItem, 'outlet');
      const firstStatus = readOptionalRecords(article, 'status')?.[0];
      return {
        id: articleId,
        name: readString(article, 'name'),
        live_url: getArticleLiveUrl(article),
        article_page_url: safeBuildCampaignArticlePageUrl({ ...context, articleId }, appUrlConfig),
        status:
          firstStatus === undefined
            ? null
            : {
                name: readString(firstStatus, 'name'),
                prefix: readString(firstStatus, 'prefix'),
                effective_at: readString(firstStatus, 'effective_at'),
              },
        outlet:
          outlet === undefined
            ? null
            : { name: readString(outlet, 'name'), website_url: readHttpUrl(outlet, 'website_url') },
        includes: readIncludes(orderItem),
        expected_completion_date: readString(article, 'expected_completion_date'),
      };
    }),
    total_records: readNumber(envelope, 'total_records'),
  };
}

export function buildGetCampaignArticleStatusResult(
  response: unknown
): GetCampaignArticleStatusResult {
  const envelope = asRecord(response);
  const statuses: GetCampaignArticleStatusResult['statuses'] = [];
  for (const status of readRecords(envelope, 'records')) {
    const count = readCount(status, 'count');
    if (count === null || count === 0) continue;
    statuses.push({
      name: readString(status, 'name'),
      prefix: readString(status, 'prefix'),
      count,
    });
  }
  return { statuses };
}

function readOrderFields(order: ApiRecord | undefined) {
  return {
    id: readString(order, 'id'),
    reference_number: readString(order, 'reference_number'),
    status: readString(order, 'status'),
    created_at: readString(order, 'created_at'),
    date_paid: readString(order, 'date_paid'),
  };
}

function readOrderLineItem(lineItem: ApiRecord) {
  const outlet = readRecord(lineItem, 'outlet');
  return {
    id: readString(lineItem, 'id'),
    name: readString(lineItem, 'name'),
    product_type_name: readString(lineItem, 'product_type_name'),
    quantity: readNumber(lineItem, 'quantity'),
    outlet:
      outlet === undefined
        ? null
        : { name: readString(outlet, 'name'), website_url: readHttpUrl(outlet, 'website_url') },
    includes: readIncludes(lineItem),
  };
}

function readIncludes(owner: ApiRecord | undefined) {
  return (
    readOptionalRecords(owner, 'includes')?.map(include => ({
      channel_type: readString(include, 'channel_type'),
      placement_type: readString(include, 'placement_type'),
    })) ?? null
  );
}

function readProfileRefs(owner: ApiRecord | undefined) {
  return (
    readOptionalRecords(owner, 'profiles')?.map(profile => ({
      id: readString(profile, 'id'),
      name: readString(profile, 'name'),
    })) ?? null
  );
}

function readPagination(envelope: ApiRecord | undefined): Pagination {
  return {
    total_records: readNumber(envelope, 'total_records'),
    total_pages: readNumber(envelope, 'total_pages'),
    current_page: readNumber(envelope, 'current_page'),
    next_page: readNumber(envelope, 'next_page'),
    previous_page: readNumber(envelope, 'previous_page'),
  };
}

function readRecord(owner: ApiRecord | undefined, key: string) {
  return asRecord(owner?.[key]);
}

function readRecords(owner: ApiRecord | undefined, key: string, maxLength?: number): ApiRecord[] {
  return readOptionalRecords(owner, key, maxLength) ?? [];
}

function readOptionalRecords(
  owner: ApiRecord | undefined,
  key: string,
  maxLength?: number,
): ApiRecord[] | null {
  const value = owner?.[key];
  if (!Array.isArray(value)) return null;
  const records: ApiRecord[] = [];
  for (const entry of value) {
    if (maxLength !== undefined && records.length >= maxLength) break;
    const record = asRecord(entry);
    if (record !== undefined) records.push(record);
  }
  return records;
}

function readString(owner: ApiRecord | undefined, key: string) {
  const value = owner?.[key];
  return typeof value === 'string' ? value : null;
}

function readTrimmedNonEmptyString(owner: ApiRecord | undefined, key: string) {
  const value = readString(owner, key)?.trim();
  return value !== undefined && value.length > 0 ? value : null;
}

// URL-valued output fields are returned only when they are absolute http(s) URLs without
// control characters or embedded credentials, so javascript:, data:, or hostile values never
// reach an MCP client.
function readHttpUrl(owner: ApiRecord | undefined, key: string) {
  return parseSafeHttpUrl(owner?.[key]);
}

function readNumber(owner: ApiRecord | undefined, key: string) {
  const value = owner?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readBoolean(owner: ApiRecord | undefined, key: string) {
  const value = owner?.[key];
  return typeof value === 'boolean' ? value : null;
}

function readStringList(owner: ApiRecord | undefined, key: string, maxLength = 20): string[] {
  const value = owner?.[key];
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (items.length >= maxLength) break;
    if (typeof entry === 'string') items.push(entry);
  }
  return items;
}

function readVisibilityWave(wave: ApiRecord | undefined) {
  if (!wave) return null;
  return {
    wave_id: readString(wave, 'wave_id'),
    label: readString(wave, 'label'),
    status: readString(wave, 'status'),
    prompt_count: readNumber(wave, 'prompt_count'),
    answer_count: readNumber(wave, 'answer_count'),
    created_at: readString(wave, 'created_at'),
  };
}

function readVisibilityPanel(panel: ApiRecord | undefined) {
  if (!panel) return null;
  return {
    panel_id: readString(panel, 'panel_id'),
    domain: readString(panel, 'domain'),
    brand_name: readString(panel, 'brand_name'),
    profile_id: readString(panel, 'profile_id'),
    wave_count: readNumber(panel, 'wave_count'),
    latest_wave: readVisibilityWave(readRecord(panel, 'latest_wave')),
  };
}

export function buildGetVisibilityPanelStateResult(
  response: unknown
): GetVisibilityPanelStateResult {
  const envelope = asRecord(response);
  return {
    panels: readRecords(envelope, 'panels', DIRECTORY_RECORDS_CAP)
      .map(readVisibilityPanel)
      .filter((panel): panel is NonNullable<typeof panel> => panel !== null),
    deck_count: readNumber(envelope, 'deck_count'),
  };
}

export function buildGetVisibilityOverviewResult(
  response: unknown
): GetVisibilityOverviewResult {
  const overview = asRecord(response);
  const kpis = readRecord(overview, 'kpis');
  return {
    panel: readVisibilityPanel(readRecord(overview, 'panel')),
    wave: readVisibilityWave(readRecord(overview, 'wave')),
    kpis: kpis
      ? {
          unbranded_answers: readNumber(kpis, 'unbranded_answers'),
          unbranded_prompts: readNumber(kpis, 'unbranded_prompts'),
          mention_rate: readNumber(kpis, 'mention_rate'),
          mention_count: readNumber(kpis, 'mention_count'),
          cited_rate: readNumber(kpis, 'cited_rate'),
          cited_count: readNumber(kpis, 'cited_count'),
        }
      : null,
    engines: readRecords(overview, 'engines', 10).map(engine => ({
      engine: readString(engine, 'engine'),
      label: readString(engine, 'label'),
      mention_rate: readNumber(engine, 'mention_rate'),
      mention_rate_prev: readNumber(engine, 'mention_rate_prev'),
      cited_rate: readNumber(engine, 'cited_rate'),
      cited_rate_prev: readNumber(engine, 'cited_rate_prev'),
    })),
    competitors: readRecords(overview, 'competitors', 15).map(comp => ({
      name: readString(comp, 'name'),
      mentions: readNumber(comp, 'mentions'),
      share: readNumber(comp, 'share'),
      is_brand: readBoolean(comp, 'is_brand'),
    })),
    highlights: readStringList(overview, 'highlights', 10),
  };
}

// Aggregate counts may arrive as numeric strings (Postgres bigint); accept only
// non-negative integers in either form.
function readCount(owner: ApiRecord | undefined, key: string) {
  const value = owner?.[key];
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}
