import type { ShowRow } from './data';
import { seatLevel } from './seat';

export const SORT_LABEL = { time: '時間', price: '票價', remain: '餘座' } as const;
export type SortKey = keyof typeof SORT_LABEL;
export type SortRule = { key: SortKey; dir: 'asc' | 'desc' };
export const DEFAULT_SORT: SortRule = { key: 'time', dir: 'asc' };
export const PERIODS = {
  all: '全部', morning: '早場', afternoon: '下午', evening: '晚上', late: '深夜', custom: '自訂',
} as const;
export type Period = keyof typeof PERIODS;
export interface TimeFilter { period: Period; from: string; to: string; seatsOnly: boolean }
export const DEFAULT_TIME: TimeFilter = { period: 'all', from: '18:00', to: '22:00', seatsOnly: false };

export function matchesTime(row: ShowRow, filter: TimeFilter) {
  const { period, from, to, seatsOnly } = filter;
  if (seatsOnly) {
    const level = seatLevel(row.remainRate, row.soldOut);
    if (!level || level === 'soldout') return false;
  }
  const time = row.time;
  switch (period) {
    case 'morning': return time >= '06:00' && time < '12:00';
    case 'afternoon': return time >= '12:00' && time < '18:00';
    case 'evening': return time >= '18:00' && time < '22:00';
    case 'late': return time >= '22:00' || time < '06:00';
    case 'custom': return from && to && from > to
      ? time >= from || time <= to
      : (!from || time >= from) && (!to || time <= to);
    default: return true;
  }
}

export function compareShows(a: ShowRow, b: ShowRow, { key, dir }: SortRule) {
  const order = dir === 'asc' ? 1 : -1;
  const chronological = a.startAt.localeCompare(b.startAt);
  if (key === 'time') return order * chronological;
  const value = (r: ShowRow) => key === 'price' ? r.price : r.soldOut ? 0 : r.remainRate;
  const x = value(a), y = value(b);
  // 不論升降序，未知數值一律排最後。
  if (x == null || y == null) return Number(x == null) - Number(y == null) || chronological;
  return order * (x - y) || chronological;
}

export function estimatedTotal(row: Pick<ShowRow, 'price' | 'cinemaFee' | 'cinemaFeeIncluded'>) {
  if (row.price == null || row.price <= 0 || row.cinemaFee < 0) return null;
  return Math.round((row.price + (row.cinemaFeeIncluded ? 0 : row.cinemaFee)) * 100) / 100;
}
