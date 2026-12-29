import type { ShowRow } from './data';

export function estimatedTotal(row: Pick<ShowRow, 'price' | 'cinemaFee' | 'cinemaFeeIncluded'>) {
  if (row.price == null || row.price <= 0 || row.cinemaFee < 0) return null;
  return Math.round((row.price + (row.cinemaFeeIncluded ? 0 : row.cinemaFee)) * 100) / 100;
}
