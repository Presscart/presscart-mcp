import { env } from '../env.js';
import { encodePathSegment } from './path-segments.js';

const OMITTED_ARTICLE_URL_FIELDS = new Set([
  'brief_google_doc_url',
  'draft_google_doc_url',
  'google_doc_url',
]);

export function buildPublisherArticlePageUrl(articleId: string) {
  const encodedArticleId = encodePathSegment(articleId, 'article_id');
  return new URL(`/publisher/articles/${encodedArticleId}`, getPresscartAppUrl()).toString();
}

export function safeBuildPublisherArticlePageUrl(articleId: string | null | undefined): string | null {
  if (!articleId) return null;
  try {
    return buildPublisherArticlePageUrl(articleId);
  } catch {
    return null;
  }
}

export function buildCampaignArticlePageUrl(params: {
  teamSlug: string;
  profileId: string;
  campaignId: string;
  articleId: string;
}) {
  const teamSlug = encodePathSegment(params.teamSlug, 'team_slug');
  const profileId = encodePathSegment(params.profileId, 'profile_id');
  const campaignId = encodePathSegment(params.campaignId, 'campaign_id');
  const articleId = encodePathSegment(params.articleId, 'article_id');

  return new URL(
    `/${teamSlug}/profiles/${profileId}/campaigns/${campaignId}/articles/${articleId}`,
    getPresscartAppUrl()
  ).toString();
}

export function safeBuildCampaignArticlePageUrl(params: {
  teamSlug: string | null | undefined;
  profileId?: string | null;
  campaignId: string | null | undefined;
  articleId?: string | null;
}): string | null {
  if (!params.teamSlug || !params.profileId || !params.campaignId || !params.articleId) {
    return null;
  }
  try {
    return buildCampaignArticlePageUrl({
      teamSlug: params.teamSlug,
      profileId: params.profileId,
      campaignId: params.campaignId,
      articleId: params.articleId,
    });
  } catch {
    return null;
  }
}

export function getArticleLiveUrl(article: Record<string, unknown>) {
  const liveUrl = article.live_url;
  return typeof liveUrl === 'string' && liveUrl.trim() ? liveUrl : null;
}

export function omitInternalArticleUrls<T extends Record<string, unknown>>(article: T) {
  return Object.fromEntries(
    Object.entries(article).filter(([key]) => !OMITTED_ARTICLE_URL_FIELDS.has(key))
  ) as Omit<T, 'brief_google_doc_url' | 'draft_google_doc_url' | 'google_doc_url'>;
}

export function getPresscartAppUrl() {
  if (env.PRESSCART_APP_URL) return env.PRESSCART_APP_URL;

  const apiUrl = new URL(env.PRESSCART_API_URL);

  if (apiUrl.hostname === 'api.presscart.com') return 'https://app.presscart.com';
  if (apiUrl.hostname.startsWith('api.')) {
    apiUrl.hostname = apiUrl.hostname.replace(/^api\./, 'app.');
    return apiUrl.origin;
  }
  if (apiUrl.hostname.startsWith('staging-api.')) {
    apiUrl.hostname = apiUrl.hostname.replace(/^staging-api\./, 'staging.');
    return apiUrl.origin;
  }

  return 'https://app.presscart.com';
}
