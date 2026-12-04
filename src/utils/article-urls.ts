import { env } from '../env.js';

const OMITTED_ARTICLE_URL_FIELDS = new Set([
  'brief_google_doc_url',
  'draft_google_doc_url',
  'google_doc_url',
]);

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;
const SAFE_UNRESERVED_SEGMENT = /^[A-Za-z0-9_~-]+$/;
const ENCODED_SEGMENT_PATTERN = /^(?:[A-Za-z0-9\-_.!~*'()]|%[0-9A-Fa-f]{2})+$/;
const GOOGLE_DOC_URL_LIKE_PATTERN = /^(?:https?:\/\/|\/\/|docs\.google\.com(?:\/|\?|#|$))/i;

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

  const encodedArticleId = encodeRawUrlSegment(articleId, 'article_id');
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

  const teamSlug = encodeCampaignUrlSegment(params.teamSlug, 'team_slug');
  const profileId = encodeCampaignUrlSegment(params.profileId, 'profile_id');
  const campaignId = encodeCampaignUrlSegment(params.campaignId, 'campaign_id');
  const articleId = encodeCampaignUrlSegment(params.articleId, 'article_id');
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

export function getArticleLiveUrl(article: Record<string, unknown>) {
  const liveUrl = article.live_url;
  if (typeof liveUrl !== 'string' || CONTROL_CHAR_PATTERN.test(liveUrl)) return null;

  const trimmed = liveUrl.trim();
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

export function omitInternalArticleUrls(article: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const key in article) {
    if (!Object.hasOwn(article, key)) continue;
    if (key === '__proto__' || OMITTED_ARTICLE_URL_FIELDS.has(key)) continue;
    result[key] = article[key];
  }

  // The compliance view can use the private Google Docs URL as its display name.
  if (
    result.document_source === 'google_doc' &&
    typeof result.document_name === 'string' &&
    GOOGLE_DOC_URL_LIKE_PATTERN.test(result.document_name.trim())
  ) {
    result.document_name = null;
  }
  return result;
}

export function getPresscartAppUrl() {
  return resolveAppUrl().appUrl;
}

function encodeRawUrlSegment(segment: string, label: string): string {
  if (segment.length === 0 || /^\.+$/.test(segment)) {
    throw new Error(`Invalid ${label} path segment.`);
  }

  try {
    return encodeURIComponent(segment);
  } catch {
    throw new Error(`Invalid ${label} path segment.`);
  }
}

function encodeCampaignUrlSegment(segment: string, label: string): string {
  if (segment.length === 0 || /^\.+$/.test(segment)) {
    throw new Error(`Invalid ${label} path segment.`);
  }

  // Preserve already-encoded segments from callers like directory/results.ts while
  // still encoding raw inputs and rejecting encoded dot-only traversal segments (%2e%2e).
  if (ENCODED_SEGMENT_PATTERN.test(segment)) {
    let decoded: string | null = null;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      decoded = null;
    }

    if (decoded !== null) {
      if (decoded.length === 0 || /^\.+$/.test(decoded)) {
        throw new Error(`Invalid ${label} path segment.`);
      }
      return segment;
    }
  }

  try {
    return encodeURIComponent(segment);
  } catch {
    throw new Error(`Invalid ${label} path segment.`);
  }
}
