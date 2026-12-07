import { z } from 'zod';

// Real team slugs are a 10-char nanoid or a slugify() of the team name, so punctuation such as
// `.`, `'` or `~` is legitimate. Reject only whitespace, control characters and URL-structural ones.
export const TEAM_SLUG_PATTERN = /^[^\s/\\?#%&=\u0000-\u001f\u007f]+$/;
export const LONE_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const teamSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(
    TEAM_SLUG_PATTERN,
    'team_slug must not contain whitespace, control characters, or / \\ ? # % & ='
  )
  .refine(slug => !/^\.+$/.test(slug), {
    message: 'team_slug must not consist only of dots (path traversal)',
  })
  .refine(slug => !LONE_SURROGATE_PATTERN.test(slug), {
    message: 'team_slug must be valid Unicode',
  })
  .describe('Team slug from list_teams, used to scope app workflow routes.');
