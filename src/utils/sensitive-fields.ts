import { hasEnumerableObjectPrototypeKeys } from './is-record.js';

export type SanitizeSensitiveFieldsOptions = {
  /** create_order keeps top-level checkout_link when payment is still due: it is how the buyer pays. */
  keepCheckoutLink?: boolean;
  /** list_pending_swaps omits swap payment_url (and case/delimiter variants) at any depth. */
  stripPaymentUrl?: boolean;
};

const MAX_KEY_CACHE_SIZE = 2048;
const ANCESTOR_SET_PROMOTION_THRESHOLD = 32;

const KEY_SAFE = 0;
const KEY_SENSITIVE = 1;
const KEY_CHECKOUT_LINK = 2;
const KEY_PAYMENT_URL = 3;
type KeyClassification =
  | typeof KEY_SAFE
  | typeof KEY_SENSITIVE
  | typeof KEY_CHECKOUT_LINK
  | typeof KEY_PAYMENT_URL;

const keyClassificationCache = new Map<string, KeyClassification>();

const PRESERVED_NON_SENSITIVE_KEYS = new Set(['customer_retention_strategy']);

const exactSensitiveKeys = new Set([
  'checkout_link',
  'checkout_url',
  'checkout_session',
  'checkout_session_id',
  'payment_link',
  'payment_token',
  'metadata',
  'posthog_distinct_id',
  'charge_id',
  'charge_url',
  'receipt_url',
  'receipt_link',
  'card_last4',
  'card_last_4',
  'bank_account',
  'iban',
  'routing_number',
  'ssn',
  'tax_id',
  'vat_id',
  'billing_address',
  'access_token',
  'refresh_token',
  'api_key',
  'password',
]);

const sensitiveSubstrings = [
  'secret',
  'stripe',
  'payment_intent',
  'setup_intent',
  'payment_method',
];

const sensitiveTokenPatterns = [
  /(^|_)customers?\d*(_|$)/,
  /(^|_)invoices?\d*(_|$)/,
  /(^|_)emails?\d*(_|$)/,
  /(^|_)e_mails?\d*(_|$)/,
  /(^|_)passwords?(_|$)/,
  /(^|_)api_keys?(_|$)/,
  /(^|_)access_tokens?(_|$)/,
  /(^|_)refresh_tokens?(_|$)/,
  /(^|_)payment_tokens?(_|$)/,
];

/**
 * paymentIntentId, PaymentIntentID, payment-intent-id and payment.intent/id all become payment_intent_id.
 * Acronym plurals such as EMAILs, userEMAILs, SECRETs, INVOICEs, CUSTOMERs, and STRIPEs stay intact.
 */
export function toSnakeCase(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/(?<![A-Z])([A-Z]+)([A-Z](?:[a-rt-z]|s(?=[a-z])))/g, '$1_$2')
    .replace(/[\s.\-/:]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function classifyAndCacheKey(key: string): KeyClassification {
  if (key === '__proto__') return KEY_SENSITIVE;

  const normalized = toSnakeCase(key);
  let classification: KeyClassification;
  if (normalized === 'checkout_link') {
    classification = KEY_CHECKOUT_LINK;
  } else if (normalized === 'payment_url') {
    classification = KEY_PAYMENT_URL;
  } else if (PRESERVED_NON_SENSITIVE_KEYS.has(normalized)) {
    classification = KEY_SAFE;
  } else if (
    exactSensitiveKeys.has(normalized) ||
    sensitiveSubstrings.some(substring => normalized.includes(substring)) ||
    sensitiveTokenPatterns.some(pattern => pattern.test(normalized))
  ) {
    classification = KEY_SENSITIVE;
  } else {
    classification = KEY_SAFE;
  }

  if (keyClassificationCache.size >= MAX_KEY_CACHE_SIZE) {
    const oldestKey = keyClassificationCache.keys().next().value;
    if (oldestKey !== undefined) {
      keyClassificationCache.delete(oldestKey);
    }
  }
  keyClassificationCache.set(key, classification);

  return classification;
}

export function sanitizeSensitiveFields(
  data: unknown,
  options: SanitizeSensitiveFieldsOptions = {}
): unknown {
  if (typeof data !== 'object' || data === null) return data;

  const checkHasOwn = hasEnumerableObjectPrototypeKeys();
  const stripPaymentUrl = options.stripPaymentUrl === true;
  if (options.keepCheckoutLink === true && !Array.isArray(data)) {
    const proto: unknown = Object.getPrototypeOf(data);
    if (proto !== Object.prototype && proto !== null) {
      return data;
    }

    const record = data as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    if (checkHasOwn) {
      const seenSet = new Set<object>([data]);
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        const c = keyClassificationCache.get(key);
        if (c !== KEY_SAFE) {
          const resolved = c !== undefined ? c : classifyAndCacheKey(key);
          if (resolved === KEY_SENSITIVE || (resolved === KEY_PAYMENT_URL && stripPaymentUrl)) {
            continue;
          }
        }
        const value = record[key];
        sanitized[key] =
          typeof value === 'object' && value !== null
            ? sanitizeNodeSlow(value, seenSet, true, stripPaymentUrl)
            : value;
      }
      return sanitized;
    }

    const ancestors: object[] = [data];
    for (const key in record) {
      const c = keyClassificationCache.get(key);
      if (c !== KEY_SAFE) {
        const resolved = c !== undefined ? c : classifyAndCacheKey(key);
        if (resolved === KEY_SENSITIVE || (resolved === KEY_PAYMENT_URL && stripPaymentUrl)) {
          continue;
        }
      }
      const value = record[key];
      sanitized[key] =
        typeof value === 'object' && value !== null
          ? sanitizeNodeFast(value, ancestors, stripPaymentUrl)
          : value;
    }
    return sanitized;
  }

  if (checkHasOwn) {
    return sanitizeNodeSlow(data, new Set<object>(), true, stripPaymentUrl);
  }
  return sanitizeNodeFast(data, [], stripPaymentUrl);
}

function sanitizeNodeFast(data: object, ancestors: object[], stripPaymentUrl: boolean): unknown {
  if (Array.isArray(data)) {
    const depth = ancestors.length;
    for (let i = 0; i < depth; i += 1) {
      if (ancestors[i] === data) return undefined;
    }
    if (depth >= ANCESTOR_SET_PROMOTION_THRESHOLD) {
      return sanitizeNodeSlow(data, new Set(ancestors), false, stripPaymentUrl);
    }

    ancestors.push(data);
    const len = data.length;
    const result = new Array<unknown>(len);
    for (let i = 0; i < len; i += 1) {
      const item = data[i];
      result[i] =
        typeof item === 'object' && item !== null
          ? sanitizeNodeFast(item, ancestors, stripPaymentUrl)
          : item;
    }
    ancestors.pop();
    return result;
  }

  const proto: unknown = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) {
    return data;
  }

  const depth = ancestors.length;
  for (let i = 0; i < depth; i += 1) {
    if (ancestors[i] === data) return undefined;
  }
  if (depth >= ANCESTOR_SET_PROMOTION_THRESHOLD) {
    return sanitizeNodeSlow(data, new Set(ancestors), false, stripPaymentUrl);
  }

  ancestors.push(data);
  const record = data as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const key in record) {
    const c = keyClassificationCache.get(key);
    if (c !== KEY_SAFE) {
      const resolved = c !== undefined ? c : classifyAndCacheKey(key);
      if (resolved !== KEY_SAFE && (resolved !== KEY_PAYMENT_URL || stripPaymentUrl)) {
        continue;
      }
    }

    const value = record[key];
    sanitized[key] =
      typeof value === 'object' && value !== null
        ? sanitizeNodeFast(value, ancestors, stripPaymentUrl)
        : value;
  }
  ancestors.pop();
  return sanitized;
}

function sanitizeNodeSlow(
  data: object,
  seenSet: Set<object>,
  checkHasOwn: boolean,
  stripPaymentUrl: boolean
): unknown {
  if (Array.isArray(data)) {
    if (seenSet.has(data)) return undefined;
    seenSet.add(data);
    const len = data.length;
    const result = new Array<unknown>(len);
    for (let i = 0; i < len; i += 1) {
      const item = data[i];
      result[i] =
        typeof item === 'object' && item !== null
          ? sanitizeNodeSlow(item, seenSet, checkHasOwn, stripPaymentUrl)
          : item;
    }
    seenSet.delete(data);
    return result;
  }

  const proto: unknown = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) {
    return data;
  }

  if (seenSet.has(data)) {
    return undefined;
  }

  seenSet.add(data);
  const record = data as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const key in record) {
    if (checkHasOwn && !Object.hasOwn(record, key)) continue;
    const c = keyClassificationCache.get(key);
    if (c !== KEY_SAFE) {
      const resolved = c !== undefined ? c : classifyAndCacheKey(key);
      if (resolved !== KEY_SAFE && (resolved !== KEY_PAYMENT_URL || stripPaymentUrl)) {
        continue;
      }
    }

    const value = record[key];
    sanitized[key] =
      typeof value === 'object' && value !== null
        ? sanitizeNodeSlow(value, seenSet, checkHasOwn, stripPaymentUrl)
        : value;
  }
  seenSet.delete(data);
  return sanitized;
}
