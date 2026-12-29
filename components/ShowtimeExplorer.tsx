'use client';

import { useEffect, useMemo, useState } from 'react';
import { formatDate, formatDateShort, relativeDay, weekdayShort } from '@/lib/format';
import { seatLevel, SEAT_STYLE, SEAT_NONE_STYLE } from '@/lib/seat';
import { fromCompact } from '@/lib/compact';
import { isLiveShow } from '@/lib/live';
import { FeeLine } from './FeeLine';
import type { CompactRows } from '@/lib/compact';
import type { Facets, ShowRow } from '@/lib/data';
import { FilterDropdown } from './FilterDropdown';
import { CinemaMapDialog, preloadLeaflet } from './CinemaMapDialog';
import { CINEMA_COORD } from '@/lib/cinema-geo';

/**
 * 場次瀏覽器：分層式（篩選 → 日期 → 場次）+ 多選篩選 + 多鍵排序 + 餘座顏色標記
 *
 * ===== 分層結構（對標 hkmovie6）=====
 *
 *   第一層 篩選：院線 / 版本 / 地區 / 區域（同維度 OR、維度間 AND）
 *   第二層 日期：橫向日期條，**一次只看一天**（預設最早一天）
 *   第三層 場次：當日場次，按戲院分組，餘座以顏色標記
 *
 * 為什麼改成「一次一天」：
 *   1. 與 hkmovie6 一致 —— 用戶先確定「哪天有空」再看場次，
 *      而不是在一整面時間牆裡自己找日期分隔線；
 *   2. 只有選中那天的 DOM 被渲染。此前默認渲染 3 天、展開後全部 7 天，
 *      熱門片單頁 HTML 達 1.7MB（服務端渲染壓力 + 手機滾動卡頓）。
 *      現在無論多少天，DOM 恆定為「一天」，HTML 反而更小。
 *
 * ===== 为什么是客户端组件 =====
 *
 * 需求要求「同一维度可勾多个、按 OR 组合」，这是**交互式**筛选：
 * 静态 HTML 无法在点击后重新过滤（本站是 output: 'export' 静态导出，
 * 没有 Node 服务端可回请求）。
 *
 * 因此把场次展平为 ShowRow[] 交给本组件，用 JS 实时筛选/排序。
 * 数据在构建时就内联进 HTML，点击筛选不发任何请求 —— 比 hkmovie6 还快。
 *
 * ===== 颜色分档 =====
 * 分档阈值与色值均来自对 hkmovie6 的实测（见 lib/seat.ts 的详细说明）：
 *   绿 ≥50% 余座、橙 20–49%、红 <20%、深红满座
 */

type SortKey = 'time' | 'price' | 'remain';
type SortDir = 'asc' | 'desc';

interface SortRule {
  key: SortKey;
  dir: SortDir;
}

const SORT_LABEL: Record<SortKey, string> = {
  time: '時間',
  price: '票價',
  remain: '餘座',
};

/** 加入排序链时的默认方向：餘座希望「从多到少」，其余「从小到大」 */
const SORT_DEFAULT_DIR: Record<SortKey, SortDir> = {
  time: 'asc',
  price: 'asc',
  remain: 'desc',
};

const FILTER_LABELS = {
  sources: '所有院線',
  versions: '所有版本',
  languages: '所有語言',
  regions: '所有地區',
  districts: '所有區域',
  payments: '所有支付方式',
} as const;

type FilterDim = keyof typeof FILTER_LABELS;

/**
 * 分层标题：左侧一根强调色竖条 + 标题 + 右侧说明。
 *
 * 三层用同一套标题样式，视觉上形成「篩選 → 日期 → 場次」的层次，
 * 避免此前所有内容挤在一个面板里、分不出先看哪里。
 *
 * ★ 2026-09-19 去掉序号（原为「1 篩選 / 2 日期 / 3 場次」）：
 *   用户明确要求删除。序号属于解释性装饰 —— 三层本身已按顺序自上而下排列，
 *   竖条 + 标题已足够表达层次；数字反而多一层视觉噪音。
 */
function LayerHeader({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="flex items-center gap-2 text-base font-semibold tracking-tight text-fg">
        <span aria-hidden className="hkm-accent-bar" />
        {title}
      </h3>
      {hint && <span className="text-xs text-fg-muted">{hint}</span>}
      {children && <span className="ml-auto flex items-center gap-2">{children}</span>}
    </div>
  );
}

/** 有座標才顯示地圖按鈕（座標表見 lib/cinema-geo.ts） */
function hasCoord(id: string): boolean {
  return CINEMA_COORD[id] != null;
}

/** 多選下拉的实现在 ./FilterDropdown.tsx（場次頁與戲院頁共用同一份） */

/** 颜色图例（与 hkmovie6 的余座标记一致） */
function SeatLegend() {
  return (
    <div className="overflow-x-auto overscroll-x-contain">
      <div className="flex w-max min-w-full flex-nowrap items-center gap-x-2 whitespace-nowrap text-[11px] text-fg-soft sm:w-full sm:flex-wrap sm:gap-x-4 sm:text-xs">
        <span className="shrink-0 text-fg-muted">餘座：</span>
        {(['plenty', 'limited', 'few', 'soldout'] as const).map((level) => {
          const label = SEAT_STYLE[level].label;
          const compactLabel = level === 'soldout' ? label : label.replace(/^餘座/, '');

          return (
            <span key={level} className="flex shrink-0 items-center gap-1 sm:gap-1.5">
              {/* 图例用 .dot（饱和实色）：SEAT_STYLE.bg 现在是 12~16% 的淡彩底，
                  作为 12px 小方块会几乎看不见，起不到「色卡」的作用。 */}
              <span
                className="inline-block h-2.5 w-2.5 rounded-sm sm:h-3 sm:w-3"
                style={{ backgroundColor: SEAT_STYLE[level].dot }}
              />
              <span className="sm:hidden">{compactLabel}</span>
              <span className="hidden sm:inline">{label}</span>
            </span>
          );
        })}
      </div>
      {/* ★ 2026-09-21 用户要求删除右侧的阈值文字（綠 ≥50% ・ 橙 20–49% ・ 紅 <20%）：
          四个色卡 + 文字标签本身已经说明了分档含义，阈值数字是解释性噪音。 */}
    </div>
  );
}

/**
 * 单张场次卡片：底色由余座率决定
 *
 * ★ 2026-09-21 用户要求的三项修改：
 *   1. 去掉票价后面的「· 100%」（余座百分比）—— 色底已经表达了同一件事，
 *      而价格行只该回答「多少钱」。图例在筛选区下方，看一次就够。
 *   2. 时间 / 戏院 / 票价三行居中对齐。
 *   3. 去掉 `title` 属性 —— 鼠标长放会弹出一长串「9月21日（週一） · 00:35 ·
 *      旺角百老匯戲院 · 1院 · 原版 · $65 · 餘 100% · 共 260 座」，
 *      既遮挡相邻卡片，也与卡片上的信息重复。
 *
 *      无障碍信息改用 `aria-label`：屏幕阅读器照旧能念出完整场次，
 *      但它**不会**产生悬停小弹窗。
 *
 * ★ 2026-09-21 第二轮：中行由影厅名换成「影片版本·语言」（用户指定）。
 *   原先中行是 `houseName`（「1院」「House 1」）—— 对「选哪一场」
 *   几乎没有帮助；而「这场是 IMAX 还是原版、什么语言」才是关键信息。
 *   文案规则见 lib/versions.ts 的 formatVersionText。
 *   厅名仍然保留在 `aria-label` 里（无障碍需要完整的场次描述）。
 *
 * ★ 宽度由 `w-[104px] shrink-0` 改为 `w-full`：
 *   父容器换成自适应网格（见下方 grid-cols-[repeat(auto-fill,...)]）。
 *   原先固定 104px 在手机上会剩一段死白（3 张占 328px，容器 329px，
 *   第 4 张放不下就换行，行尾留空）—— 这正是用户说的「很别扭」。
 */
function ShowtimeCard({
  row,
  selected,
  onSelect,
}: {
  row: ShowRow;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const lv = seatLevel(row.remainRate, row.soldOut);
  const st = lv ? SEAT_STYLE[lv] : null;
  const pct = row.remainRate == null ? null : Math.round(row.remainRate * 100);
  const soldout = lv === 'soldout';

  // 仅供屏幕阅读器：完整场次信息（不产生悬停弹窗）
  const label = [
    formatDate(row.date),
    row.time,
    row.cinemaName,
    row.houseName,
    row.versionLabel,
    row.price != null ? `$${row.price}` : null,
    pct != null ? `餘 ${pct}%` : null,
    selected ? '已選取' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <button
      type="button"
      disabled={soldout}
      aria-pressed={selected}
      aria-label={label}
      onClick={() => onSelect(row.id)}
      className="hkm-show-card flex w-full flex-col items-center justify-center gap-1 rounded-xl border px-1.5 py-2 text-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      style={
        st
          ? { backgroundColor: st.bg, borderColor: st.border, color: st.text }
          : {
              backgroundColor: SEAT_NONE_STYLE.bg,
              borderColor: SEAT_NONE_STYLE.border,
              color: SEAT_NONE_STYLE.text,
            }
      }
    >
      <span className="tabular-nums text-base font-bold leading-tight">
        {soldout ? '滿座' : row.time}
      </span>
      <span className="w-full truncate text-xs leading-tight opacity-95">
        {row.versionText}
      </span>
      <span className="flex w-full items-baseline justify-center gap-1.5 whitespace-nowrap text-[11px] leading-tight opacity-90">
        <span className="tabular-nums font-semibold">${row.price ?? '—'}</span>
        <span className="opacity-60" aria-hidden>
          ·
        </span>
        <span className="tabular-nums">
          {soldout ? '滿座' : pct != null ? `餘 ${pct}%` : '餘座 —'}
        </span>
      </span>
    </button>
  );
}

export function ShowtimeExplorer({
  compact,
  facets,
  now,
  slug,
}: {
  compact: CompactRows;
  facets: Facets;
  slug: string;
  /**
   * 「當前時間」（epoch ms）；null = 尚未掛載（一律保留，保證 hydration 一致）
   *
   * ★ 為什麼由父層傳入而不是自己 useLiveNow()：
   *   父層用同一個時間判斷空狀態並傳給本組件，避免列表與空狀態短暫不同步。
   *   故由 components/MovieShowtimes.tsx 統一算一次往下傳。
   *
   *   原本寫成可選 props（不傳就自建一個 hook），但本組件唯一的調用方
   *   MovieShowtimes 一定會傳 —— 那個「兼容分支」永遠不會走到，
   *   卻會白跑一個每分鐘的定時器。改成必填，少一個定時器也少一層猜測。
   */
  now: number | null;
}) {
  /**
   * 緊湊字典 → 完整行（純數組映射），並**按當前時間剔除已開映場次**
   *
   * ★ 2026-09-22 修復用戶回報的 bug：「電影到時間上映後，場次不會被剔除」。
   *
   * 原因：本站是 SSG（output: 'export'），HTML 在構建那一刻定稿。
   * lib/data.ts 的 load() 確實會按當前時間過濾，但那是**構建時間**；
   * 定時重建每 3 小時才跑一次，期間開映的場次會一直留在頁面上
   * （實測：22:19 訪問時仍能看到當天 20:50 的場次）。
   *
   * 修法：數據本就已內聯進客戶端（compact），在這裡用瀏覽器的時鐘再過濾一次，
   * 並由 useLiveNow 每分鐘重算 —— 場次一過點就消失，不必等重建。
   *
   * now 為 null（尚未掛載）時 isLiveShow 一律保留，
   * 這樣首次渲染與構建產物逐字一致，不會有 hydration mismatch。
   * 詳見 lib/live.ts 與 lib/use-live-now.ts 的說明。
   */
  const rows = useMemo(
    () => fromCompact(compact).filter((r) => isLiveShow(r.startAt, now)),
    [compact, now]
  );

  /**
   * 目前開啟地圖彈層的戲院 id（null = 未開啟）
   *
   * ★ 用 id 而不是整間戲院物件：彈層只用到 name / address 兩個字串，
   *   而這兩個都能從 rows 裡現查（同一戲院全場次的值一樣）。
   *   存 id 還能在篩選導致 rows 變動時自然失效，不會殘留舊戲院。
   */
  const [mapCinemaId, setMapCinemaId] = useState<string | null>(null);

  const [sel, setSel] = useState<Record<FilterDim, string[]>>({
    sources: [],
    versions: [],
    languages: [],
    regions: [],
    districts: [],
    payments: [],
  });
  const [sortRules, setSortRules] = useState<SortRule[]>([{ key: 'time', dir: 'asc' }]);
  /** 用户点选的日期；null = 尚未选（跟随筛选结果的第一天） */
  const [pickedDate, setPickedDate] = useState<string | null>(null);
  /** 已選場次（點擊場次卡選取，確認欄再前往院線購票） */
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** 手機版篩選預設收合為一行，點擊展開（桌面版維持展開） */
  const [filtersOpen, setFiltersOpen] = useState(false);
  /** sessionStorage 還原完成前不寫回，避免蓋掉「返回恢復選擇」的紀錄 */
  const [hydrated, setHydrated] = useState(false);
  const storageKey = `hkm-showtime:${slug}`;

  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(storageKey);
      if (raw) {
        const saved = JSON.parse(raw) as {
          sel?: Partial<Record<FilterDim, string[]>>;
          sortRules?: SortRule[];
          pickedDate?: string | null;
          selectedId?: string | null;
        };
        if (saved.sel && typeof saved.sel === 'object') {
          setSel((cur) => ({
            sources: Array.isArray(saved.sel?.sources) ? saved.sel!.sources! : cur.sources,
            versions: Array.isArray(saved.sel?.versions) ? saved.sel!.versions! : cur.versions,
            languages: Array.isArray(saved.sel?.languages) ? saved.sel!.languages! : cur.languages,
            regions: Array.isArray(saved.sel?.regions) ? saved.sel!.regions! : cur.regions,
            districts: Array.isArray(saved.sel?.districts) ? saved.sel!.districts! : cur.districts,
            payments: Array.isArray(saved.sel?.payments) ? saved.sel!.payments! : cur.payments,
          }));
        }
        if (Array.isArray(saved.sortRules) && saved.sortRules.length > 0) {
          setSortRules(saved.sortRules);
        }
        if (typeof saved.pickedDate === 'string') setPickedDate(saved.pickedDate);
        if (typeof saved.selectedId === 'string') setSelectedId(saved.selectedId);
      }
    } catch {
      /* 私隱模式或損壞紀錄：忽略，回到預設 */
    }
    setHydrated(true);
  }, [storageKey]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      window.sessionStorage.setItem(
        storageKey,
        JSON.stringify({ sel, sortRules, pickedDate, selectedId })
      );
    } catch {
      /* 無法寫入時不影響操作 */
    }
  }, [hydrated, storageKey, sel, sortRules, pickedDate, selectedId]);

  const setDim = (dim: FilterDim) => (next: string[]) => {
    setSel((current) => {
      const updated = { ...current, [dim]: next };
      if (dim !== 'regions') return updated;

      const selectedRegions = new Set(next);
      const availableDistricts = new Set(
        rows
          .filter(
            (row) =>
              next.length === 0 ||
              (row.region != null && selectedRegions.has(row.region))
          )
          .map((row) => row.district)
          .filter((district): district is string => district != null && district !== '')
      );

      return {
        ...updated,
        districts: current.districts.filter((district) => availableDistricts.has(district)),
      };
    });
  };

  const districtOptions = useMemo(() => {
    const selectedRegions = new Set(sel.regions);
    const counts = new Map<string, number>();

    for (const row of rows) {
      if (
        selectedRegions.size > 0 &&
        (row.region == null || !selectedRegions.has(row.region))
      ) {
        continue;
      }
      if (row.district == null || row.district === '') continue;
      counts.set(row.district, (counts.get(row.district) ?? 0) + 1);
    }

    return facets.districts
      .filter((option) => counts.has(option.value))
      .map((option) => ({ ...option, count: counts.get(option.value)! }));
  }, [facets.districts, rows, sel.regions]);

  /** 多選篩選：同維度內 OR，維度間 AND */
  const filtered = useMemo(() => {
    const pass = (dim: FilterDim, v: string | null) => {
      const s = sel[dim];
      return s.length === 0 || (v != null && s.includes(v));
    };
    return rows.filter(
      (r) =>
        pass('sources', r.source) &&
        pass('versions', r.versionKey) &&
        pass('languages', r.languageLabel) &&
        pass('regions', r.region) &&
        pass('districts', r.district) &&
        // 支付方式：行上帶的是戲院支持的支付方式列表，
        // 選中任一即匹配（OR）；未選則全部保留
        (sel.payments.length === 0 ||
          r.cinemaPayments.some((p) => sel.payments.includes(p)))
    );
  }, [rows, sel]);

  /** 多键排序：按 sortRules 顺序逐级比较 */
  const sorted = useMemo(() => {
    const val = (r: ShowRow, k: SortKey): number | string => {
      if (k === 'time') return r.startAt;
      if (k === 'price') return r.price ?? Number.POSITIVE_INFINITY;
      return r.remainRate ?? -1;
    };
    const out = [...filtered];
    out.sort((a, b) => {
      for (const { key, dir } of sortRules) {
        const x = val(a, key);
        const y = val(b, key);
        let c = 0;
        if (typeof x === 'string' && typeof y === 'string') c = x.localeCompare(y);
        else c = (x as number) - (y as number);
        if (c !== 0) return dir === 'asc' ? c : -c;
      }
      return 0;
    });
    return out;
  }, [filtered, sortRules]);

  /** 第二层数据：日期 → 影院 → 场次（sorted 已按时间升序，故影院顺序即当日最早场次顺序） */
  const byDate = useMemo(() => {
    const m = new Map<string, Map<string, ShowRow[]>>();
    for (const r of sorted) {
      if (!m.has(r.date)) m.set(r.date, new Map());
      const byCinema = m.get(r.date)!;
      if (!byCinema.has(r.cinemaId)) byCinema.set(r.cinemaId, []);
      byCinema.get(r.cinemaId)!.push(r);
    }
    return m;
  }, [sorted]);

  const days = useMemo(() => [...byDate.keys()].sort(), [byDate]);

  // 筛选变化后原选中日期可能已不存在 → 自动落到第一天（不写回 state，避免额外渲染）
  const activeDate = pickedDate && days.includes(pickedDate) ? pickedDate : days[0] ?? null;
  const activeByCinema = activeDate ? byDate.get(activeDate)! : null;

  const toggleSort = (key: SortKey) => {
    setSortRules((rules) => {
      const i = rules.findIndex((r) => r.key === key);
      if (i >= 0) {
        // 已在链中：切换方向；再点一次则移出
        const next = [...rules];
        const cur = next[i];
        if (cur.dir === SORT_DEFAULT_DIR[key]) {
          next[i] = { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
          return next;
        }
        next.splice(i, 1);
        return next.length ? next : [{ key: 'time', dir: 'asc' }];
      }
      return [...rules, { key, dir: SORT_DEFAULT_DIR[key] }];
    });
  };

  const activeFilters =
    sel.sources.length +
    sel.versions.length +
    sel.languages.length +
    sel.regions.length +
    sel.districts.length +
    sel.payments.length;

  /** 彈層要顯示的戲院（從已展平的行裡現查，避免額外狀態） */
  const mapCinema = mapCinemaId ? rows.find((r) => r.cinemaId === mapCinemaId) : undefined;

  /**
   * 已選場次：必須仍在「目前篩選結果＋目前選中日期」的可見場次內，
   * 並沿用真實場次行（真實購票連結與手續費）。
   * 切換日期或篩選令選中場次不可見時，selectedRow 自然變 null，
   * 由下方 effect 清除舊選擇與 sessionStorage，避免殘留舊購票連結。
   */
  const selectedRow = selectedId
    ? ([...(activeByCinema?.values() ?? [])]
        .flat()
        .find(
          (r) =>
            r.id === selectedId &&
            seatLevel(r.remainRate, r.soldOut) !== 'soldout'
        ) ?? null)
    : null;
  const toggleSelect = (id: string) =>
    setSelectedId((prev) => (prev === id ? null : id));

  /** 選中場次因切換日期／篩選而不可見時，立即清除選擇（persist effect 會同步清空紀錄） */
  useEffect(() => {
    if (!hydrated) return;
    if (selectedId && !selectedRow) setSelectedId(null);
  }, [hydrated, selectedId, selectedRow]);

  /**
   * 選取後把場次卡移到「頂欄下緣～確認欄上緣」的可視區內，
   * 避免固定確認欄遮住剛選中的場次，或卡片藏在頂欄下方。
   */
  useEffect(() => {
    if (!selectedRow) return;
    const timer = window.setTimeout(() => {
      const card = document.querySelector<HTMLElement>('.hkm-show-card[aria-pressed="true"]');
      if (!card) return;
      const headerEl = document.querySelector<HTMLElement>('.hkm-glass-bar');
      const bar = document.querySelector<HTMLElement>('.hkm-confirm-bar');
      const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 56;
      const barTop = bar ? bar.getBoundingClientRect().top : window.innerHeight;
      const rect = card.getBoundingClientRect();
      // 桌面 sticky 篩選條固定在頂欄下方：預留其高度，避免選中卡被 sticky 條遮住
      const stickyPanel =
        window.matchMedia('(min-width: 640px)').matches
          ? document.querySelector<HTMLElement>('.hkm-panel-sticky')
          : null;
      const stickyReserve = stickyPanel ? stickyPanel.getBoundingClientRect().height : 0;
      const topLimit = headerBottom + stickyReserve + 16;
      const bottomLimit = barTop - 16;
      let delta = 0;
      if (rect.bottom > bottomLimit) delta = rect.bottom - bottomLimit;
      else if (rect.top < topLimit) delta = rect.top - topLimit;
      if (delta !== 0) {
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollBy({ top: delta, behavior: reduce ? 'auto' : 'smooth' });
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [selectedRow?.id]);


  const clearAll = () => {
    setSel({ sources: [], versions: [], languages: [], regions: [], districts: [], payments: [] });
    setSortRules([{ key: 'time', dir: 'asc' }]);
    setPickedDate(null);
  };

  const dayCount = activeByCinema
    ? [...activeByCinema.values()].reduce((n, l) => n + l.length, 0)
    : 0;

  return (
    <div className="flex flex-col">
      {/*
       * ============ 第一層：篩選 ============
       *
       * ★ 2026-09-19 改为二级 sticky bar（用户建议）。
       *
       * 问题：筛选面板高约 200px，向下滚动后完全滚出视口 ——
       *   用户想改筛选条件必须滚回顶部，而在几百条场次的长列表里
       *   这个往返代价很高。
       *
       * 做法：
       *   - sticky top-[var(--hkm-header-h)]：紧贴在顶栏下边缘，
       *     两者不重叠（顶栏高度是变量，单一事实源）
       *   - z-40：低于顶栏（z-50）与遮罩（z-45），但高于内容
       *   - 背景改用不透明底色：hkm-panel 是半透明（0.66）+ 模糊，
       *     作为 sticky 元素时会透出下方滚动的场次列表，视觉上「叠在一起」。
       *     这里换成接近实心的面板色，并保留毛玻璃以维持观感一致。
       *
       * ★ 移动端只在 sm 及以上启用 sticky：
       *   面板内容较多，在小屏上占用较多视口，
       *   常驻会把场次列表挤得几乎看不见 —— 得不偿失。
       *   手机用户滚回顶部改筛选的代价，低于永久失去 1/3 屏幕。
       *
       */}
      <section
        className="hkm-panel-sticky order-2 mt-4 rounded-xl p-3 sm:sticky sm:z-40 sm:mt-4 sm:p-4"
        style={{ top: 'var(--hkm-header-h)' }}
      >
        {/* 手機：預設收合為一行，點擊展開全部篩選、排序與餘座圖例 */}
        <div className="flex items-center gap-2 sm:hidden">
          <button
            type="button"
            onClick={() => setFiltersOpen((v) => !v)}
            aria-expanded={filtersOpen}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-hairline-strong bg-veil px-3 py-2 text-left text-xs text-fg-soft transition hover:bg-veil-strong"
          >
            <span className="shrink-0 font-semibold text-fg">篩選</span>
            <span className="truncate">
              {activeFilters > 0 ? `${activeFilters} 項已選` : '全部場次'}
            </span>
            <span className="ml-auto shrink-0 tabular-nums text-fg-dim">
              {sorted.length}/{rows.length} 場
            </span>
            <span className="shrink-0 text-fg-muted" aria-hidden>
              {filtersOpen ? '▴' : '▾'}
            </span>
          </button>
          {activeFilters > 0 && (
            <button
              type="button"
              onClick={clearAll}
              className="shrink-0 rounded-xl border border-hairline-strong px-2.5 py-2 text-xs text-fg-soft"
            >
              清除
            </button>
          )}
        </div>

        <div className="hidden sm:block">
          <LayerHeader title="篩選">
            <span className="tabular-nums text-xs text-fg-soft">
              {sorted.length} / {rows.length} 場
            </span>
            {activeFilters > 0 && (
              <button
                type="button"
                onClick={clearAll}
                className="rounded-full border border-hairline-strong px-3 py-1 text-xs text-fg-soft transition hover:border-accent/50 hover:text-fg"
              >
                清除全部
              </button>
            )}
          </LayerHeader>
        </div>

        <div className={`${filtersOpen ? 'block' : 'hidden'} mt-3 sm:mt-0 sm:block`}>
          <div className="hkm-filter-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
            <FilterDropdown placeholder={FILTER_LABELS.sources} options={facets.sources} selected={sel.sources} onChange={setDim('sources')} />
            <FilterDropdown placeholder={FILTER_LABELS.versions} options={facets.versions} selected={sel.versions} onChange={setDim('versions')} />
            {facets.languages.length > 0 && (
              <FilterDropdown placeholder={FILTER_LABELS.languages} options={facets.languages} selected={sel.languages} onChange={setDim('languages')} />
            )}
            <FilterDropdown placeholder={FILTER_LABELS.regions} options={facets.regions} selected={sel.regions} onChange={setDim('regions')} />
            <FilterDropdown placeholder={FILTER_LABELS.districts} options={districtOptions} selected={sel.districts} onChange={setDim('districts')} />
            {facets.payments.length > 0 && (
              <FilterDropdown placeholder={FILTER_LABELS.payments} options={facets.payments} selected={sel.payments} onChange={setDim('payments')} />
            )}
          </div>

          {/* 排序（可多键叠加） */}
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-hairline pt-3">
            <span className="text-xs text-fg-muted">排序</span>
            {(['time', 'price', 'remain'] as const).map((k) => {
              const i = sortRules.findIndex((r) => r.key === k);
              const on = i >= 0;
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => toggleSort(k)}
                  title={on ? '點擊切換方向，再點移除' : '加入排序'}
                  className={`flex items-center gap-1 rounded-full border px-3 py-1 text-xs transition ${
                    on
                      ? 'border-[var(--hkm-action)] bg-[var(--hkm-veil-strong)] text-fg'
                      : 'border-hairline-strong bg-veil text-fg-soft hover:bg-veil-strong hover:text-fg'
                  }`}
                >
                  {SORT_LABEL[k]}
                  {on && <span className="text-[10px]">{sortRules[i].dir === 'asc' ? '↑' : '↓'}</span>}
                </button>
              );
            })}
          </div>

          <div className="mt-2 sm:mt-3">
            <SeatLegend />
          </div>
        </div>
      </section>

      {sorted.length === 0 ? (
        /*
         * 空狀態分兩種，不能混為一談：
         *   rows 空      → 這部片已經沒有未開映的場次（全部開映了）
         *   sorted 空    → 有場次，但用戶的篩選條件把它們全篩掉了
         *
         * ★ 2026-09-22 隨實時剔除一起補上。此前只有「沒有符合篩選條件的場次」
         *   一種文案，但實時剔除讓 rows 也可能變空 —— 那時說「不符合篩選條件」
         *   是錯的（用戶根本沒篩），會讓人以為是自己點錯了什麼。
         */
        <p className="hkm-panel order-3 mt-6 rounded-2xl py-16 text-center text-base text-fg-soft">
          {rows.length === 0 ? '暫無場次資料' : '沒有符合篩選條件的場次'}
        </p>
      ) : (
        <>
          {/* ============ 第二層：日期 ============ */}
          <section className="order-1 mt-0">
            <LayerHeader
              title="日期"
              hint={`共 ${days.length} 個放映日`}
            />

            {/* 横向日期条：一次只看一天，点击切换（不发请求，数据已在客户端） */}
            <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
              {days.map((d) => {
                const on = d === activeDate;
                const n = [...byDate.get(d)!.values()].reduce((m, l) => m + l.length, 0);
                // 相對日期（今天／明天／後天）隨 now 在客戶端算：
                // now 為 null（首屏、尚未掛載）時 relativeDay 回傳 null →
                // 顯示場次數；掛載後才顯示相對日期，跨午夜也隨 now 一起更新。
                const rel = relativeDay(d, now);
                return (
                  <button
                    key={d}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setPickedDate(d)}
                    className={`hkm-date-chip flex w-[76px] shrink-0 flex-col items-center rounded-xl border px-2 py-2 ${
                      on
                        ? 'border-[var(--hkm-action)] bg-[var(--hkm-action)] text-[var(--hkm-action-fg)]'
                        : 'border-hairline-strong bg-veil text-fg-soft hover:bg-veil-strong hover:text-fg'
                    }`}
                  >
                    <span className="tabular-nums text-sm font-bold leading-tight">
                      {formatDateShort(d)}
                    </span>
                    {/*
                     * 副行颜色：原为 text-canvas/70（“画布色 70%”），
                     * 在深色主题下=黑字降透明度，在浅色主题下=白字降透明度，
                     * 两边都成立 —— 但它是**选中态专用**的写法，
                     * 这里换成显式两分支更好读，也避开 Tailwind 对
                     * 带斜杠的任意透明度与 var() 混用的解析歧义。
                     */}
                    <span className={`text-xs leading-tight ${on ? 'opacity-70' : 'text-fg-muted'}`}>
                      {weekdayShort(d)}
                    </span>
                    <span
                      className={`mt-0.5 text-[11px] leading-tight ${
                        on ? 'font-medium opacity-70' : 'text-fg-muted'
                      }`}
                    >
                      {rel === '今天' || rel === '明天' || rel === '後天' ? rel : `${n} 場`}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* ============ 第三層：場次 ============ */}
          <section className="order-3 mt-5">
            <LayerHeader
              title="場次"
              hint={`${formatDate(activeDate!)}　${dayCount} 場 · ${activeByCinema!.size} 間戲院`}
            />

            <div className="space-y-3">
              {[...activeByCinema!.entries()].map(([cinemaId, list]) => {
                const c = list[0];
                return (
                  <div key={cinemaId} className="hkm-panel rounded-2xl p-4">
                    {/*
                     * 戲院標題行
                     *
                     * ★ 用户 2026-09-21 兩處指定：
                     *   1.「把卡片里的院线名去掉」—— 原本戲院名右邊有一個
                     *      hkm-chip 院線標籤（百老匯 / MCL / 英皇…）。
                     *      場次卡群組已經按戲院分組、標題就是戲院全名，
                     *      而院線在名稱裡大多已可辨（英皇戲院 Plus+、MCL 海大戲院…），
                     *      院線篩選也仍在第一層，故這枚標籤只是重複噪音。
                     *   2.「把戏院后面的地区区域补充为完整地址」—— 原本這裡是
                     *      「香港 · 南區」這種大區·十八區（那是**篩選維度的殘留**，
                     *      用戶篩完之後就不再需要），改為完整地址
                     *      （如「香港黃竹坑香葉道11號THE SOUTHSIDE3樓」），
                     *      出門前要用的正是這個。
                     *
                     * 地址仍然可點：地圖連結就在同一行右端，
                     * 不必再把地址藏進 hover（見下方 mapUrl 連結）。
                     */}
                    <div className="mb-3 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                      <h4 className="text-sm font-semibold text-fg">{c.cinemaName}</h4>
                      {c.cinemaAddress && (
                        <span className="text-xs text-fg-muted">{c.cinemaAddress}</span>
                      )}
                      {hasCoord(cinemaId) && (
                        <button
                          type="button"
                          onMouseEnter={preloadLeaflet}
                          onFocus={preloadLeaflet}
                          onClick={() => setMapCinemaId(cinemaId)}
                          className="ml-auto shrink-0 text-xs text-fg-muted transition hover:text-fg"
                        >
                          地圖 ↗
                        </button>
                      )}
                    </div>

                    {/* 手續費獨立一行，以一般次要文字顯示，不套用玻璃或標籤樣式。 */}
                    <FeeLine
                      amount={c.cinemaFee}
                      note={c.cinemaFeeNote}
                      className="mb-3"
                    />

                    {/*
                     * 自适应网格（用户 2026-09-21：「手机上场次卡片很别扭，改成自适应」）。
                     *
                     * 原来是 `flex flex-wrap gap-2` + 卡片固定 `w-[104px] shrink-0`：
                     * 容器宽 329px（手机）时 3 张占 328px，第 4 张放不下就换行，
                     * 行尾留一条死白；容器更宽时卡片也不跟着变大。
                     *
                     * 改用 auto-fill + minmax(92px, 1fr)：
                     *   - 每张卡片自动均分可用宽度，行尾不再有空白；
                     *   - 列数据屏幕宽度自适应（手机 3 列、平板 7 列、桌面 10 列）；
                     *   - 用 auto-fill 而不是 auto-fit：auto-fit 会把空轨道折叠，
                     *     只有 2 张卡片时它们会被拉到半屏宽，反而难看。
                     *
                     * 92px 下界是实测选出的（面板内宽 = 视口 - 32页面 - 32面板）：
                     *   320px → 2 列×132px（小屏极窄，宁少不多）
                     *   360px → 3 列×93px     375px → 3 列×106px
                     *   414px → 3 列×114px    1024px → 9 列×99px
                     * 比原来的固定 104px 窄一点，但换来「窄屏能多放一列、宽屏卡片跟着变宽」。
                     */}
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(92px,1fr))] gap-2">
                      {list.map((r) => (
                        <ShowtimeCard
                          key={r.id}
                          row={r}
                          selected={selectedRow?.id === r.id}
                          onSelect={toggleSelect}
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </>
      )}

      {selectedRow && (
        <>
          {/* 已選場次確認欄：固定在視口底部，手機亦易按 */}
          <div
            className="hkm-confirm-bar p-3 sm:p-4"
            role="region"
            aria-label="已選場次確認"
            aria-live="polite"
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-fg-dim">已選場次</p>
                <p className="mt-0.5 text-sm font-bold leading-snug text-fg">
                  {formatDate(selectedRow.date)} {selectedRow.time} · {selectedRow.cinemaName}
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-muted">
                  <span>{selectedRow.versionText}</span>
                  {selectedRow.houseName && <span>· {selectedRow.houseName}</span>}
                  <span className="font-semibold text-fg">${selectedRow.price ?? '—'}</span>
                  <span className="tabular-nums">
                    {selectedRow.remainRate != null
                      ? `餘 ${Math.round(selectedRow.remainRate * 100)}%`
                      : ''}
                  </span>
                </p>
                <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-muted">
                  <FeeLine amount={selectedRow.cinemaFee} note={selectedRow.cinemaFeeNote} />
                  {selectedRow.cinemaFeeIncluded && selectedRow.cinemaFee >= 0 && (
                    <span>（已含於票價）</span>
                  )}
                  <span className="text-fg-dim">· 另開新視窗前往院線官方購票</span>
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedId(null)}
                  className="rounded-xl border border-hairline-strong px-3 py-2.5 text-xs font-medium text-fg-soft transition hover:bg-veil-strong hover:text-fg"
                >
                  取消選擇
                </button>
                {selectedRow.bookingUrl ? (
                  <a
                    href={selectedRow.bookingUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="hkm-confirm-cta flex-1 px-4 py-2.5 text-center text-sm sm:flex-none"
                  >
                    前往{selectedRow.sourceLabel}購票 ↗
                  </a>
                ) : (
                  <span className="hkm-confirm-cta flex-1 px-4 py-2.5 text-center text-sm opacity-70 sm:flex-none">
                    院線暫未提供網上購票
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="order-last h-44 sm:h-28" aria-hidden />
        </>
      )}

      {/*
       * 地圖彈層（Esri World Street Map）
       *
       * ★ 用戶 2026-09-21 指定：把 Google Maps 換成開源地圖，且大陸可直接訪問。
       * ★ 2026-09-30 起底圖為 Esri（繁體標註），深色主題下以濾鏡轉深色。
       *   選型、語言與實測數據見 components/CinemaMapDialog.tsx 的註釋。
       *
       * 放在最外層（不是每個戲院卡片裡）：彈層是 fixed 定位，
       * 若寫在卡片內會隨卡片的 hover / 層疊上下文受影響。
       */}
      {mapCinemaId && mapCinema && (
        <CinemaMapDialog
          cinemaId={mapCinemaId}
          name={mapCinema.cinemaName}
          address={mapCinema.cinemaAddress}
          onClose={() => setMapCinemaId(null)}
        />
      )}
    </div>
  );
}
