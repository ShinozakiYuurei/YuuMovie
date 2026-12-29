'use client';

import { useMemo } from 'react';
import { fromCompact } from '@/lib/compact';
import { isLiveShow } from '@/lib/live';
import { useLiveNow } from '@/lib/use-live-now';
import { ShowtimeExplorer } from './ShowtimeExplorer';
import type { CompactRows } from '@/lib/compact';
import type { Facets } from '@/lib/data';

/**
 * 電影詳情頁的「場次及購票」區塊（客戶端）
 *
 * ===== 為什麼要這一層（2026-09-22）=====
 *
 * 用戶回報：「電影到時間上映後，你不會剔除場次」。
 *
 * 本站是 SSG（output: 'export'），HTML 在構建那一刻定稿。lib/data.ts 的
 * load() 會按當前時間過濾，但那是**構建時間**；定時重建每 3 小時一次，
 * 期間開映的場次會一直留在頁面上（實測 22:19 仍顯示當天 20:50 的場次）。
 *
 * 真正的實時剔除由 ShowtimeExplorer 做（它拿得到完整數據）。
 * 本組件用同一個 now 判斷空狀態並傳給列表，避免兩處結果不一致。
 *
 * ===== 為什麼連 section 一起搬過來 =====
 *
 * 區塊帶著 id="versions"（MovieIntro 的「場次」按鈕指過來）。
 * 若把 section 留在服務端、只搬內部內容，那麼「所有場次都已開映」時
 * 會留下一個**空的 section**：用戶點「場次」跳到一片空白，比沒跳更困惑。
 * 一起搬過來後，空的情況由本組件自己渲染「暫無場次資料」，
 * 錨點永遠有落點。
 *
 * ===== hydration 安全 =====
 *
 * useLiveNow() 首次回傳 null → 全部保留 → 與構建產物逐字一致，
 * 不會有 hydration mismatch；掛載後才寫入真實時間。見 lib/use-live-now.ts。
 */
export function MovieShowtimes({
  compact,
  facets,
  slug,
}: {
  compact: CompactRows;
  facets: Facets;
  slug: string;
}) {
  const now = useLiveNow();

  /**
   * 未開映場次數（與列表用同一份規則與同一個 now）
   *
   * 這裡只做「解壓 + 過濾 + 取長度」，不解壓成完整 ShowRow[] 之外的東西 ——
   * 列表由 ShowtimeExplorer 內部自行解壓（它需要那些欄位）。
   * 代價是解壓兩次（純數組映射，微秒級），換來標題與列表的數字絕對一致。
   */
  const liveCount = useMemo(
    () => fromCompact(compact).filter((r) => isLiveShow(r.startAt, now)).length,
    [compact, now]
  );

  return (
    <section
      id="versions"
      className="mt-6 sm:mt-8"
      style={{ scrollMarginTop: 'calc(var(--hkm-header-h) + 1rem)' }}
    >
      <div className="mb-2">
        <h2 className="hkm-section-title">場次及購票</h2>
      </div>

      {liveCount === 0 ? (
        // 全部場次都已開映（原先這裡會是「共 0 場」＋空列表，看不出發生了什麼）
        <p className="hkm-panel rounded-2xl py-16 text-center text-base text-fg-soft">
          暫無場次資料
        </p>
      ) : (
        <>
          <ShowtimeExplorer compact={compact} facets={facets} now={now} slug={slug} />

          <p className="mt-3 text-[11px] text-fg-dim">
            選擇場次後，按下購票按鈕即可在新視窗開啟院線官方購票頁面。場次及票價以院線官方公佈為準。
          </p>
        </>
      )}
    </section>
  );
}
