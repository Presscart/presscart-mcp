import { getProcessEnv } from '../env.js';
import { isPlainObject } from './is-record.js';
import { encodePathSegment } from './url-segments.js';

export type AppUrlConfig = {
  presscartApiUrl: string;
  presscartAppUrl?: string;
};

const OMITTED_ARTICLE_URL_FIELDS = new Set([
  'brief_google_doc_url',
  'draft_google_doc_url',
  'google_doc_url',
  'staged_brief_google_doc_url',
  'staged_draft_google_doc_url',
]);

const DISALLOWED_ARTICLE_FILE_KEYS = new Set([
  'brief_file',
  'draft_file',
  'staged_brief_file',
  'staged_draft_file',
  'files',
  'file_attachments',
]);

const DISALLOWED_ARTICLE_FILE_COMPACT_KEYS = new Set(
  [...DISALLOWED_ARTICLE_FILE_KEYS].map(key => key.replace(/[^a-z0-9]/g, ''))
);

export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;
const SAFE_UNRESERVED_SEGMENT = /^[A-Za-z0-9_~-]+$/;
const GOOGLE_DOC_URL_LIKE_PATTERN = /^(?:https?:\/\/|\/\/|docs\.google\.com(?:\/|\?|#|$))/i;
const GOOGLE_DOC_URL_INLINE_PATTERN =
  /(?:(?:https?:\/\/|\/\/)|(?<![a-z0-9.-]))(?:[a-z0-9-]+\.)*docs\.google\.com\.?(?::\d+)?(?:[/?#\\][^\s"'<>)]*)?/gi;
const GOOGLE_DOC_URL_CONTAINS_PATTERN = new RegExp(GOOGLE_DOC_URL_INLINE_PATTERN.source, 'i');
const NON_DELIMITER_TOKEN_PATTERN = /[^\s"'<>)]+/g;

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

function resolveAppUrl(config?: AppUrlConfig): CachedAppUrl {
  let envAppUrl: string | undefined;
  let envApiUrl: string;
  if (config !== undefined) {
    envAppUrl = config.presscartAppUrl;
    envApiUrl = config.presscartApiUrl;
  } else {
    const processEnv = getProcessEnv();
    envAppUrl = processEnv.PRESSCART_APP_URL;
    envApiUrl = processEnv.PRESSCART_API_URL;
  }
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

export function buildPublisherArticlePageUrl(articleId: string, config?: AppUrlConfig) {
  const resolved = resolveAppUrl(config);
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

export function buildCampaignArticlePageUrl(
  params: {
    teamSlug: string;
    profileId: string;
    campaignId: string;
    articleId: string;
  },
  config?: AppUrlConfig,
) {
  const resolved = resolveAppUrl(config);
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

export function safeBuildPublisherArticlePageUrl(
  articleId: string | null | undefined,
  config?: AppUrlConfig,
): string | null {
  if (!articleId) return null;
  try {
    return buildPublisherArticlePageUrl(articleId, config);
  } catch {
    return null;
  }
}

export function safeBuildCampaignArticlePageUrl(
  params: {
    teamSlug: string | null | undefined;
    profileId?: string | null;
    campaignId: string | null | undefined;
    articleId?: string | null;
  },
  config?: AppUrlConfig,
): string | null {
  if (!params.teamSlug || !params.profileId || !params.campaignId || !params.articleId) {
    return null;
  }
  try {
    return buildCampaignArticlePageUrl(
      {
        teamSlug: params.teamSlug,
        profileId: params.profileId,
        campaignId: params.campaignId,
        articleId: params.articleId,
      },
      config,
    );
  } catch {
    return null;
  }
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

export type PlainValueWalkOptions = {
  shouldSkipKey?: (key: string) => boolean;
  transformString?: (value: string) => string;
  postprocessRecord?: (record: Record<string, unknown>) => Record<string, unknown> | void;
};

export function walkPlainValue(value: unknown, options: PlainValueWalkOptions = {}): unknown {
  const seen = new WeakSet<object>();

  function walk(current: unknown): unknown {
    if (typeof current === 'string') {
      return options.transformString ? options.transformString(current) : current;
    }
    if (typeof current !== 'object' || current === null) return current;

    if (Array.isArray(current)) {
      if (seen.has(current)) return undefined;
      seen.add(current);
      try {
        return current.map(item => walk(item));
      } finally {
        seen.delete(current);
      }
    }

    if (!isPlainObject(current)) return current;
    if (seen.has(current)) return undefined;

    seen.add(current);
    try {
      const result: Record<string, unknown> = {};
      for (const key in current) {
        if (!Object.hasOwn(current, key)) continue;
        if (key === '__proto__' || options.shouldSkipKey?.(key)) continue;
        result[key] = walk(current[key]);
      }
      return options.postprocessRecord ? (options.postprocessRecord(result) ?? result) : result;
    } finally {
      seen.delete(current);
    }
  }

  return walk(value);
}

function isDisallowedArticleFileKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (DISALLOWED_ARTICLE_FILE_KEYS.has(lower)) return true;
  return DISALLOWED_ARTICLE_FILE_COMPACT_KEYS.has(lower.replace(/[^a-z0-9]/g, ''));
}

export function stripArticleFileFields(value: unknown): unknown {
  return walkPlainValue(value, { shouldSkipKey: isDisallowedArticleFileKey });
}

function hasPlainGoogleDocUrl(value: string): boolean {
  return value.toLowerCase().includes('docs.google.com') && GOOGLE_DOC_URL_CONTAINS_PATTERN.test(value);
}

function tryDecodePercentEncoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9a-fA-F]{2})+/g, match => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match.replace(/%[0-7][0-9a-fA-F]/g, seq =>
          String.fromCharCode(Number.parseInt(seq.slice(1), 16))
        );
      }
    });
  }
}

function decodePercentEncodedBounded(value: string, maxPasses = 3): string {
  let current = value;
  for (let pass = 0; pass < maxPasses && current.includes('%'); pass += 1) {
    const decoded = tryDecodePercentEncoded(current);
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

export function containsGoogleDocUrl(value: string): boolean {
  const hasPercent = value.includes('%');
  const hasDocs = value.toLowerCase().includes('docs.google.com');
  if (!hasPercent && !hasDocs) return false;
  if (hasDocs && GOOGLE_DOC_URL_CONTAINS_PATTERN.test(value)) return true;
  if (!hasPercent) return false;
  return hasPlainGoogleDocUrl(decodePercentEncodedBounded(value, 3));
}

export function redactGoogleDocUrls(value: string): string {
  const hasPercent = value.includes('%');
  if (!hasPercent && !value.toLowerCase().includes('docs.google.com')) return value;

  let result = hasPercent
    ? value.replace(NON_DELIMITER_TOKEN_PATTERN, token => {
        if (!token.includes('%')) return token;
        return hasPlainGoogleDocUrl(decodePercentEncodedBounded(token, 3)) ? '[redacted]' : token;
      })
    : value;

  if (result.toLowerCase().includes('docs.google.com')) {
    result = result.replace(GOOGLE_DOC_URL_INLINE_PATTERN, '[redacted]');
  }

  return result;
}

export function redactGoogleDocUrlsInValue(value: unknown): unknown {
  return walkPlainValue(value, { transformString: redactGoogleDocUrls });
}

export function getArticleLiveUrl(article: Record<string, unknown>) {
  const safeUrl = parseSafeHttpUrl(article.live_url);
  if (!safeUrl) return null;

  try {
    const parsed = new URL(safeUrl);
    if (
      isGoogleDocsHostname(parsed.hostname) ||
      containsGoogleDocUrl(safeUrl) ||
      (parsed.href !== safeUrl && containsGoogleDocUrl(parsed.href))
    ) {
      return null;
    }
    return safeUrl;
  } catch {
    return null;
  }
}

function postprocessArticleRecord(result: Record<string, unknown>): Record<string, unknown> {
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

  return result;
}

export function omitInternalArticleUrls(article: Record<string, unknown>): Record<string, unknown>;
export function omitInternalArticleUrls(value: unknown): unknown;
export function omitInternalArticleUrls(value: unknown): unknown {
  return walkPlainValue(value, {
    shouldSkipKey: isOmittedArticleUrlKey,
    postprocessRecord: postprocessArticleRecord,
  });
}

export function getPresscartAppUrl(config?: AppUrlConfig) {
  return resolveAppUrl(config).appUrl;
}
