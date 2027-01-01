import type { Facets, ShowRow } from './data';
import { paymentFilterKeys } from './cinema-payments';

/** 構建時產生選項、瀏覽時按日重算，兩處共用同一套計數規則。 */
export function countShowFacets(rows: ShowRow[], regions: string[] = []) {
  const counts = {
    sources: new Map<string, number>(),
    versions: new Map<string, number>(),
    languages: new Map<string, number>(),
    regions: new Map<string, number>(),
    districts: new Map<string, number>(),
    payments: new Map<string, number>(),
  };
  function add(key: keyof Facets, value: string | null) {
    if (!value) return;
    const map = counts[key];
    map.set(value, (map.get(value) ?? 0) + 1);
  }

  for (const row of rows) {
    add('sources', row.source);
    add('versions', row.versionKey);
    add('languages', row.languageLabel);
    add('regions', row.region);
    if (!regions.length || (row.region && regions.includes(row.region))) {
      add('districts', row.district);
    }
    if (row.cinemaPaymentsVerified) {
      for (const payment of paymentFilterKeys(row.cinemaPayments)) add('payments', payment);
    }
  }
  return counts;
}

export function dayFacets(rows: ShowRow[], options: Facets, selected: Record<keyof Facets, string[]>) {
  const counts = countShowFacets(rows, selected.regions);
  const result = { ...options };
  for (const key of Object.keys(options) as (keyof Facets)[]) {
    // 換日後保留已勾選的零場選項，方便直接取消，其他選項沿用原標籤與次序。
    result[key] = options[key]
      .filter(({ value }) => counts[key].has(value) || selected[key].includes(value))
      .map((option) => ({ ...option, count: counts[key].get(option.value) ?? 0 }));
  }
  return result;
}
