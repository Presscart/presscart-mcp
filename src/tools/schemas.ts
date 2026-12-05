import { z } from 'zod';

export { teamSlugSchema } from '../utils/team-slug-schema.js';

export const paginationSchema = {
  limit: z.number().int().positive().max(100).optional(),
  page: z.number().int().positive().optional(),
};

export const sortSchema = {
  sort_by: z.string().trim().min(1).optional(),
  order_by: z.enum(['asc', 'desc']).optional(),
};
