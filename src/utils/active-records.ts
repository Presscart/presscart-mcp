import { isPlainObject, isRecord } from './is-record.js';

function isActiveRecord(item: unknown): boolean {
  if (!isRecord(item)) return true;
  return item.deleted_at === null || item.deleted_at === undefined;
}

export function filterActiveCatalogRecords(response: unknown): unknown {
  if (Array.isArray(response)) {
    const activeRecords = response.filter(isActiveRecord);
    return activeRecords.length === response.length ? response : activeRecords;
  }

  if (
    !isPlainObject(response) ||
    !Object.hasOwn(response, 'records') ||
    !Array.isArray(response.records)
  ) {
    return response;
  }

  const activeRecords = response.records.filter(isActiveRecord);
  if (activeRecords.length === response.records.length) {
    return response;
  }

  const filtered: Record<string, unknown> = {};
  for (const key of Object.keys(response)) {
    if (!Object.hasOwn(response, key) || key === '__proto__') continue;
    filtered[key] = response[key];
  }
  filtered.records = activeRecords;

  return filtered;
}
