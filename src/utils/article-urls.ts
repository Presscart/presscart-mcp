import { env } from '../env.js';
import { encodePathSegment } from './url-segments.js';

const OMITTED_ARTICLE_URL_FIELDS = new Set([
  'brief_google_doc_url',
  'draft_google_doc_url',
  'google_doc_url',
  'staged_brief_google_doc_url',
  'staged_draft_google_doc_url',
]);

export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;
const SAFE_UNRESERVED_SEGMENT = /^[A-Za-z0-9_~-]+$/;
const GOOGLE_DOC_URL_LIKE_PATTERN = /^(?:https?:\/\/|\/\/|docs\.google\.com(?:\/|\?|#|$))/i;
const GOOGLE_DOC_URL_INLINE_PATTERN =
  /(?:https?:\/\/|\/\/)?(?:[a-z0-9-]+\.)*docs\.google\.com\.?(?::\d+)?(?:[/?#][^\s"'<>)]*)?/gi;
const GOOGLE_DOC_URL_CONTAINS_PATTERN =
  /(?:https?:\/\/|\/\/)?(?:[a-z0-9-]+\.)*docs\.google\.com\.?(?::\d+)?(?:[/?#][^\s"'<>)]*)?/i;

type CachedAppUrl = {
  envAppUrl: string | undefined;
  envApiUrl: string;
  appUrl: string;
  baseUrl: URL;
  origin: string;
  canUseOriginFastPath: boolean;
};

let cachedAppUrl: CachedAppUrl | null = null;
let lastCampaignOrigin = '';
let lastCampaignTeamSlug = '';
let lastCampaignProfileId = '';
let lastCampaignId = '';
let lastCampaignPrefix = '';

function resolveAppUrl(): CachedAppUrl {
  const envAppUrl = env.PRESSCART_APP_URL;
  const envApiUrl = env.PRESSCART_API_URL;
  if (
    cachedAppUrl !== null &&
    cachedAppUrl.envAppUrl === envAppUrl &&
    cachedAppUrl.envApiUrl === envApiUrl
  ) {
    return cachedAppUrl;
  }

  let appUrl: string;
  if (envAppUrl) {
    appUrl = envAppUrl;
  } else {
    const apiUrl = new URL(envApiUrl);
    if (apiUrl.hostname === 'api.presscart.com') {
      appUrl = 'https://app.presscart.com';
    } else if (apiUrl.hostname.startsWith('api.')) {
      apiUrl.hostname = apiUrl.hostname.replace(/^api\./, 'app.');
      appUrl = apiUrl.origin;
    } else if (apiUrl.hostname.startsWith('staging-api.')) {
      apiUrl.hostname = apiUrl.hostname.replace(/^staging-api\./, 'staging.');
      appUrl = apiUrl.origin;
    } else {
      appUrl = 'https://app.presscart.com';
    }
  }

  const baseUrl = new URL(appUrl);
  const origin = baseUrl.origin;
  const canUseOriginFastPath =
    (baseUrl.protocol === 'http:' || baseUrl.protocol === 'https:') &&
    baseUrl.username === '' &&
    baseUrl.password === '' &&
    origin !== 'null';

  cachedAppUrl = {
    envAppUrl,
    envApiUrl,
    appUrl,
    baseUrl,
    origin,
    canUseOriginFastPath,
  };
  return cachedAppUrl;
}

export function buildPublisherArticlePageUrl(articleId: string) {
  const resolved = resolveAppUrl();
  if (resolved.canUseOriginFastPath && SAFE_UNRESERVED_SEGMENT.test(articleId)) {
    return `${resolved.origin}/publisher/articles/${articleId}`;
  }

  const encodedArticleId = encodePathSegment(articleId, 'article_id path segment');
  const baseUrl = resolved.baseUrl;
  const built = new URL(`/publisher/articles/${encodedArticleId}`, baseUrl);
  if (
    built.origin !== baseUrl.origin ||
    built.search !== '' ||
    built.hash !== '' ||
    built.pathname.split('/').length !== 4
  ) {
    throw new Error('Invalid publisher article URL.');
  }
  return built.toString();
}

export function buildCampaignArticlePageUrl(params: {
  teamSlug: string;
  profileId: string;
  campaignId: string;
  articleId: string;
}) {
  const resolved = resolveAppUrl();
  if (resolved.canUseOriginFastPath && SAFE_UNRESERVED_SEGMENT.test(params.articleId)) {
    if (
      resolved.origin === lastCampaignOrigin &&
      params.teamSlug === lastCampaignTeamSlug &&
      params.profileId === lastCampaignProfileId &&
      params.campaignId === lastCampaignId
    ) {
      return `${lastCampaignPrefix}${params.articleId}`;
    }
    if (
      SAFE_UNRESERVED_SEGMENT.test(params.teamSlug) &&
      SAFE_UNRESERVED_SEGMENT.test(params.profileId) &&
      SAFE_UNRESERVED_SEGMENT.test(params.campaignId)
    ) {
      lastCampaignOrigin = resolved.origin;
      lastCampaignTeamSlug = params.teamSlug;
      lastCampaignProfileId = params.profileId;
      lastCampaignId = params.campaignId;
      lastCampaignPrefix = `${resolved.origin}/${params.teamSlug}/profiles/${params.profileId}/campaigns/${params.campaignId}/articles/`;
      return `${lastCampaignPrefix}${params.articleId}`;
    }
  }

  const teamSlug = encodePathSegment(params.teamSlug, 'team_slug path segment');
  const profileId = encodePathSegment(params.profileId, 'profile_id path segment');
  const campaignId = encodePathSegment(params.campaignId, 'campaign_id path segment');
  const articleId = encodePathSegment(params.articleId, 'article_id path segment');
  const baseUrl = resolved.baseUrl;
  const built = new URL(
    `/${teamSlug}/profiles/${profileId}/campaigns/${campaignId}/articles/${articleId}`,
    baseUrl
  );
  if (
    built.origin !== baseUrl.origin ||
    built.search !== '' ||
    built.hash !== '' ||
    built.pathname.split('/').length !== 8
  ) {
    throw new Error('Invalid campaign article URL.');
  }
  return built.toString();
}

export function parseSafeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || CONTROL_CHAR_PATTERN.test(value)) return null;

  const trimmed = value.trim();
  if (!trimmed || !HTTP_URL_PREFIX_PATTERN.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return trimmed;
  } catch {
    return null;
  }
}

function isGoogleDocsHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  return normalized === 'docs.google.com' || normalized.endsWith('.docs.google.com');
}

function isOmittedArticleUrlKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (OMITTED_ARTICLE_URL_FIELDS.has(lower) || lower.includes('google_doc_url')) return true;
  return lower.replace(/[^a-z0-9]/g, '').includes('googledocurl');
}

export function containsGoogleDocUrl(value: string): boolean {
  return GOOGLE_DOC_URL_CONTAINS_PATTERN.test(value);
}

export function redactGoogleDocUrls(value: string): string {
  return value.replace(GOOGLE_DOC_URL_INLINE_PATTERN, '[redacted]');
}

export function redactGoogleDocUrlsInValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactGoogleDocUrls(value);
  if (typeof value !== 'object' || value === null) return value;

  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const cleaned = value.map(item => redactGoogleDocUrlsInValue(item, seen));
    seen.delete(value);
    return cleaned;
  }

  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }

  if (seen.has(value)) return undefined;
  seen.add(value);

  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (key === '__proto__') continue;
    result[key] = redactGoogleDocUrlsInValue(record[key], seen);
  }

  seen.delete(value);
  return result;
}

export function getArticleLiveUrl(article: Record<string, unknown>) {
  const safeUrl = parseSafeHttpUrl(article.live_url);
  if (!safeUrl) return null;

  try {
    const parsed = new URL(safeUrl);
    if (isGoogleDocsHostname(parsed.hostname)) return null;
    return safeUrl;
  } catch {
    return null;
  }
}

function omitInternalArticleUrlsValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value !== 'object' || value === null) return value;

  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const cleaned = value.map(item => omitInternalArticleUrlsValue(item, seen));
    seen.delete(value);
    return cleaned;
  }

  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }

  if (seen.has(value)) return undefined;
  return omitInternalArticleUrlsRecord(value as Record<string, unknown>, seen);
}

function omitInternalArticleUrlsRecord(
  record: Record<string, unknown>,
  seen: WeakSet<object>
): Record<string, unknown> {
  seen.add(record);
  const result: Record<string, unknown> = {};
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (key === '__proto__' || isOmittedArticleUrlKey(key)) continue;
    result[key] = omitInternalArticleUrlsValue(record[key], seen);
  }

  if (Object.hasOwn(result, 'live_url') && typeof result.live_url === 'string') {
    result.live_url = getArticleLiveUrl(result);
  }

  if (
    Object.hasOwn(result, 'original_text') &&
    typeof result.original_text === 'string' &&
    containsGoogleDocUrl(result.original_text)
  ) {
    result.original_text = null;
  }

  // The compliance view can use the private Google Docs URL as its display name.
  if (
    result.document_source === 'google_doc' &&
    typeof result.document_name === 'string' &&
    GOOGLE_DOC_URL_LIKE_PATTERN.test(result.document_name.trim())
  ) {
    result.document_name = null;
  }

  if (Object.hasOwn(result, 'live_article_check')) {
    result.live_article_check = redactGoogleDocUrlsInValue(result.live_article_check);
  }

  seen.delete(record);
  return result;
}

export function omitInternalArticleUrls(article: Record<string, unknown>) {
  return omitInternalArticleUrlsRecord(article, new WeakSet<object>());
}

export function getPresscartAppUrl() {
  return resolveAppUrl().appUrl;
}
