#!/usr/bin/env bash
# 一条命令把本机代码发布到线上。
#
#   bash deploy/sync.sh                 # 存档本机改动 → 推送 → 服务器拉取重建 → 冒烟
#   bash deploy/sync.sh -m "修好筛选"   # 指定提交说明
#   bash deploy/sync.sh --no-deploy     # 只存档推送，不上线
#   bash deploy/sync.sh --rollback      # 把线上退回它自己的上一个存档点（不存档不推送）
#   bash deploy/sync.sh --to <sha>      # 线上切到指定存档点，并重建发布
#   bash deploy/sync.sh --site-rollback # 只把线上站点 current 原子退回上一版 release（不重建）
#   SCRAPE=1 ONLY=mcl bash deploy/sync.sh  # 本次部署只抓 MCL，再构建发布
#   ENRICH=1 bash deploy/sync.sh           # 本次部署顺带刷新 IMDb / 豆瓣评分（默认 0，见下）
#
# 为什么需要它：本项目页面是 SSG，代码不推到服务器并重建，线上就永远是旧的。
# VPS 的 systemd 定时器只重复构建它自己已有的代码，从不拉新代码。
set -euo pipefail

VPS="${VPS_ALIAS:-伤心的云-HK}"
APP_DIR="${APP_DIR:-/opt/hk-movie}"
BRANCH="${DEPLOY_BRANCH:-main}"
SITE="${SITE_URL:-https://hkmovie.yuurei.de}"
# 伺服器上的站點目錄（與 deploy/vps-deploy.sh 的預設值一致）
# 冒煙測試需要它 —— 要从產物裡取一個真實的 movie slug，見 smoke()。
REMOTE_SITE_DIR="${SITE_DIR:-/home/web/hkmovie-site/current}"
TSX=node_modules/.bin/tsx
TSC=node_modules/.bin/tsc
cd "$(dirname "$0")/.."

DEPLOY=1; MODE=deploy; MSG=""; TO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-deploy) DEPLOY=0 ;;
    --rollback)  MODE=rollback ;;
    --site-rollback) MODE=site_rollback ;;
    --to)        MODE=to; shift; TO="${1:-}" ;;
    -m)          shift; MSG="${1:-}" ;;
    -h|--help)   sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
  shift
done
# --to 不带值时不能默默变成一次正常部署，那正好是最危险的结果
[ "$MODE" != "to" ] || [ -n "$TO" ] || { echo "✖ --to 需要跟一个 sha 或分支名"; exit 1; }

# 显式抓取选项要传到服务器重建进程，供一次性定向抓取（例如 ONLY=mcl）。
DEPLOY_SCRAPE="${SCRAPE:-0}"
DEPLOY_ONLY="${ONLY:-}"
# ★ 2026-10-11（用戶指定）：部署**默認不刷評分**，評分交給每小時 :20 的
#   hk-movie-ratings.timer（它自己跑 rebuild-static.sh，ENRICH=1 FORCE_REFRESH=1）。
#
#   為什麼：評分刷新要逐條查 299 部片的 IMDb / 豆瓣，實測固定約 5 分鐘 ——
#   而它與本次代碼改動無關，只是碰巧被並進了同一次重建。
#   豆瓣全程限流時那 5 分鐘基本全用來重試失敗（某次部署 299 部 douban new 0），
#   純屬白等。評分晚一小時上線沒有任何實際損失。
#
#   想連評分一起刷：ENRICH=1 bash deploy/sync.sh。
#   注意部署**不會**因此少構建一次 —— 評分寫進 data/enrich.json 後仍需重建才上線，
#   所以 ENRICH=1 的部署只是把那一小時的刷新提前，不額外多花構建。
DEPLOY_ENRICH="${ENRICH:-0}"
case "$DEPLOY_SCRAPE" in 0|1) ;; *) echo "✖ SCRAPE 只接受 0 或 1"; exit 1 ;; esac
case "$DEPLOY_ENRICH" in 0|1) ;; *) echo "✖ ENRICH 只接受 0 或 1"; exit 1 ;; esac
if [ -n "$DEPLOY_ONLY" ]; then
  IFS=, read -r -a _sources <<< "$DEPLOY_ONLY"
  for _source in "${_sources[@]}"; do
    case "$_source" in broadway|mcl|emperor|cinemacity|bestar|cgv|chinachem|cineart|goldenscene|lumen|lux|newport|sunbeam) ;;
      *) echo "✖ ONLY 含未知院线：$_source"; exit 1 ;;
    esac
  done
fi

vps() { timeout "${2:-900}" ssh -o BatchMode=yes -o ConnectTimeout=20 "$VPS" "$1"; }

# 线上冒烟：只测三个必须 200 的路径。真正的结构验证（死链、版本记录）
# 已在 vps-deploy.sh 里跑过，这里只确认发布后的站点确实可访问。
smoke() {
  echo "▶ 線上冒煙"
  local a b c slug
  a=$(curl -s -o /dev/null -m 25 -w '%{http_code}' "$SITE/")
  b=$(curl -s -o /dev/null -m 25 -w '%{http_code}' "$SITE/showing/")

  # 第三項的 slug **不能寫死**。
  #
  # 原先是硬編碼《奧德賽》的 slug，而該片已下映、頁面不再生成 ——
  # 於是每次部署都會在「奧德賽=404」上失敗，把一次完全正常的發布
  # 報成失敗（2026-09-21 實際踩到）。冒煙測試的目的是驗「站點活著」，
  # 而不是驗「某一部片還在線」，因此改為**從實際產物裡取一個 slug**：
  # 先問伺服器上最新的 movie 目錄名，再請求它。
  #
  # 取不到（例如站點剛建、還沒任何電影）時略過此項，不把未知當失敗。
  slug=$(vps "ls $REMOTE_SITE_DIR/movie 2>/dev/null | head -1" | tr -d '\r')
  if [ -n "$slug" ]; then
    c=$(curl -s -o /dev/null -m 25 -w '%{http_code}' "$SITE/movie/$slug/")
    echo "  首頁=$a  /showing=$b  抽檢電影頁($slug)=$c"
    [ "$a$b$c" = "200200200" ] || { echo "✖ 冒煙未通過，檢查伺服器構建日誌"; exit 1; }
  else
    echo "  首頁=$a  /showing=$b  （產物裡尚無電影頁，跳過抽檢）"
    # ★ 原来是 [ "$ab" = "200200" ] —— 变量名拼错（应为 $a$b），
    #   于是左侧恒为空串、判断恒为假，冒煙永远失败。
    #   这条分支要站点刚建、还没有任何电影页时才会走到，所以一直没被发现。
    [ "$a$b" = "200200" ] || { echo "✖ 冒煙未通過，檢查伺服器構建日誌"; exit 1; }
  fi
  echo "✅ 已發布"
}

# ---------- 回滚 / 切换版本：不碰本机存档，也不推送 ----------
# 目标 sha 只能由【服务器】的 reflog 决定：本机的 HEAD@{1} 只是我上次 push 前
# 的提交，跟线上实际跑过哪几版无关。
if [ "$MODE" != "deploy" ]; then
  if [ "$MODE" = "site_rollback" ]; then
    echo "⚠️ 回滚线上站点 current 到上一版 release（不改代码、不推送；代码回滚用 --rollback/--to）"
    vps "sudo -u hkmovie APP_DIR='$APP_DIR' bash '$APP_DIR/deploy/rebuild-static.sh' --rollback"
    smoke
    exit 0
  fi
  if [ "$MODE" = "rollback" ]; then
    TARGET=$(vps "cd $APP_DIR && git rev-parse --short 'HEAD@{1}' 2>/dev/null || echo")
    [ -n "$TARGET" ] || { echo "✖ 服务器没有上一个存档点（首次部署或 reflog 已清），请用 --to <sha>"; exit 1; }
  else
    TARGET="$TO"
  fi
  CUR=$(vps "cd $APP_DIR && git rev-parse --short HEAD 2>/dev/null || echo none" || true)
  echo "⚠️ 线上当前 ${CUR:-?} → 切到 $TARGET（不存档、不推送本机改动）"
  vps "cat > /tmp/hkmovie-vps-deploy.sh" < deploy/vps-deploy.sh
  vps "sudo -u hkmovie APP_DIR=$APP_DIR bash /tmp/hkmovie-vps-deploy.sh $TARGET"
  smoke
  exit 0
fi

# ---------- 1 本地自检 ----------
# 只挡类型错误和错合并，不在本机跑完整 build：构建环境是服务器（Linux + 2C2G），
# 本机 build 既慢又会覆盖 out/，真正的构建验证在第 4 步。
echo "▶ [1/4] 本地自检"
if [ "${SKIP_CHECK:-0}" = "1" ]; then
  echo "  SKIP_CHECK=1，跳过自检（不推荐）"
else
  # 不用 npx：typescript / tsx 都是 devDependencies，npx 本地找不到时会联网
  # 临时下载 —— 本机就是这么跑通的，所以问题只在服务器才暴露。
  # 发布链路必须离线可重复，缺依赖就直说缺什么。
  [ -x "$TSC" ] || { echo "✖ 缺 $TSC，先跑 npm ci --include=dev"; exit 1; }
  [ -x "$TSX" ] || { echo "✖ 缺 $TSX，先跑 npm ci --include=dev"; exit 1; }
  "$TSC" --noEmit
  # Go 抓取层、解析器与规则单元测试（毫秒级跑完：包含危险对合并、版本语言、英文名清洗、豆瓣年份/域名闸门、MCL详情等）
  (cd goscraper && go test ./...)
  # 支付方式是展示／篩選政策；防止 key、來源範圍或英皇香港／澳門覆寫回歸。
  "$TSX" --test scripts/test-cinema-payments.ts
  # 旧 slug → 新 slug 的 301 规则：错了不报错、页面照样 200，
  # 但会把活页面劫走或把旧链接送进 404 —— 都是只有用户点链接才发现的静默错误。
  node --import tsx --test scripts/test-slug-redirects.mts
  # 上一条测规则，这一条用真实数据守整体性质（无劫持、无死胡同、覆盖完整）。
  "$TSX" probe/check-slug-redirects.mts
  "$TSX" probe/check-group-slug-status.mts
  # 选海报的规则全是取舍，错了不会报错、只会静默换封面（2026-09-21 就踩过），
  # 所以跟错合并一样在发布前钉死。不读 data/、不联网，服务器上也能跑。
  "$TSX" probe/check-poster-pick.mts
  # 卡片背景的主色：错了页面照样 200，只是黑白片被染成紫色 /
  # 亮色海报把次级文字压到 AA 线以下 —— 只有肉眼看详情页才发现。
  "$TSX" probe/check-poster-color.mts
  # 文字对比度令牌：错了页面照样 200，只是灰字在灰底上变难读。
  # 本次就是这类问题（卡片改玻璃后次级文字掉到 2.99:1）拖了很久才被发现。
  "$TSX" probe/check-contrast.mts
  # 类型标签：错了页面照样 200，只是多出「驚悚/驚險(恐怖)片/恐怖片」这种
  # 看着像重复的标签，或半简半繁（豆瓣 enrich 给的是简体）。同样钉死。
  "$TSX" probe/check-genres.mts
  # Esri 圖磚：逾時即 abort 的寫法下，慢請求會被親手砍掉、換節點又要重做 TLS
  # 握手 —— 頁面照樣 200，只是地圖靜默變一片空白 +「部分地圖未載入」。
  # 2026-09-26 線上實測（高德時期）：首屏 8 張瓦片 24 次請求全用盡仍不出圖。
  # 2026-09-30 換成 Esri 後，這條測試同時釘住深色主題的濾鏡與節點選擇。
  node --import tsx --test scripts/test-map-tiles.mjs
  # 戲院影廳規格：推断了错了页面照样 200，只是「有 IMAX 的戲院」
  # 静默少几家 / 多几家 —— 用户筛 IMAX 看不到 K11 也只会以为它没有。
  "$TSX" probe/check-cinema-specs.mts
  # 组级评分回退：notFound 冠名条目（4DX / Infinity Vision）不能挡住整组评分，
  # 且组内任一条目有分时展示条目必须有分（《復仇者聯盟4》重映实测踩过）。
  "$TSX" probe/check-rating-fallback.mts
  # 豆瓣匹配：书籍/音乐条目不得出分（tag=movie 不保证返回电影），
  # 同源名（中英双列写同一个词）必须过年份闸门。这类错配页面照样 200，
  # 分数看起来也完全正常，只能靠域名与年份两条机械闸门拦。
  # 卡片链接 → 静态页的覆盖面：movie 页是 dynamicParams=false 的静态导出，
  # 链接 slug 与 generateStaticParams 的 slug 一旦分叉就是线上 404。
  # 这个 bug 本地构建不报错、类型不报错，只在服务器部署后才被死链检查拦下 ——
  # 代价是一整次服务器构建 + 必须回滚才能恢复发布（2026-09-22 实际踩到）。
  "$TSX" probe/check-slug-coverage.mts
  # 部署早退守衛：它決定「已是最新就跳過重建」還是「重建」，判據寫錯會讓
  # 一次被 flock 跳過的部署在重跑時被誤判成已發布（代碼切了、站點沒換）。
  # 守衛的正確性全在 bash 控制流裡（首版就踩了「賦值夾在 if/elif 之間不執行」），
  # 所以測試是把真實那一段切出來跑，而不是斷言字串。
  node probe/check-deploy-guard.mjs
fi

# ---------- 2 存档 ----------
echo "▶ [2/4] 存档"
if [ -n "$(git status --porcelain)" ]; then
  git add -A
  if [ -z "$MSG" ]; then
    MSG="本机 $(date +%F\ %H:%M) 改动：$(git status --porcelain | sed 's/^...//' | tr '\n' ' ' | cut -c1-60)"
  fi
  git commit -q -m "$MSG"
  echo "  已提交：$MSG"
else
  echo "  工作区干净，复用现有存档"
fi
git log --oneline -1 | sed 's/^/  HEAD /'

# ---------- 3 推送 ----------
echo "▶ [3/4] 推送 origin/$BRANCH"
git push -u origin "$BRANCH"

if [ "$DEPLOY" = "0" ]; then
  echo "✅ 已存档并推送，未上线（--no-deploy）"
  exit 0
fi

# ---------- 4 服务器部署（含构建、死链自检、记录线上版本） ----------
echo "▶ [4/4] 服务器部署"
# 必须先把部署脚本本身送到服务器再执行，而且不能送到 $APP_DIR/deploy/ 里：
# 一是首次收编时服务器上还没有 vps-deploy.sh（它只存在于仓库）；
# 二是脚本执行途中会被 git checkout 换掉内容，在 bash 逐行读取下担心自覆盖。
# 放 /tmp 跑副本，两个问题一起消。
vps "cat > /tmp/hkmovie-vps-deploy.sh" < deploy/vps-deploy.sh

# ★ nginx 站点配置必须**先**同步，再重建。
#
# 2026-10-04 实际踩到：仓库里的 nginx-static.conf 早就收编入库，但部署链路
# 从不推它 —— 线上那份是手工维护的。于是仓库里加了 map_hash_bucket_size、
# 线上没有，新加的 include 让 `nginx -t` 直接失败；更糟的是那次失败被静默
# 吞掉（见 rebuild-static.sh 第 4 步注释），线上带着一份**坏的磁盘配置**继续跑，
# 只要容器重启就会连带把 komari / jpstage / imgmove 一起弄挂。
#
# 必须先于重建：重建末尾要 reload nginx，配置得先是好的。
# 这一步自带「备份 → 校验 → 失败回滚」，失败会非零退出、不会推半成品。
# 需 root（conf.d 属于 root），所以走 vps 的 root shell，不经 sudo -u hkmovie。
echo "▶ 迁移站点目录布局（P0-02：父目录 + releases/current/shared；首迁幂等，旧 /home/web/html 保留）"
echo "⚠️ 首迁会停止并重建 nginx，期间该容器承载的所有站点会短暂断服。"
SITE_DOMAIN_VAL="$(echo "$SITE" | sed -E 's|^https?://||; s|/.*$||')"
vps "mkdir -p /tmp/hkmovie-deploy-scripts"
vps "cat > /tmp/hkmovie-deploy-scripts/sync-nginx-conf.sh" < deploy/sync-nginx-conf.sh
vps "cat > /tmp/hkmovie-deploy-scripts/setup-slug-redirects.sh" < deploy/setup-slug-redirects.sh
vps "cat > /tmp/hkmovie-deploy-scripts/nginx-static.conf" < deploy/nginx-static.conf
vps "cat > /tmp/hkmovie-deploy-scripts/nginx-img.conf" < deploy/nginx-img.conf
vps "cat > /tmp/hkmovie-deploy-scripts/migrate-site-layout.sh" < deploy/migrate-site-layout.sh
vps "cat > /tmp/hkmovie-deploy-scripts/switch-release.mjs" < scripts/switch-release.mjs
vps "SITE_DOMAIN='$SITE_DOMAIN_VAL' bash /tmp/hkmovie-deploy-scripts/migrate-site-layout.sh"
echo "▶ 同步 nginx 站点配置（主域 + 图片子域，均指向父目录 current）"
vps "SITE_DOMAIN='$SITE_DOMAIN_VAL' bash /tmp/hkmovie-deploy-scripts/sync-nginx-conf.sh"

# ★ 2026-10-09：一次部署只重建一遍。
#
# 原先这条链路重建两次：vps-deploy 里那次（海报 + 构建），紧接着
# setup-rating-timer.sh --run-now 又跑一次评分定时器（enrich + 整站重建）。
# 两次实测各约 5.5 分钟，而且第二次构建会把第一次的产物整个覆盖掉 ——
# 前一次的构建时间纯属白花，这是部署里最耗时的一段。
#
# 现在合并成一次重建（评分是否顺带刷新由 ENRICH 决定，默认不刷 —— 见上方 DEPLOY_ENRICH）。
# 原先把评分固定并进这次重建（ENRICH=1 FORCE_REFRESH=1），
# rebuild-static.sh 内部顺序仍是「抓取 → 评分 → 简介 → 海报 → 构建」，
# 海报本地化不会像合并到定时器那样被跳过（该 unit 里 POSTERS=0）。
# 定时器只安装、不立即运行。
#
# ENRICH_OPTIONAL=1：评分要连 IMDb / 豆瓣，网络抖动或限流不该拖垮一次代码发布
# —— 刷不到分只是沿用上一版分数，整点定时器会补上。
# （rebuild-static.sh 里该开关默认 0，评分定时器仍保持「失败即失败」的严格语义。）
vps "sudo -u hkmovie APP_DIR='$APP_DIR' SCRAPE='$DEPLOY_SCRAPE' ONLY='$DEPLOY_ONLY' ENRICH='$DEPLOY_ENRICH' FORCE_REFRESH='$DEPLOY_ENRICH' ENRICH_OPTIONAL='1' bash /tmp/hkmovie-vps-deploy.sh '$BRANCH'"

vps "sudo APP_DIR='$APP_DIR' bash '$APP_DIR/deploy/setup-seatmap.sh'"

# 安装独立的每小时评分定时器。
#
# ★ 2026-10-11 起不再 --run-now：默认部署不刷评分（见 DEPLOY_ENRICH），
#   而刷一次评分要连 299 部片的 IMDb / 豆瓣（约 5 分钟，豆瓣限流时全用来重试），
#   让每次代码发布都等它没有意义 —— 站点该显示的还是上一版分数，
#   下一轮 :20 的定时器会把新分数连同重建一起补上。
#   需要立即刷新时用 ENRICH=1 bash deploy/sync.sh。
echo "▶ 安装 IMDb / 豆瓣每小时刷新定时器"
vps "sudo APP_DIR='$APP_DIR' SERVICE_USER=hkmovie bash '$APP_DIR/deploy/setup-rating-timer.sh'"

smoke
