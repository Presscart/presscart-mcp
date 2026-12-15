import { z } from 'zod';

export { teamSlugSchema } from '../utils/team-slug-schema.js';

export const uuidSchema = z.guid();

export const paginationSchema = {
  limit: z.number().int().positive().max(100).optional(),
  page: z.number().int().positive().optional(),
};

export const sortSchema = {
  sort_by: z.string().trim().min(1).optional(),
  order_by: z.enum(['asc', 'desc']).optional(),
};

export const channelTypeSchema = z.enum([
  'WEBSITE',
  'NEWSLETTER',
  'INSTAGRAM',
  'LINKEDIN',
  'YOUTUBE',
  'TIKTOK',
  'TWITTER_X',
  'PODCAST',
  'OTHER',
]);

export const placementTypeSchema = z.enum([
  'FULL_FEATURE',
  'PRESS_RELEASE',
  'MENTION',
  'QUOTE',
  'BROADCAST_TV',
  'DIGITAL_TV',
]);

export const outletNicheSchema = z.enum([
  'CRYPTO',
  'CBD',
  'GAMBLING',
  'ADULT_CONTENT',
  'SUPPLEMENTS',
  'MEDICAL',
  'INVESTING',
  'POLITICAL',
  'WEIGHT_LOSS',
  'GRAY_AREA_SERVICES',
]);
