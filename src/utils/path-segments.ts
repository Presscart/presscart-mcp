import { z } from 'zod';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const DOT_ONLY_PATTERN = /^\.+$/;
// Real team slugs are a 10-char nanoid or a slugify() of the team name, so punctuation such as
// `.`, `'` or `~` is legitimate. Reject whitespace, control characters, and URL-structural ones.
const SAFE_PATH_SEGMENT_PATTERN = /^[^\s/\\?#%&=\u0000-\u001f\u007f]+$/;

export function encodePathSegment(value: string, label: string): string {
  if (value.length === 0 || DOT_ONLY_PATTERN.test(value) || CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: must be a non-empty path segment and not dot-only.`);
  }
  return encodeURIComponent(value);
}

export function safePathSegmentSchema(label: string) {
  return z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(
      SAFE_PATH_SEGMENT_PATTERN,
      `${label} must not contain whitespace, control characters, or / \\ ? # % & =`
    )
    .refine(segment => !DOT_ONLY_PATTERN.test(segment), {
      message: `${label} must not consist only of dots (path traversal)`,
    });
}
