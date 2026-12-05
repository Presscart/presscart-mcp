import { hasEnumerableObjectPrototypeKeys, isPlainObject, isRecord } from './is-record.js';

const MAX_FORMATTER_CACHE_SIZE = 128;
const ANCESTOR_SET_PROMOTION_THRESHOLD = 32;
const DECIMAL_STRING_PATTERN = /^-?\d+(?:\.\d+)?$/;

type CachedCurrencyFormatter = {
  formatter: Intl.NumberFormat;
  /** Non-null when `en-US` formats non-negative integers as `${twoDecimalPrefix}${groupedInt}.00`. */
  twoDecimalPrefix: string | null;
};

const currencyFormatterCache = new Map<string, CachedCurrencyFormatter | null>();

export function normalizePriceFields(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data;
  return normalizePriceFieldsInner(data, [], null, hasEnumerableObjectPrototypeKeys());
}

function enterAncestor(
  node: object,
  ancestors: object[],
  seenSet: Set<object> | null
): Set<object> | null | undefined {
  if (seenSet !== null) {
    if (seenSet.has(node)) return undefined;
  } else {
    for (let i = 0; i < ancestors.length; i += 1) {
      if (ancestors[i] === node) return undefined;
    }
  }

  const nextSet =
    seenSet === null && ancestors.length >= ANCESTOR_SET_PROMOTION_THRESHOLD
      ? new Set(ancestors)
      : seenSet;
  ancestors.push(node);
  if (nextSet !== null) nextSet.add(node);
  return nextSet;
}

function leaveAncestor(node: object, ancestors: object[], seenSet: Set<object> | null): void {
  ancestors.pop();
  if (seenSet !== null) seenSet.delete(node);
}

function normalizePriceFieldsInner(
  data: object,
  ancestors: object[],
  seenSet: Set<object> | null,
  checkHasOwn: boolean
): unknown {
  if (Array.isArray(data)) {
    const nextSet = enterAncestor(data, ancestors, seenSet);
    if (nextSet === undefined) return undefined;

    const len = data.length;
    const result = new Array<unknown>(len);
    for (let i = 0; i < len; i += 1) {
      const item = data[i];
      result[i] =
        typeof item === 'object' && item !== null
          ? normalizePriceFieldsInner(item, ancestors, nextSet, checkHasOwn)
          : item;
    }

    leaveAncestor(data, ancestors, nextSet);
    return result;
  }

  const proto: unknown = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return data;

  const nextSet = enterAncestor(data, ancestors, seenSet);
  if (nextSet === undefined) return undefined;

  const record = data as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  let derivedDefaultPrice: Record<string, unknown> | undefined;

  for (const key in record) {
    if (checkHasOwn && !Object.hasOwn(record, key)) continue;
    if (key === '__proto__') continue;

    const value = record[key];
    if (key === 'prices' && Array.isArray(value)) {
      const prices = normalizePrices(value, ancestors, nextSet, checkHasOwn);
      normalized[key] = prices;
      if (Array.isArray(prices)) {
        for (let i = 0; i < prices.length; i += 1) {
          const item = prices[i];
          if (isDefaultPrice(item)) {
            derivedDefaultPrice = item;
            break;
          }
        }
      }
      continue;
    }

    normalized[key] =
      typeof value === 'object' && value !== null
        ? normalizePriceFieldsInner(value, ancestors, nextSet, checkHasOwn)
        : value;
  }

  if (
    derivedDefaultPrice !== undefined &&
    !(Object.hasOwn(record, 'default_price') && record.default_price !== undefined)
  ) {
    normalized.default_price = derivedDefaultPrice;
  }

  leaveAncestor(data, ancestors, nextSet);
  return normalized;
}

function normalizePrices(
  values: unknown[],
  ancestors: object[],
  seenSet: Set<object> | null,
  checkHasOwn: boolean
): unknown {
  const nextSet = enterAncestor(values, ancestors, seenSet);
  if (nextSet === undefined) return undefined;

  const len = values.length;
  const prices = new Array<unknown>(len);
  let allFreshPlain = true;
  let proIndex = -1;
  let basicIndex = -1;
  let firstPlainIndex = -1;

  for (let i = 0; i < len; i += 1) {
    const raw = values[i];
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const proto: unknown = Object.getPrototypeOf(raw);
      if (proto === Object.prototype || proto === null) {
        const normalized = normalizePriceObject(
          raw as Record<string, unknown>,
          ancestors,
          nextSet,
          checkHasOwn
        );
        prices[i] = normalized;
        if (normalized !== undefined) {
          if (firstPlainIndex === -1) firstPlainIndex = i;
          const tier = normalized.pricing_tier;
          if (proIndex === -1 && tier === 'pro') {
            proIndex = i;
          } else if (basicIndex === -1 && tier === 'basic') {
            basicIndex = i;
          }
        } else {
          allFreshPlain = false;
        }
        continue;
      }

      prices[i] = raw;
      allFreshPlain = false;
      const tier = (raw as Record<string, unknown>).pricing_tier;
      if (proIndex === -1 && tier === 'pro') {
        proIndex = i;
      } else if (basicIndex === -1 && tier === 'basic') {
        basicIndex = i;
      }
      continue;
    }

    prices[i] = raw;
    allFreshPlain = false;
  }

  const defaultIndex =
    proIndex !== -1 ? proIndex : basicIndex !== -1 ? basicIndex : firstPlainIndex;

  if (defaultIndex !== -1) {
    if (allFreshPlain) {
      for (let i = 0; i < len; i += 1) {
        (prices[i] as Record<string, unknown>).is_default_price = i === defaultIndex;
      }
    } else {
      for (let i = 0; i < len; i += 1) {
        const price = prices[i];
        if (isPlainObject(price)) {
          price.is_default_price = i === defaultIndex;
        }
      }
    }

    if (defaultIndex > 0) {
      const defaultItem = prices[defaultIndex];
      for (let i = defaultIndex; i > 0; i -= 1) {
        prices[i] = prices[i - 1];
      }
      prices[0] = defaultItem;
    }
  }

  leaveAncestor(values, ancestors, nextSet);
  return prices;
}

function normalizePriceObject(
  value: Record<string, unknown>,
  ancestors: object[],
  seenSet: Set<object> | null,
  checkHasOwn: boolean
): Record<string, unknown> | undefined {
  const nextSet = enterAncestor(value, ancestors, seenSet);
  if (nextSet === undefined) return undefined;

  const parsedUnitAmount = parseFiniteUnitAmount(value.unit_amount);
  const currency = value.currency;
  const currencyCode = normalizeCurrencyCode(currency);

  const result: Record<string, unknown> = {};
  for (const key in value) {
    if (checkHasOwn && !Object.hasOwn(value, key)) continue;
    if (key === '__proto__' || key === 'currency') continue;
    if (
      parsedUnitAmount !== null &&
      (key === 'unit_amount' || key === 'price' || key === 'display_price')
    ) {
      continue;
    }
    const entryValue = value[key];
    result[key] =
      typeof entryValue === 'object' && entryValue !== null
        ? normalizePriceFieldsInner(entryValue, ancestors, nextSet, checkHasOwn)
        : entryValue;
  }

  if (parsedUnitAmount !== null) {
    const cleanAmount = parsedUnitAmount === 0 ? 0 : parsedUnitAmount;
    result.price = cleanAmount;
    result.display_price = formatDisplayPrice(cleanAmount, currencyCode);
  }

  if (currency !== undefined) {
    if (typeof currency === 'string') {
      result.currency = currencyCode;
    } else {
      result.currency =
        typeof currency === 'object' && currency !== null
          ? normalizePriceFieldsInner(currency, ancestors, nextSet, checkHasOwn)
          : currency;
    }
  }

  leaveAncestor(value, ancestors, nextSet);
  return result;
}

function parseFiniteUnitAmount(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!DECIMAL_STRING_PATTERN.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function normalizeCurrencyCode(currency: unknown): string {
  if (typeof currency !== 'string') return 'USD';
  if (currency === 'usd' || currency === 'USD') return 'USD';
  if (currency === 'eur' || currency === 'EUR') return 'EUR';
  if (currency === 'gbp' || currency === 'GBP') return 'GBP';
  const trimmed = currency.trim();
  return trimmed.length > 0 ? trimmed.toUpperCase() : 'USD';
}

function isDefaultPrice(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.is_default_price === true;
}

function getCurrencyFormatter(currencyCode: string): CachedCurrencyFormatter | null {
  const cached = currencyFormatterCache.get(currencyCode);
  if (cached !== undefined) {
    return cached;
  }

  let entry: CachedCurrencyFormatter | null;
  try {
    const formatter = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currencyCode,
    });
    const opts = formatter.resolvedOptions();
    const sampleZero = formatter.format(0);
    let twoDecimalPrefix: string | null = null;
    if (
      opts.minimumFractionDigits === 2 &&
      opts.maximumFractionDigits === 2 &&
      sampleZero.endsWith('0.00')
    ) {
      const prefix = sampleZero.slice(0, -4);
      if (formatter.format(1234) === `${prefix}1,234.00`) {
        twoDecimalPrefix = prefix;
      }
    }
    entry = { formatter, twoDecimalPrefix };
  } catch {
    entry = null;
  }

  if (currencyFormatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = currencyFormatterCache.keys().next().value;
    if (oldestKey !== undefined) {
      currencyFormatterCache.delete(oldestKey);
    }
  }
  currencyFormatterCache.set(currencyCode, entry);

  return entry;
}

function formatDisplayPrice(price: number, currencyCode: string): string {
  const entry = getCurrencyFormatter(currencyCode);
  if (entry === null) return `${price} ${currencyCode}`;

  const prefix = entry.twoDecimalPrefix;
  if (prefix !== null && price >= 0 && price < 1_000_000_000_000 && Number.isInteger(price)) {
    if (price < 1_000) {
      return `${prefix}${price}.00`;
    }
    if (price < 1_000_000) {
      const thousands = (price / 1_000) | 0;
      const rem = price - thousands * 1_000;
      const remStr = rem < 10 ? `00${rem}` : rem < 100 ? `0${rem}` : `${rem}`;
      return `${prefix}${thousands},${remStr}.00`;
    }
    const str = String(price);
    let i = str.length - 3;
    let grouped = str.slice(i);
    while (i > 0) {
      const start = i > 3 ? i - 3 : 0;
      grouped = `${str.slice(start, i)},${grouped}`;
      i = start;
    }
    return `${prefix}${grouped}.00`;
  }

  return entry.formatter.format(price);
}
