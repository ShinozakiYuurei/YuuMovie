import Link from 'next/link';
import { PosterImage } from './PosterImage';
import { RelativeDayLabel } from './RelativeDayLabel';
import type { MovieGroup } from '@/lib/data';
import { formatDurationShort } from '@/lib/format';
import { computeCardRating, ratingTitle } from '@/lib/rating';
import { Film } from 'lucide-react';

/**
 * 电影卡片（合并版本）
 *
 * 海报区域：
 *   只有海报本身，不叠任何角标
 *   （分级角标、版本数角标、底部版本 tag 与语言标签均已移除：用户偏好更干净的卡片）
 *
 * 文字区域（2026-09-21 精简）：
 *   标题（中文，单行截断）
 *   上映中：时长 · 起价
 *   待映：相对天数 + 上映日期
 *   右侧：评分（纯黄数字，不加底色）
 *
 * ★ 2026-09-21 用户要求去掉的四个元素及理由：
 *   1. 格式标签（IMAX / 4DX / 原版…）—— 卡片上最占位、却最不影响
 *      「要不要看这部片」决策的信息。需要时详情页有完整版本列表。
 *   2. 场次数量 —— 与时长、票价混在一行里，三个数字并列反而都不突出。
 *   3. 评分来源小字（綜合 / IMDb / 豆瓣）—— 见下方说明。
 *   4. 影厅／语言标签同理（原先也不在卡片上）。
 *
 * ★ 评分徽章只保留分数，不显示来源小字：
 *   原先是两行徽章（数值 + 來源小字）+ 按来源变化的三套配色（紫/琥珀/绿）。
 *   但卡片上用户只需要知道「这片分高不高」，不需要知道分从哪来 ——
 *   来源与算法是 hover 才需要的信息，放在 tooltip 里即可。
 *   评分保留纯黄强调色，但不加胶囊底色，让它融入信息行而非像状态标签。
 */
export function MovieGroupCard({
  group,
  priority = false,
  home = false,
}: {
  group: MovieGroup;
  /**
   * 首屏可见的卡片传 true：海报立即加载并提高抓取优先级。
   *
   * ★ 为什么需要（2026-09-19 实测）：线上首页 16 张海报**全部**是
   *   loading="lazy"（0 张 eager），包括首屏第一行。lazy 要等浏览器
   *   完成布局、判定接近视口后才发请求，对首屏图等于凭空多一轮串行等待，
   *   直接推后 LCP。详见 components/PosterImage.tsx 的注释。
   *
   *   默认 false，由调用方按「是否首屏」显式开启 —— 避免全部卡片
   *   都抢带宽，反而拖慢真正的 LCP 元素。
   */
  priority?: boolean;
  home?: boolean;
}) {
  const Card = home ? 'a' : Link;
  const m = group.primary;
  // ★ 海报用 group.displayPoster 而不是 primary.poster：
  //   primary 按「原版优先 + 场次最多」选，与海报清晰度无关，
  //   而 MCL 只提供 290×390、其他院线给 800×1125（见 pickDisplayPoster）。
  //   兜底回 primary.poster：极端情况下（没跑过抓图）两者相同，不会白图。
  const poster = group.displayPoster || m.poster;
  // 评分：两边都有取平均，只有一边用那一边，都没有则整块不渲染
  const rating = group.status === 'showing' ? computeCardRating(group.enrich) : null;

  return (
    <Card
      data-home-film={home ? group.slug : undefined}
      href={`/movie/${group.slug}/`}
      className="hkm-glass hkm-poster-card group flex h-full flex-col overflow-hidden rounded-2xl"
    >
      <div data-film-poster={home && poster ? group.slug : undefined} className="relative aspect-[2/3] w-full overflow-hidden bg-[var(--hkm-poster-frame)]">
        {poster ? (
          <PosterImage
            src={poster}
            preview={group.displayPreview}
            accent={group.displayAccent}
            alt={group.displayName}
            sizes="(max-width: 640px) calc(50vw - 23px), (max-width: 768px) calc(33vw - 20px), (max-width: 1152px) calc(25vw - 19px), 270px"
            variants={home ? group.displayVariants : undefined}
            priority={priority}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 bg-veil text-fg-dim">
            {/* 无海报时的空状态（2026-09-29 优化）
             * 为什么需要图标 + 文字：
             *   原先只有纯文字"無海報"，视觉反馈不够明确。
             *   加上 Film 图标后，用户一眼就能看出这是"缺少海报"的状态。
             *   图标使用 text-fg-dim（#90909A），对比度 4.67:1（过 AA）。
             * 为什么用 Film 图标而不是 ImageIcon：
             *   Film 更贴合"电影海报"的语义，ImageIcon 太通用。
             *   lucide-react 已在项目中引入，无额外依赖。 */}
            <Film className="h-10 w-10 opacity-40" aria-hidden="true" />
            <span className="text-xs">暫無海報</span>
          </div>
        )}

      </div>

      <div className="hkm-poster-card__info flex flex-1 flex-col">
        {group.displayPreview && (
          <div aria-hidden className="hkm-card-reflection" style={{ backgroundImage: 'url(' + group.displayPreview + ')' }} />
        )}
        <h3 className="hkm-card-title" title={group.displayName}>
          {group.displayName}
        </h3>

        <div className="hkm-card-bottom">
          {group.status === 'upcoming' && group.displayOpeningDate ? (
            <p className="hkm-card-meta">
              <RelativeDayLabel date={group.displayOpeningDate} />上映 · {group.displayOpeningDate}
            </p>
          ) : (
            <p className="hkm-card-meta">
              <span>{group.displayDuration ? formatDurationShort(group.displayDuration) : '—'}</span>
              {group.minPrice != null && (
                <>
                  <span className="hkm-card-dot" aria-hidden>·</span>
                  <span>${group.minPrice} 起</span>
                </>
              )}
            </p>
          )}

          {rating && (
            <span className="hkm-card-score" title={ratingTitle(rating)}>
              {rating.value.toFixed(1)}
            </span>
          )}
        </div>
      </div>
    </Card>
  );
}
