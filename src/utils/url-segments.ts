const DOT_ONLY_SEGMENT_PATTERN = /^\.+$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export function encodePathSegment(
  segment: string,
  label: string,
  options?: { trim?: boolean }
): string {
  const value = options?.trim ? segment.trim() : segment;
  if (
    value.length === 0 ||
    DOT_ONLY_SEGMENT_PATTERN.test(value) ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new Error(`Invalid ${label}.`);
  }

  try {
    return encodeURIComponent(value);
  } catch {
    throw new Error(`Invalid ${label}.`);
  }
}
