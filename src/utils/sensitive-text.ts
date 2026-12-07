export const REDACTED_PLACEHOLDER = '[redacted]';

export type SensitiveTextReplacement = {
  readonly pattern: RegExp;
  readonly replacement: string;
};

/**
 * Linear-time email pattern anchored with a negative lookbehind so long dot-separated
 * inputs without `@` cannot trigger quadratic backtracking.
 */
export const EMAIL_ADDRESS_PATTERN =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;

/**
 * Shared credential and secret replacement rules used by both analytics redaction
 * (`src/analytics.ts`) and API error filtering (`src/api.ts`).
 */
export const SHARED_CREDENTIAL_REPLACEMENTS: ReadonlyArray<SensitiveTextReplacement> = [
  {
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s"'\\<>]*/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /((?:https?|ftps?|wss?):\/\/)[^/\s@?#]+@/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}@`,
  },
  {
    pattern: /\bbearer\s+[A-Za-z0-9._~+/-]+=*/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /(\b(?:proxy-)?authorization"?\s*[:=]\s*["']?)basic\s+[A-Za-z0-9._~+/-]+=*/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  {
    pattern:
      /\b[Bb][Aa][Ss][Ii][Cc]\s+(?=[A-Za-z0-9+/=]{8,}(?![A-Za-z0-9._~+/=-]))(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/]+={0,2}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bpc_[A-Za-z0-9_-]{4,}/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bwhsec_[A-Za-z0-9_-]+/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bph[csx]_[A-Za-z0-9_-]+/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bsb_secret_[A-Za-z0-9_-]+/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bsbp_[A-Za-z0-9_-]+/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16,}/gi,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern:
      /([?&](?:token|secret|signature|access_token|refresh_token|api_key|key)=)[^&\s"'\\<>]+/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  {
    pattern:
      /(\b(?:authorization|password|passwd|secret|client_secret|access_token|refresh_token|api[_-]?key|x-amz-signature|x-presscart-api-token|x-presscart-oauth-grant-id)"?\s*[:=]\s*["']?)(?!\[redacted\])[^\s,;'"}\]]+/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
];

// Strip the `g` flag so `.test()` stays stateless across calls.
const SENSITIVE_ERROR_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  ...SHARED_CREDENTIAL_REPLACEMENTS.map(
    ({ pattern }) => new RegExp(pattern.source, pattern.flags.replace('g', '')),
  ),
  // Keep strict error-text guards for bare internal header names or empty secret assignments.
  /x-presscart-/i,
  /(?:authorization|password|passwd|secret|client_secret|access_token|refresh_token|api[_-]?key|x-amz-signature)"?\s*[:=]/i,
  /[?&](?:token|secret|signature|access_token|refresh_token|api_key|key)=/i,
];

export function containsSensitiveErrorText(text: string): boolean {
  return SENSITIVE_ERROR_TEXT_PATTERNS.some(pattern => pattern.test(text));
}
