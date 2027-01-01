#!/usr/bin/env bash
#
# 静态导出模式：抓取数据后重建站点
#
# 背景：2026-09-18 起 hk-movie 改为静态导出（output: 'export'），
#       nginx 直接服务 out/ 的纯 HTML，不再有 Node 常驻进程。
#       因此数据更新后**必须重建**才能让线上看到新数据。
#
# 流程：抓取 → 校验 → 重建静态站点 → P0-02 原子发布（releases/<id> + current 指针 + shared 旧资源池）
#   - 产物先在同一文件系统的 ${RELEASES_DIR}/.staging-<id> 准备，并在合并任何旧资源之前做 P0-01 校验
#   - 通过后定稿 releases/<id>、把资源硬链接进 shared/、原子切换 current 符号链接
#   - 切换后做健康检查（含本机 nginx 实测）；失败自动把 current 回滚到上一版并保留旧站可用
#   - 回滚入口：bash deploy/rebuild-static.sh --rollback [<release-id>]
#
# ★ 2026-09-19 修复：本脚本原先**不含抓取**，但两个 systemd 定时器
#   （hk-movie-scrape-light / -heavy）的 ExecStart 都指向这里 ——
#   即「名为 scrape 的定时器实际只重建，从不抓」，自 09-18 12:49 起
#   线上数据再没更新过。现在把抓取补回来：
#     - 尊重 unit 里的 ONLY（light=broadway,mcl；heavy=icirena 三源），
#       未运行的源由 scrape.js 自动并入 data/sources/*.json 快照
#     - SCRAPE=0 可跳过抓取（纯重建，例如只想改 UI 后快速发布）
#     - 抓取失败 → set -e 直接中止，**不**发布半成品，线上保持原样
#
# 用法：bash /opt/hk-movie/deploy/rebuild-static.sh
#       SCRAPE=0 bash /opt/hk-movie/deploy/rebuild-static.sh   # 跳过院线抓取
#       ENRICH=1 FORCE_REFRESH=1 SCRAPE=0 POSTERS=0 bash deploy/rebuild-static.sh  # 刷评分后重建
#       POSTERS=0 bash /opt/hk-movie/deploy/rebuild-static.sh  # 跳过海报本地化
#       bash /opt/hk-movie/deploy/rebuild-static.sh --rollback # 只回滚站点到上一版（不构建）
#
#   2026-09-19 同时加了 flock 串行锁（见下）。
#   2026-09-19 又加海报本地化（第 1.7 步）：页面引用 /posters/*.webp，
#   图片必须先落 public/posters/ 再构建，否则同源海报会 404。
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/hk-movie}"
SITE_ROOT="${SITE_ROOT:-/home/web/hkmovie-site}"
# ★ 串行锁：院线抓取与评分刷新共用本脚本，避免同时读写 data/ 或重建 out/。
#   常规抓取立即放弃重复任务；每小时的评分刷新可设置 LOCK_WAIT_SEC 等待
#   当前构建结束，LOCK_BUSY_EXIT=75 时若等不到会将本轮明确标记为失败。
#   必须放在 SITE_ROOT 而非 /tmp：systemd 定时器启用了 PrivateTmp=true，
#   放 /tmp 会导致定时任务与手动部署拿到两把不同的锁并双开构建。
LOCK_FILE="${LOCK_FILE:-${SITE_ROOT}/.rebuild.lock}"
mkdir -p "${SITE_ROOT}"
LOCK_WAIT_SEC="${LOCK_WAIT_SEC:-0}"
LOCK_BUSY_EXIT="${LOCK_BUSY_EXIT:-0}"
# --rollback 是应急入口：锁被定时重建占用时默认等 60s（等不到以 75 明确失败），
# 不能沿用“忙则 exit 0”的默认语义，否则看起来回滚成功其实什么也没做。
if [ "${1:-}" = "--rollback" ] && [ "${LOCK_WAIT_SEC}" = "0" ]; then
  LOCK_WAIT_SEC=60
  LOCK_BUSY_EXIT=75
fi
[[ "${LOCK_WAIT_SEC}" =~ ^[0-9]+$ && "${LOCK_BUSY_EXIT}" =~ ^[0-9]+$ ]] || {
  echo "✖ LOCK_WAIT_SEC / LOCK_BUSY_EXIT 必须是非负整数" >&2
  exit 2
}
[ "${LOCK_BUSY_EXIT}" -le 255 ] || { echo "✖ LOCK_BUSY_EXIT 最大为 255" >&2; exit 2; }
if [ "${HKMOVIE_INHERIT_LOCK:-0}" = 1 ]; then
  [ /proc/self/fd/9 -ef "$LOCK_FILE" ] || { echo '未继承部署锁' >&2; exit 75; }
  unset HKMOVIE_INHERIT_LOCK
else
  exec 9>"${LOCK_FILE}"
fi
if [ "${LOCK_WAIT_SEC}" -gt 0 ]; then
  LOCKED=0
  flock -w "${LOCK_WAIT_SEC}" 9 || LOCKED=$?
else
  LOCKED=0
  flock -n 9 || LOCKED=$?
fi
if [ "${LOCKED}" -ne 0 ]; then
  echo "⚠️ 另一個重建正在進行；等待 ${LOCK_WAIT_SEC}s 后仍未释放锁，本次退出（数据不受影响）"
  if [ "${1:-}" = --rollback ]; then exit 75; fi
  exit "${LOCK_BUSY_EXIT}"
fi

APP_DIR="${APP_DIR:-/opt/hk-movie}"
# ★ P0-02 原子发布布局：nginx 容器挂载父目录 SITE_ROOT，里面是 releases/ + current/previous + shared/。
#   本脚本不再写旧扁平站点目录（/home/web/html）；首次迁移由 deploy/migrate-site-layout.sh 完成。
SITE_ROOT="${SITE_ROOT:-/home/web/hkmovie-site}"
RELEASES_DIR="${RELEASES_DIR:-${SITE_ROOT}/releases}"
SHARED_DIR="${SHARED_DIR:-${SITE_ROOT}/shared}"
CURRENT_LINK="${CURRENT_LINK:-${SITE_ROOT}/current}"
PREVIOUS_LINK="${PREVIOUS_LINK:-${SITE_ROOT}/previous}"
RELEASE_KEEP="${RELEASE_KEEP:-5}"
SHARED_RETENTION_DAYS="${SHARED_RETENTION_DAYS:-30}"
SITE_URL="${SITE_URL:-https://hkmovie.yuurei.de}"
# 图片子域（可选）：设为灰云子域可让海报直连香港，实测快 2.3–5.8 倍。
# 留空则海报保持同源 /posters/*.webp（默认，行为不变）。
POSTER_ORIGIN="${POSTER_ORIGIN:-}"
SERVICE_USER="${SERVICE_USER:-hkmovie}"
# 切换后健康检查：
#   POST_SWITCH_HTTP_CHECK=1（默认）  通过本机 nginx 实测 / 与 /showing/，响应须 200 且与新 release 字节一致
#   POST_SWITCH_HTTP_CHECK=0          关闭 HTTP 探测（仅用于没有 nginx 的环境）
#   POST_SWITCH_HTTP_BASE=<url>       覆盖探测地址（如 http://127.0.0.1:18080）；默认 https://<SITE_URL 域名> 并 --resolve 127.0.0.1
#   POST_SWITCH_CHECK_CMD=<cmd>       追加自定义检查命令，非零即判失败并自动回滚
POST_SWITCH_HTTP_CHECK="${POST_SWITCH_HTTP_CHECK:-1}"
POST_SWITCH_HTTP_BASE="${POST_SWITCH_HTTP_BASE:-}"
POST_SWITCH_CHECK_CMD="${POST_SWITCH_CHECK_CMD:-}"
SITE_HTTP_HOST=$(printf '%s' "${SITE_URL}" | sed 's#^[A-Za-z][A-Za-z0-9+.-]*://##; s#/.*##')

cd "${APP_DIR}"

# ---------- 发布/回滚公共函数（P0-02）----------
release_now_id() { # 打印 current 指向的 release id；无则空
  node scripts/switch-release.mjs --root "${SITE_ROOT}" --current 2>/dev/null || true
}

release_prev_id() { # 打印 previous 指向的 release id；无则空
  node scripts/switch-release.mjs --root "${SITE_ROOT}" --previous 2>/dev/null || true
}

http_probe() { # <path> <body-out-file>；打印 HTTP 状态码（失败为 000）
  local path="$1" out="$2" code
  if [ -n "${POST_SWITCH_HTTP_BASE}" ]; then
    code=$(curl -ksS -m 10 -o "${out}" -w '%{http_code}' "${POST_SWITCH_HTTP_BASE%/}${path}" 2>/dev/null || true)
  else
    code=$(curl -sk -m 10 -o "${out}" -w '%{http_code}' --resolve "${SITE_HTTP_HOST}:443:127.0.0.1" \
      "https://${SITE_HTTP_HOST}${path}" 2>/dev/null || true)
  fi
  printf '%s' "${code:-000}"
}

post_switch_check() { # 0 = 通过；非 0 = 失败（打印原因）
  local err=0 cur code tmp f pair _path _file
  cur=$(release_now_id)
  if [ "${cur}" != "${RELEASE_ID}" ]; then
    echo "  ✖ current 指向 ${cur:-<无>}，期望 ${RELEASE_ID}"
    err=1
  fi
  for f in index.html showing/index.html upcoming/index.html cinema/index.html .publish-stats.json; do
    # 首迁封存的旧站可能早于发布清单，仍须校验入口页与 HTTP 内容。
    if [[ $f == .publish-stats.json && $RELEASE_ID == legacy-* && ! -e $CURRENT_LINK/$f ]]; then
      continue
    fi
    if [ ! -s "${CURRENT_LINK}/${f}" ]; then
      echo "  ✖ ${CURRENT_LINK}/${f} 缺失或为空"
      err=1
    fi
  done
  if [ -n "${POST_SWITCH_CHECK_CMD}" ]; then
    if ! bash -c "${POST_SWITCH_CHECK_CMD}" >/dev/null 2>&1; then
      echo "  ✖ 自定义切换后检查失败：POST_SWITCH_CHECK_CMD=${POST_SWITCH_CHECK_CMD}"
      err=1
    fi
  fi
  if [ "${POST_SWITCH_HTTP_CHECK}" = "1" ]; then
    tmp="$(mktemp)"
    for pair in "/:index.html" "/showing/:showing/index.html"; do
      _path="${pair%%:*}"
      _file="${pair#*:}"
      code=$(http_probe "${_path}" "${tmp}")
      if [ "${code}" != "200" ] || ! cmp -s "${tmp}" "${CURRENT_LINK}/${_file}"; then
        echo "  ✖ nginx 探测 ${_path} 失败：HTTP ${code}（期望 200 且与 ${RELEASE_ID}/${_file} 字节一致）"
        err=1
      fi
    done
    rm -f "${tmp}"
  fi
  return "${err}"
}

rollback_switch() { # 把 current 切回 OLD_CURRENT 并恢复 OLD_PREVIOUS（首次发布失败则撤销 current）
  local old="${OLD_CURRENT:-}" oldprev="${OLD_PREVIOUS:-}" actual
  echo "↩ 开始回滚 current 到上一版：${old:-<无>}（previous=${oldprev:-none}）" >&2
  if [ -n "${old}" ]; then
    if ! node scripts/switch-release.mjs --root "${SITE_ROOT}" --to "${old}" --previous "${oldprev:-none}" >/dev/null; then
      echo "  ✖ 回滚切换失败，请立即人工介入：node scripts/switch-release.mjs --root '${SITE_ROOT}' --to '${old}'" >&2
      return 1
    fi
  else
    node scripts/switch-release.mjs --root "${SITE_ROOT}" --to none --previous "${oldprev:-none}" >/dev/null || return 1
  fi
  actual=$(release_now_id)
  if [ "$actual" != "$old" ] || [ "$(release_prev_id)" != "$oldprev" ]; then
    echo "  ✖ 回滚指针校验失败：current=$actual previous=$(release_prev_id)" >&2
    return 1
  fi
  if [ -n "$old" ] && [ "${POST_SWITCH_HTTP_CHECK}" = "1" ]; then
    local POST_SWITCH_CHECK_CMD='' RELEASE_ID="$old"
    post_switch_check >&2 || { echo "  ✖ 回滚后健康检查失败" >&2; return 1; }
  fi
  echo "  回滚完成：current=$actual previous=$oldprev" >&2
}

prune_releases() { # 保留最新 RELEASE_KEEP 个 + current + previous；清理遗留 staging
  local keep="${RELEASE_KEEP}" cur prev id kept=0 removed=0 d
  cur=$(release_now_id)
  prev=$(release_prev_id)
  for d in "${RELEASES_DIR}"/.staging-*; do
    [ -e "${d}" ] || continue
    rm -rf -- "${d}"
  done
  [ "${keep}" -ge 1 ] 2>/dev/null || keep=5
  local -a ids=()
  mapfile -t ids < <(ls -1 "${RELEASES_DIR}" 2>/dev/null | grep -v '^\.' | LC_ALL=C sort -r)
  for id in "${ids[@]}"; do
    [ -n "${id}" ] || continue
    kept=$((kept + 1))
    if [ "${id}" = "${cur}" ] || [ "${id}" = "${prev}" ] || [ "${kept}" -le "${keep}" ]; then
      continue
    fi
    rm -rf -- "${RELEASES_DIR:?}/${id}"
    removed=$((removed + 1))
  done
  echo "  版本保留：最新 ${keep} 个 + current(${cur:-无}) + previous(${prev:-无})；清理旧版本 ${removed} 个"
}

# ---------- 运维入口：只回滚站点版本，不构建、不抓取 ----------
#   bash deploy/rebuild-static.sh --rollback            # current 与 previous 互换（回上一版）
#   bash deploy/rebuild-static.sh --rollback <id>       # 切到指定 release id
if [ "${1:-}" = "--rollback" ]; then
  echo "▶ 回滚站点 current $(date -Iseconds)"
  if [ -n "${2:-}" ]; then
    node scripts/switch-release.mjs --root "${SITE_ROOT}" --to "$2" || exit 1
  else
    node scripts/switch-release.mjs --root "${SITE_ROOT}" --rollback || exit 1
  fi
  RELEASE_ID=$(release_now_id)
  if [ -z "${RELEASE_ID}" ]; then
    echo "✖ 回滚后 current 无法解析" >&2
    exit 1
  fi
  if ! post_switch_check; then
    echo "✖ 回滚后健康检查未通过（current=${RELEASE_ID}），请人工检查" >&2
    exit 1
  fi
  echo "✅ 站点已回滚到 ${RELEASE_ID}（previous=$(release_prev_id || echo 无)）"
  exit 0
fi


# 保证 Go 二进制存在（优先使用 bin/，未编译时自动构建）
ensure_go_bins() {
  mkdir -p "${APP_DIR}/bin"
  # ★ 不能只看「二進位是否存在」（2026-10-11 實際踩到）：部署把代碼切到新 commit，
  #   而 bin/ 裡的舊二進位仍然存在 —— 守衛判定「有」，於是帶著**上一個版本的
  #   抓取器**去重建（那次是場館照解碼器還沒註冊的舊 cinemaphotos，53 家裡失敗 48 家，
  #   而頁面照樣 200，只是照片全缺）。
  #   現在改為比 mtime：任何一個 Go 源檔比二進位新就重編。
  _go_newest=$(find "${APP_DIR}/goscraper" -name "*.go" -newer "${APP_DIR}/bin/scrape" -print -quit 2>/dev/null || true)
  if [ ! -x "${APP_DIR}/bin/scrape" ] || [ -n "${_go_newest}" ]; then
    echo "  编译 Go 抓取工具链..."
    ( cd "${APP_DIR}/goscraper" && \
      go build -o "${APP_DIR}/bin/scrape" ./cmd/scrape && \
      go build -o "${APP_DIR}/bin/enrich-run" ./cmd/enrich-run && \
      go build -o "${APP_DIR}/bin/synopsis-run" ./cmd/synopsis-run && \
      go build -o "${APP_DIR}/bin/check-links" ./cmd/check-links && \
      go build -o "${APP_DIR}/bin/ogcardgen" ./cmd/ogcardgen && \
      go build -o "${APP_DIR}/bin/cinemaphotos" ./cmd/cinemaphotos )
  fi
}
echo "▶ $(date -Iseconds) 重建静态站点"

# ---------- 0. 抓取 ----------
if [ "${SCRAPE:-1}" = "1" ]; then
  echo "▶ 抓取数据（ONLY=${ONLY:-全部}）..."
  T_SCRAPE=$(date +%s)
  ensure_go_bins
  "${APP_DIR}/bin/scrape"
  echo "  抓取耗时 $(( $(date +%s) - T_SCRAPE ))s"
else
  echo "▶ SCRAPE=0，跳过院线抓取"
fi

# ---------- 0.5 外部评分刷新（可选）----------
if [ "${ENRICH:-0}" = "1" ]; then
  echo "▶ 刷新 IMDb / 豆瓣评分（FORCE_REFRESH=${FORCE_REFRESH:-0}）..."
  # ★ 2026-10-09：ENRICH_OPTIONAL=1 时评分刷新失败不阻断重建。
  #
  # 为什么：评分要连外部网络（IMDb / 豆瓣），而部署路径上的重建一旦中止，
  # 代码已经切到目标版本、站点却停在上一版 —— 正是 vps-deploy.sh 里点名的最坏结果。
  # 刷不到分只是「沿用上一版分数」，一小时内 hk-movie-ratings.timer 会补上，
  # 不值得拿整次发布去赌。默认 0（严格）保持评分定时器原有的语义。
  ensure_go_bins
  if ! FORCE_REFRESH="${FORCE_REFRESH:-0}" "${APP_DIR}/bin/enrich-run"; then
    if [ "${ENRICH_OPTIONAL:-0}" = "1" ]; then
      echo "  ⚠️ 评分刷新失败，继续重建（沿用上一版评分）"
    else
      echo "  ✖ 评分刷新失败" >&2
      exit 1
    fi
  fi
else
  echo "▶ ENRICH=0，跳过评分刷新"
fi

# ---------- 0.6 第三方简介补全（默认开）----------
# 院线不给简介的影片（新片、特映、歌劇轉播等）从 wmoov / kinohk 取一份，
# 缓存进 data/synopsis.json，由 lib/data.ts 在「整组都没有院线文案」时兜底。
#
# ⚠️ 只有香港 VPS 跑得动：wmoov 在 Cloudflare 后面，大陆直连 403（本机实测）。
# 非致命：抓不到就跳过，页面只是少这一块，不该阻断整站重建。
if [ "${SYNOPSIS:-1}" = "1" ]; then
  echo "▶ 补全院线缺失的简介..."
  # SYNOPSIS_FORCE=1 才强制重查（缓存的「查不到」有 7 天 TTL，正常重跑不会敲门）
  ensure_go_bins
  SYNOPSIS_FORCE="${SYNOPSIS_FORCE:-0}" "${APP_DIR}/bin/synopsis-run" || echo "  ⚠️ 简介补全失败（不影响重建）"
else
  echo "▶ SYNOPSIS=0，跳过简介补全"
fi
# ---------- 1. 校验数据 ----------
SHOWS=$(node -e "console.log(require('./data/meta.json').counts?.shows ?? 0)")
if [ "${SHOWS}" -lt 100 ]; then
  echo "  ✖ 场次仅 ${SHOWS}，疑似抓取失败，放弃重建"
  exit 1
fi
echo "  数据校验通过：${SHOWS} 场次"

# ---------- 1.6 戲院場館照 ----------
# ★ 必須在構建前：戲院詳情頁引用的是 /cinemas/*.jpg，圖要先落
#   public/cinemas/ 才能被 next build 拷進 out/，再同步到 nginx 目錄。
#
# 為什麼需要（用戶 2026-10-11）：「像圖二一樣添加影院的圖片」——
#   戲院頁此前沒有場館照，而十三個院線源都不提供。照片取自 hkmovie6
#   的戲院頁（og:image），匹配規則與取捨見 goscraper/internal/cinemaphoto。
#
# ⚠️ 只有香港 VPS 跑得動：storage.movie6.com 與 hkmovie6.com 都在
#   Cloudflare 後面，大陸直連 403（本機實測）。
#
# 非致命：腳本自身增量（圖已存在即跳過），且 lib/data.ts 對清單裡沒有的
#   戲院會回退到純文字頭部 —— 外部站抖動不該阻斷整站重建。
# CINEMA_PHOTOS=0 可跳過。
if [ "${CINEMA_PHOTOS:-1}" = "1" ]; then
  echo "▶ 戲院場館照..."
  T_CINEMA=$(date +%s)
  ensure_go_bins
  if "${APP_DIR}/bin/cinemaphotos" --root "${APP_DIR}"; then
    echo "  場館照耗時 $(( $(date +%s) - T_CINEMA ))s"
  else
    echo "  ⚠️ 場館照抓取失敗，戲院頁將回退到純文字頭部（不影響其餘內容）"
  fi
else
  echo "▶ CINEMA_PHOTOS=0，跳過場館照"
fi
# ---------- 1.7 海报本地化 ----------
# ★ 必须在构建前：页面引用的是 /posters/*.webp，图片要先落 public/posters/
#   才能被 next build 拷进 out/，再同步到 nginx 目录。
#
# 为什么要本地化（2026-09-19 实测）：
#   1. www.mclcinema.com 对**用户侧网络完全不可达**（80/443 均超时，
#      挂满 20s），而本机 0.2s 就能取到。首页 60 张海报里 28 张来自它 ——
#      近半数图片不是「慢」，而是永远加载不出来。同源后不再直连该域名。
#   2. media.grabticks.com 的 x-oss-process 参数无效（它是 S3/CloudFront，
#      不是阿里云 OSS），213 张原图 390KB–1.5MB 原样下发。
#   本地化后 390KB → 45KB，且全部同源（会被 Cloudflare 边缘缓存）。
#
# ★ 2026-09-20：主图由 400w 提到 800w（卡片在 HiDPI 屏上是 536×802
#   物理像素，400w 被放大显示所以发糊）。文件名带上了宽度，
#   因此 /posters/ 的 immutable 缓存不会把旧宽度的图卡住。
#   首次跑会把全部海报重下一遍（实测 346 张 58 秒），之后恢复增量。
#
# 非致命：脚本自身增量 + 自愈（文件名即 URL 的 sha1），且 lib/data.ts
#   对未命中的 URL 会回退到远端 —— 外部 CDN 抖动不该阻断整站重建。
#   重下失败时保留上一版记录（继续用旧文件），不会变成裂图。
# POSTERS=0 可跳过。
if [ "${POSTERS:-1}" = "1" ]; then
  echo "▶ 海报本地化 + 主色提取..."
  T_POSTER=$(date +%s)
  # ★ 2026-09-24：主色提取已挂在 fetch-posters.mjs 末尾（见该脚本注释）。
  #   之所以不单独跑一步：主色只依赖**已落盘的主图**，而主图刚好在
  #   fetch-posters 结束时全部就绪（含新下载与旧缓存），放一起就不会出现
  #   「图新了色没新」。取色也是增量的，日常重建只算新片（实测全量 4 秒、
  #   增量接近 0）。若确实要单独重算：node scripts/poster-colors.mjs --force
  if node scripts/fetch-posters.mjs; then
    echo "  海报耗时 $(( $(date +%s) - T_POSTER ))s"
  else
    echo "  ⚠️ 海报本地化失败，未命中部分将回退到原始 URL"
  fi
else
  echo "▶ POSTERS=0，跳过海报本地化"
fi

# ---------- 2. 构建静态站点 ----------
# 注意：不要 mv 掉 out/ 目录再建新的 —— nginx 容器的 bind mount
# 绑定的是目录 inode，替换目录会让容器看不到文件（曾踩过这个坑）。
# 直接构建到原目录即可。

# ---------- 1.8 分享卡片（OG / X Card）----------
# ★ 必须在构建前：页面 metadata 引用的是 /og/*.jpg，图要先落 public/og/
#   才能被 next build 拷进 out/，再同步到 nginx 目录。
#
# 为什么要生成（用户 2026-10-09 提出）：
#   1. 首页 / /showing / /upcoming / /cinema / 影院详情页原先**没有任何图**，
#      贴到 X 上只有一行干巴巴的文字；
#   2. 电影页原先直接拿**竖版海报**当 og:image，而 X 的大图卡片是 1.91:1 ——
#      竖图会被裁掉上下两端，恰好裁掉片名与主视觉。
#   现在按页生成 1200×630 横版卡片，任何页面分享出去都有为该页定制的图。
#
# 两步分工（详见各自注释）：
#   gen-og-plan.mts（TS）算「写什么」—— 复用 lib/data.ts 的分组与文案规则；
#   bin/ogcardgen（Go） 画「长什么样」—— 解 woff2 中文字体 + 合成海报。
# 在 Go 里重写分组规则会与页面慢慢分叉，而「卡片片名与页面不一致」极难发现。
#
# 非致命：脚本自身增量（已存在即跳过），且 lib/og.ts 对缺失的卡片会回退到
#   品牌卡 —— 单张失败不该阻断整站重建。
# OG=0 可跳过。
if [ "${OG:-1}" = "1" ]; then
  echo "▶ 生成分享卡片..."
  T_OG=$(date +%s)
  if node --import tsx scripts/gen-og-plan.mts && APP_DIR="${APP_DIR}" "${APP_DIR}/bin/ogcardgen"; then
    echo "  卡片耗时 $(( $(date +%s) - T_OG ))s"
  else
    echo "  ⚠️ 分享卡片生成失败，页面将回退到品牌卡（不影响其余内容）"
  fi
else
  echo "▶ OG=0，跳过分享卡片生成"
fi

echo "▶ 构建中（约 90 秒）..."
# 记录构建开始时刻（毫秒）：发布前校验用它核对产物里内嵌的场次没有多出构建前就已过期的项。
BUILD_STARTED_MS=$(( $(date +%s) * 1000 ))
export HKMOVIE_BUILD_AT_MS="$BUILD_STARTED_MS"
rm -rf "${APP_DIR}/out"
export NEXT_PUBLIC_SITE_URL="${SITE_URL}"
# ★ 图片子域（可选）：设了就指向灰云子域（直连香港），不设则保持同源。
#   为什么要单独一个变量：本站的 HTML/JS 走 Cloudflare 没问题（首页压缩后 7KB），
#   但海报走 CF 会慢 2.3–5.8 倍 —— CF 免费版把大陆用户导到西雅图，而源站在香港。
#   详见 lib/data.ts 里 POSTER_ORIGIN 的注释。
#   未设置时为空 → lib/data.ts 回退到同源 /posters/*.webp，行为与之前完全一致。
export NEXT_PUBLIC_POSTER_ORIGIN="${POSTER_ORIGIN:-}"
_css_sha=""
for _f in app/globals.css app/fonts/noto-sans-hk.css postcss.config.mjs tailwind.config.mjs next.config.ts; do
  [ -f "${APP_DIR}/${_f}" ] && _css_sha+="$(sha256sum "${APP_DIR}/${_f}" | cut -d' ' -f1)"
done
_css_sha=$(printf '%s' "${_css_sha}" | sha256sum | cut -d' ' -f1)
_css_stamp="${APP_DIR}/.next/.css-input-sha"
if [ -d "${APP_DIR}/.next/cache" ] && [ "$(cat "${_css_stamp}" 2>/dev/null || echo "")" != "${_css_sha}" ]; then
  echo "▶ 样式或构建配置已变更，清理 .next/cache 以免复用旧 CSS"
  rm -rf "${APP_DIR}/.next/cache"
fi
_mem_total_kb=$(awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null || echo 0)
_mem_avail_kb=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo 2>/dev/null || echo 0)
if [ "${_mem_avail_kb}" -gt 0 ] && [ "${_mem_avail_kb}" -lt 358400 ]; then
  echo "✖ 当前可用内存仅 $((_mem_avail_kb / 1024))MB（低于 350MB），中止构建以免拖垮系统" >&2
  exit 1
fi
if [ "${_mem_total_kb}" -gt 0 ] && [ "${_mem_total_kb}" -le 3670016 ]; then
  export NEXT_TELEMETRY_DISABLED=1
  export HKMOVIE_LOW_MEM="${HKMOVIE_LOW_MEM:-1}"
  export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1024}"
  echo "▶ 小内存保护已启用（MemTotal=$((_mem_total_kb / 1024))MB, MemAvailable=$((_mem_avail_kb / 1024))MB, ${NODE_OPTIONS}, HKMOVIE_LOW_MEM=${HKMOVIE_LOW_MEM}）"
fi
npm run build
mkdir -p "${APP_DIR}/.next"
printf '%s\n' "${_css_sha}" > "${_css_stamp}"
echo "  HTML 页数: $(find out -name '*.html' | wc -l)"

# ---------- 2.1 在发布父目录（同一文件系统）准备新版本 staging ----------
# 新版本绝不在线上当前版本目录里就地覆盖：把 out/ 移到 ${RELEASES_DIR}/.staging-<id>，
# 校验、合并 shared 全部在 staging 上完成后，才用原子 rename 换 current 指针。
mkdir -p "${RELEASES_DIR}" "${SHARED_DIR}"
# 清掉上次异常中断留下的 staging（flock 已保证此刻没有别的发布在跑）
for _d in "${RELEASES_DIR}"/.staging-*; do
  [ -e "${_d}" ] || continue
  rm -rf -- "${_d}"
done
RELEASE_ID="$(date +%Y%m%d-%H%M%S)"
if [ -e "${RELEASES_DIR}/${RELEASE_ID}" ] || [ -e "${RELEASES_DIR}/.staging-${RELEASE_ID}" ]; then
  _n=1
  while [ -e "${RELEASES_DIR}/${RELEASE_ID}-${_n}" ] || [ -e "${RELEASES_DIR}/.staging-${RELEASE_ID}-${_n}" ]; do
    _n=$((_n + 1))
  done
  RELEASE_ID="${RELEASE_ID}-${_n}"
fi
STAGE="${RELEASES_DIR}/.staging-${RELEASE_ID}"
mv "${APP_DIR}/out" "${STAGE}"
echo "▶ 新版本 ${RELEASE_ID}：已准备到 ${STAGE}（HTML $(find "${STAGE}" -name '*.html' | wc -l) 页）"

# ---------- 2.2 发布前产物完整性硬校验（P0-01）----------
# ★ 校验只看**这一版自己的 staging**（--out-dir ${STAGE}）：shared/ 的旧哈希资源、
#   上一版 release 都还没有参与，缺资源/缺场次必须由本版产物自己满足 —— 防止旧资源
#   把 01 校验「补绿」。基线对比读 current 指向的上一版 release（不含 staging）。
# 校验通过前不碰 shared、不碰 current、不 reload nginx；失败时线上保持上一版。
#
# 校验项（详见 scripts/verify-publish.mjs 头部说明）：
#   - 首页 / 上映列表 / 待映列表 / 戏院列表存在且未截断，列表链接目标页都存在
#   - 电影详情页与各院线戏院页样本结构完整
#   - 全部 HTML 引用的 CSS / JS / 图片（含同源与 POSTER_ORIGIN 子域的 /posters、/og、
#     /cinemas、字体）以及 CSS 内 url() 指向的文件都存在且非空
#   - 戏院页内嵌场次数与 data/shows.json 当前有效场次逐家对账
#   - 与上一版 release（.publish-stats.json 含各场 startAt，旧站无清单时解析上版戏院页 HTML）
#     逐院线、逐戏院按「上版当前仍有效的场次」比较：清零（上版仅 1–4 场也算）或暴跌即判失败，
#     上版场次已自然过期则不计入；非空旧站无法解析基线时默认中止并提示显式覆盖
# 应急开关：ALLOW_PREV_DROP=1 可显式跳过最后一项数量对比（其余检查仍然强制执行）。
echo "▶ 发布前校验产物完整性..."
if ! node scripts/verify-publish.mjs \
  --app-dir "${APP_DIR}" \
  --out-dir "${STAGE}" \
  --site-dir "${CURRENT_LINK}" \
  --site-url "${SITE_URL}" \
  --poster-origin "${POSTER_ORIGIN:-}" \
  --build-started-ms "${BUILD_STARTED_MS}"; then
  rm -rf -- "${STAGE}"
  echo "✖ 发布前校验未通过：产物不完整或场次数据异常，发布已中止（线上 current 未被改动，保持上一版）" >&2
  exit 1
fi

# ---------- 2.3 定稿 release 目录（staging → releases/<id>，同文件系统 rename）----------
RELEASE_DIR="${RELEASES_DIR}/${RELEASE_ID}"
mv "${STAGE}" "${RELEASE_DIR}"
GIT_SHA=$(git -C "${APP_DIR}" rev-parse --short HEAD 2>/dev/null || echo unknown)
cat > "${RELEASE_DIR}/.release.json" <<EOF
{"id":"${RELEASE_ID}","createdAt":"$(date -Iseconds)","gitSha":"${GIT_SHA}","siteUrl":"${SITE_URL}","posterOrigin":"${POSTER_ORIGIN:-}"}
EOF
echo "  release 目录：${RELEASE_DIR}"

# ---------- 2.4 合并旧哈希资源到 shared/（切换前，仍不改 current）----------
# 只把资源目录硬链接进 shared（已存在的同名文件保留 shared 旧副本，服务时 current 优先）；
# 新 release 目录本身仍是完整自包含的一份，01 校验刚在合并前确认过它不缺文件。
echo "▶ 合并资源到 ${SHARED_DIR}/（保留旧哈希资源）..."
node scripts/merge-shared.mjs --root "${SITE_ROOT}" --release "${RELEASE_ID}" --retention-days "${SHARED_RETENTION_DAYS}"

# ---------- 2.5 原子切换 current ----------
OLD_CURRENT=$(release_now_id)
OLD_PREVIOUS=$(release_prev_id)
echo "▶ 原子切换 current：${OLD_CURRENT:-<无>} → ${RELEASE_ID}"
node scripts/switch-release.mjs --root "${SITE_ROOT}" --to "${RELEASE_ID}" >/dev/null

# ---------- 2.6 切换后健康检查 + 失败自动回滚 ----------
# 检查：current 指向新版本、关键入口页与基线非空、可选自定义命令、本机 nginx 实际
# 返回的 / 与 /showing/ 必须 200 且与新 release 文件逐字节一致（防止句柄缓存/挂载问题）。
echo "▶ 切换后健康检查..."
if ! post_switch_check; then
  rollback_switch || true
  exit 1
fi
echo "  current=${RELEASE_ID} 文件与 nginx 探测均正常"

# ---------- 2.7 旧 slug 的 301 映射表 ----------
# 详情页 slug 取「组内场次最多的条目」，代表条目换人（分组规则修正、
# 场次此消彼长）时旧网址会 404 —— 实测 2026-10-04 修完分组 bug 就撞上。
# 这张表从当前数据纯推导（条目 slug 稳定，变的只是谁当代表），
# 所以每次重建都重新生成，写到 nginx 的 include 目录。
#
# ★ 非致命：生成失败就沿用上一版表（文件是原子替换，不会留半截）。
#   注意**不能**在失败时删掉它 —— 站点 conf 里是精确路径 include，
#   文件没了 nginx 直接起不来，而这个容器还带着另外几个站。
if [ "${SLUG_REDIRECTS:-1}" = "1" ]; then
  echo "▶ 生成旧 slug 的 301 映射表..."
  REDIRECT_OUT="${REDIRECT_DIR:-/home/web/conf.d/redirects}/hkmovie-slug-redirects.map" \
    node --import tsx scripts/gen-slug-redirects.mts \
    || echo "  ⚠️ 映射表生成失败，沿用上一版（旧 slug 可能仍 404，但不影响本次发布）"
else
  echo "▶ SLUG_REDIRECTS=0，跳过映射表生成"
fi

# ---------- 2.8 重载 nginx（映射表要 reload 才生效；切 current 符号链接本身不需要）----------
# ★ 不能写成 nginx -t && nginx -s reload（2026-10-04 实际踩到）：
#   在 set -e 下，&& 列表中非末尾命令的失败是**豁免**的 ——
#   nginx -t 失败后 reload 被跳过，脚本却继续打印「✅ 完成」。
#   当时的情况是 map 表太长（键 108 字符 > 默认 bucket 64）导致 -t 失败，
#   线上带着一份**坏的磁盘配置**继续跑，只要容器重启就会连带把
#   komari / jpstage / imgmove 一起弄挂。现在显式判断，失败就非零退出。
if docker exec nginx nginx -t 2>&1 | tail -3 | sed 's/^/  /'; then
  if ! docker exec nginx nginx -s reload; then
    echo "✖ nginx reload 失败，回滚站点版本" >&2
    rollback_switch || true
    exit 1
  fi
else
  echo "✖ nginx 配置检查失败，未 reload（运行中的 nginx 仍用旧配置；磁盘上的配置是坏的）" >&2
  echo "  请先修好配置再重建；映射表异常时可用 SLUG_REDIRECTS=0 跳过生成。" >&2
  rollback_switch || true
  exit 1
fi

# ---------- 2.9 reload 后再实测一次（新 worker 生效后）----------
if [ "${POST_SWITCH_HTTP_CHECK}" = "1" ]; then
  if ! post_switch_check; then
    echo "✖ reload 后健康检查失败，回滚站点版本" >&2
    rollback_switch || true
    exit 1
  fi
fi

# ---------- 2.10 轮转旧 release（保留最新 RELEASE_KEEP 个 + current + previous）----------
prune_releases

echo "✅ 完成 $(date -Iseconds)（release ${RELEASE_ID}，上一版 ${OLD_CURRENT:-<无>}）"
