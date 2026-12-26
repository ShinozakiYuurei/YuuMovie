import type { Metadata } from 'next';
import { getShowingGroups } from '@/lib/data';
import { MovieGroupCard } from '@/components/MovieGroupCard';
import { socialCard } from '@/lib/og';

// 靜態匯出：以構建時的未開映場次計算上映清單。

export const metadata: Metadata = {
  title: '全部上映中電影',
  description: '香港現正上映電影完整清單，含各格式版本（IMAX / 4DX / 菲林 / 特典場）與場次。',
  ...socialCard({
    key: 'showing',
    title: '全部上映中電影',
    description: '香港現正上映電影完整清單，含各格式版本（IMAX / 4DX / 菲林 / 特典場）與場次。',
  }),
};

/**
 * 全部上映中電影（不分页、不截断）
 *
 * 为什么单独一页：首页为压 2C2G 的 TTFB 只渲染前 60 组
 * （见 app/page.tsx），但热映片里有一批「单日一两场」的长尾
 * （艺术影院 / 影展场 / 重映特典場），它们在首页拿不到位置，
 * 只按场次排序就沉到 100 名开外，用户会觉得「这部电影不见了」。
 * 例：《M》(GFF)、《忽男忽女・後篇》这类 1–2 场的条目。
 *
 * 本页渲染全部组（当前 ~170 组），是静态导出，nginx 直接发文件，
 * 不影响首页首屏。
 */
export default function ShowingAllPage() {
  const groups = getShowingGroups();
  const showCount = groups.reduce((total, group) => total + group.totalShows, 0);

  return (
    <>
      <section className="mb-6">
        <h1 className="hkm-page-title">全部上映中</h1>
        <p className="hkm-page-lead">
          共 {groups.length} 部電影，按場次多寡排列。藝術戲院、影展及特典放映即使只有一兩場，也會列出。
        </p>
        <p className="mt-1 text-xs text-fg-dim">
          上映清單內尚未開映的場次：{showCount} 場。統計時間見頁尾。
        </p>
      </section>

      <div className="hkm-stagger grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
        {groups.map((g, i) => (
          <div
            key={g.key}
            style={{ '--i': Math.min(i, 30) } as React.CSSProperties}
            className="h-full"
          >
            {/*
             * 首屏优先级：只给第一行（5 张）开 priority。
             * 网格是 lg:grid-cols-5，第一行即首屏可见区域。
             * 这里可能有上百张卡片，绝不能全开 —— 详见 PosterImage.tsx 注释。
             */}
            <MovieGroupCard group={g} priority={i < 5} />
          </div>
        ))}
      </div>

      {groups.length === 0 && <p className="py-20 text-center text-fg-dim">暫無上映資料</p>}
    </>
  );
}
