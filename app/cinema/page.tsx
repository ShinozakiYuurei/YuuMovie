import type { Metadata } from 'next';
import { getCinemaFacets, getCinemaRows } from '@/lib/data';
import { CinemaExplorer } from '@/components/CinemaExplorer';
import { socialCard } from '@/lib/og';

// 靜態匯出時，列表摘要與篩選選項共用同一份規格統計。

export const metadata: Metadata = {
  title: '戲院一覽',
  description: '香港各院線戲院地址、地圖、影廳規格（IMAX / 4DX / 全景聲…）及場次資訊。',
  ...socialCard({
    key: 'cinema',
    title: '戲院一覽',
    description: '香港各院線戲院地址、地圖、影廳規格（IMAX / 4DX / 全景聲…）及場次資訊。',
  }),
};

export default function CinemaListPage() {
  const rows = getCinemaRows();
  const facets = getCinemaFacets(rows);
  const specCount = (key: string) => facets.specs.find((s) => s.value === key)?.count ?? 0;

  return (
    <>
      <section className="mb-6">
        <h1 className="hkm-page-title">戲院</h1>
        <p className="hkm-page-lead">
          共 {rows.length} 間戲院，分屬 {facets.sources.length} 條院線。
          其中 {specCount('imax')} 間設有 IMAX 影廳，{specCount('4dx')} 間設有 4DX 影廳。
        </p>
      </section>

      <CinemaExplorer rows={rows} facets={facets} />
    </>
  );
}
