import { isRecord } from './utils/is-record.js';
import { containsSensitiveErrorText } from './utils/sensitive-text.js';

type QueryValue = string | number | boolean | undefined | null;

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;
export const IDEMPOTENCY_KEY_IN_FLIGHT_CODE = 'idempotency_key_in_flight';

export type PresscartRequestOptions = {
  headers?: Record<string, string | undefined>;
};

const ALLOWED_CUSTOM_HEADERS = new Map<string, string>([
  ['idempotency-key', 'Idempotency-Key'],
]);

export type TokenSessionResponse =
  | {
      source: 'api_token';
      team_id: string;
      token_type: string;
      scopes: string[];
      pro_pricing_enabled: boolean;
    };

export type PresscartApiCredential =
  | string
  | {
      bearerToken: string;
      oauthGrantId?: string;
    };

export class PresscartApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'PresscartApiError';
    this.status = status;
    this.body = body;
  }
}

export class PresscartApiClient {
  private readonly normalizedBaseUrl: string;
  private readonly baseOrigin: string;
  private readonly credential: {
    bearerToken: string;
    oauthGrantId?: string;
  };

  constructor(
    baseUrl: string,
    credential: PresscartApiCredential,
    private readonly requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    private readonly fetchImpl?: typeof fetch
  ) {
    this.normalizedBaseUrl = ensureTrailingSlash(baseUrl);
    this.baseOrigin = new URL(this.normalizedBaseUrl).origin;
    this.credential =
      typeof credential === 'string'
        ? { bearerToken: credential }
        : credential;
  }

  async get<T>(
    path: string,
    query?: Record<string, QueryValue>,
    options?: PresscartRequestOptions
  ): Promise<T> {
    return this.request<T>(path, { method: 'GET' }, query, options);
  }

  async post<T>(
    path: string,
    body?: unknown,
    query?: Record<string, QueryValue>,
    options?: PresscartRequestOptions
  ): Promise<T> {
    return this.request<T>(
      path,
      {
        method: 'POST',
        body: body ? JSON.stringify(body) : undefined,
      },
      query,
      options
    );
  }

  async postForm<T>(
    path: string,
    formData: FormData,
    query?: Record<string, QueryValue>,
    options?: PresscartRequestOptions
  ): Promise<T> {
    return this.request<T>(
      path,
      {
        method: 'POST',
        body: formData,
      },
      query,
      options
    );
  }

  async put<T>(
    path: string,
    body?: unknown,
    query?: Record<string, QueryValue>,
    options?: PresscartRequestOptions
  ): Promise<T> {
    return this.request<T>(
      path,
      {
        method: 'PUT',
        body: body ? JSON.stringify(body) : undefined,
      },
      query,
      options
    );
  }

  async patch<T>(
    path: string,
    body?: unknown,
    query?: Record<string, QueryValue>,
    options?: PresscartRequestOptions
  ): Promise<T> {
    return this.request<T>(
      path,
      {
        method: 'PATCH',
        body: body ? JSON.stringify(body) : undefined,
      },
      query,
      options
    );
  }

  async delete<T>(
    path: string,
    query?: Record<string, QueryValue>,
    options?: PresscartRequestOptions
  ): Promise<T> {
    return this.request<T>(path, { method: 'DELETE' }, query, options);
  }

  private async request<T>(
    path: string,
    init: RequestInit,
    query?: Record<string, QueryValue>,
    options?: PresscartRequestOptions
  ): Promise<T> {
    const url = new URL(path, this.normalizedBaseUrl);
    if (url.origin !== this.baseOrigin) {
      throw new Error('Refusing Presscart API request outside configured base origin.');
    }

    const customHeaders = resolveSafeRequestHeaders(options?.headers);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue;
        url.searchParams.set(key, String(value));
      }
    }

    let response: Response;
    let text: string;
    try {
      const fetchFn: typeof fetch =
        this.fetchImpl ?? ((input, requestInit) => globalThis.fetch(input, requestInit));
      response = await fetchFn(url, {
        ...init,
        redirect: 'manual',
        signal: init.signal ?? AbortSignal.timeout(this.requestTimeoutMs),
        headers: {
          ...customHeaders,
          Accept: 'application/json',
          Authorization: `Bearer ${this.credential.bearerToken}`,
          ...(this.credential.oauthGrantId
            ? { 'x-presscart-oauth-grant-id': this.credential.oauthGrantId }
            : {}),
          ...(init.body && !(init.body instanceof FormData)
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new PresscartApiError(
          'Presscart API returned an unexpected redirect',
          response.status,
          null
        );
      }
      text = await response.text();
    } catch (error) {
      if (error instanceof PresscartApiError) {
        throw error;
      }
      if (isTimeoutError(error)) {
        throw new PresscartApiError('Presscart API request timed out', 504, null);
      }

      throw error;
    }

    const body = tryParseJson(text);

    if (!response.ok) {
      const statusText = STATIC_HTTP_STATUS_TEXT.get(response.status) ?? 'Error';
      throw new PresscartApiError(
        `Presscart API request failed: ${response.status} ${statusText}${getClientErrorReason(response.status, body)}`,
        response.status,
        body
      );
    }

    return body as T;
  }
}

function resolveSafeRequestHeaders(
  headers?: Record<string, string | undefined>
): Record<string, string> {
  if (!headers) return {};

  const resolved: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    const canonicalKey = ALLOWED_CUSTOM_HEADERS.get(rawKey.toLowerCase());
    if (!canonicalKey) {
      throw new Error('Refusing disallowed Presscart API request header.');
    }
    if (value === undefined) continue;
    if (Object.hasOwn(resolved, canonicalKey)) {
      throw new Error(`Duplicate ${canonicalKey} header.`);
    }
    if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
      throw new Error(
        'Invalid Idempotency-Key header: must be 1 to 255 printable ASCII characters with no spaces.'
      );
    }
    resolved[canonicalKey] = value;
  }

  return resolved;
}

function isTimeoutError(error: unknown) {
  return (
    error instanceof DOMException &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

function ensureTrailingSlash(url: string) {
  return url.endsWith('/') ? url : `${url}/`;
}

const STATIC_HTTP_STATUS_TEXT = new Map<number, string>([
  [400, 'Bad Request'],
  [401, 'Unauthorized'],
  [402, 'Payment Required'],
  [403, 'Forbidden'],
  [404, 'Not Found'],
  [405, 'Method Not Allowed'],
  [408, 'Request Timeout'],
  [409, 'Conflict'],
  [410, 'Gone'],
  [413, 'Payload Too Large'],
  [415, 'Unsupported Media Type'],
  [422, 'Unprocessable Entity'],
  [429, 'Too Many Requests'],
  [500, 'Internal Server Error'],
  [502, 'Bad Gateway'],
  [503, 'Service Unavailable'],
  [504, 'Gateway Timeout'],
]);

const MAX_INVALID_FIELDS = 5;
const MAX_ERROR_REASON_LENGTH = 300;
const FIELD_NAME_PATTERN = /^[A-Za-z0-9_]{1,64}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const CREDIT_META_FIELDS = ['required', 'available', 'shortfall'] as const;
const ALLOWLISTED_422_MESSAGES = new Set([
  'Discounts are applied with a coupon.',
]);
const ALLOWLISTED_503_MESSAGES = new Map<string, string>([
  [
    'APPROVAL_EMAIL_FAILED',
    'Unable to send the order approval notification email right now. Please retry shortly.',
  ],
  [
    'APPROVAL_EMAIL_PENDING',
    'An approval notification email for this order is still pending delivery. Please wait before retrying.',
  ],
]);

function getClientErrorReason(status: number, body: unknown): string {
  const parts: string[] = [];
  const code = getSafeErrorCode(body);

  if (status === 400) {
    const meta = getSafeErrorMeta(body);
    const message = getSafeErrorMessage(body);
    const invalidFields = getInvalidFields(body);
    if (code) parts.push(`code ${code}`);
    if (meta) parts.push(meta);
    if (message) parts.push(message);
    if (invalidFields.length > 0) parts.push(`invalid fields: ${invalidFields.join(', ')}`);
  } else if (status === 402) {
    if (code === 'INSUFFICIENT_CREDIT_BALANCE') {
      parts.push(`code ${code}`);
      const creditMeta = getSafeCreditBalanceMeta(body);
      if (creditMeta) parts.push(creditMeta);
    }
  } else if (status === 409) {
    if (code === IDEMPOTENCY_KEY_IN_FLIGHT_CODE) {
      parts.push(`code ${code}`);
      parts.push(
        'A request with this Idempotency-Key is already in progress. Wait briefly and retry with the same key.'
      );
    } else {
      const meta = getSafeErrorMeta(body);
      if (code) parts.push(`code ${code}`);
      if (meta) parts.push(meta);
    }
  } else if (status === 422) {
    if (code === 'idempotency_key_reused') {
      parts.push(`code ${code}`);
      parts.push(
        'This Idempotency-Key was already used with a different request payload. Use a new Idempotency-Key for a different request.'
      );
    } else if (code === 'UNKNOWN_PRESS_RELEASE_ISSUES') {
      parts.push(`code ${code}`);
      parts.push(
        'One or more issue_ids are not in the current compliance check. Call get_article_compliance_check to read valid issue IDs.'
      );
    } else {
      const rawMessage = readErrorField(body, 'message');
      const trimmedMessage = typeof rawMessage === 'string' ? rawMessage.trim() : '';
      if (ALLOWLISTED_422_MESSAGES.has(trimmedMessage)) {
        parts.push(trimmedMessage);
      }
    }
  } else if (status === 503) {
    const allowlistedMessage = code ? ALLOWLISTED_503_MESSAGES.get(code) : undefined;
    if (code && allowlistedMessage) {
      parts.push(`code ${code}`);
      parts.push(allowlistedMessage);
    }
  } else {
    return '';
  }

  if (parts.length === 0) return '';

  const reason = parts.join('; ');
  const clipped =
    reason.length > MAX_ERROR_REASON_LENGTH
      ? `${reason.slice(0, MAX_ERROR_REASON_LENGTH - 3).trimEnd()}...`
      : reason;
  return `: ${clipped}`;
}

function readErrorField(body: unknown, key: string): unknown {
  if (!isRecord(body)) return undefined;
  if (isRecord(body.error) && body.error[key] !== undefined) return body.error[key];
  return body[key];
}

function getSafeErrorMessage(body: unknown): string | null {
  const message = readErrorField(body, 'message');
  if (typeof message !== 'string') return null;

  const trimmed = message.replace(/\s+/g, ' ').trim();
  if (!trimmed || containsSensitiveErrorText(trimmed)) return null;
  return trimmed;
}

export function getSafeErrorCode(body: unknown): string | null {
  const code = readErrorField(body, 'code');
  return typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? code : null;
}

const ORDER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE_NUMBER_PATTERN = /^[A-Z0-9]{8}$/;

function getSafeErrorMeta(body: unknown): string | null {
  const meta = readErrorField(body, 'meta');
  if (!isRecord(meta)) return null;

  const parts: string[] = [];
  if (typeof meta.order_id === 'string' && ORDER_ID_PATTERN.test(meta.order_id)) {
    parts.push(`order_id ${meta.order_id}`);
  }
  if (
    typeof meta.reference_number === 'string' &&
    REFERENCE_NUMBER_PATTERN.test(meta.reference_number)
  ) {
    parts.push(`reference_number ${meta.reference_number}`);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

function getSafeCreditBalanceMeta(body: unknown): string | null {
  const meta = readErrorField(body, 'meta');
  const source = isRecord(meta)
    ? meta
    : isRecord(body) && isRecord(body.error)
      ? body.error
      : isRecord(body)
        ? body
        : null;
  if (!source) return null;

  const parts: string[] = [];
  for (const field of CREDIT_META_FIELDS) {
    const value = source[field];
    if (typeof value === 'number' && Number.isFinite(value)) {
      parts.push(`${field} ${Object.is(value, -0) ? 0 : value}`);
    }
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

function getInvalidFields(body: unknown): string[] {
  const issues = readErrorField(body, 'issues');
  if (!Array.isArray(issues)) return [];

  const fields = new Set<string>();
  for (const issue of issues) {
    const field = isRecord(issue) ? getFieldPath(issue.path) : null;
    if (field) fields.add(field);
    if (fields.size === MAX_INVALID_FIELDS) break;
  }
  return [...fields];
}

function getFieldPath(path: unknown): string | null {
  if (!Array.isArray(path) || path.length === 0) return null;

  const segments = path.map(segment =>
    (typeof segment === 'string' && FIELD_NAME_PATTERN.test(segment)) ||
    (typeof segment === 'number' && Number.isInteger(segment) && segment >= 0)
      ? String(segment)
      : null
  );
  return segments.every(segment => segment !== null) ? segments.join('.') : null;
}


function tryParseJson(text: string): unknown {
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
