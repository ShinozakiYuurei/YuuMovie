#!/usr/bin/env bash
# P0-02 首次迁移：把现有单目录站点 /home/web/html 迁到原子发布布局，并给 nginx 容器加挂父目录。
#
# 目标布局（容器挂载父目录 SITE_ROOT → /var/www/hkmovie）：
#   /home/web/hkmovie-site/
#     current -> releases/<id>     线上当前版本（nginx root /var/www/hkmovie/current）
#     previous -> releases/<id>    回滚入口
#     releases/<id>/...            完整不可变静态产物；首迁把旧 /home/web/html 原样封存为
#                                  releases/legacy-<时间戳>，current 先指向它
#     shared/...                   旧哈希资源池（首迁先从 legacy release 种入一份）
#
# 本脚本只做「迁移」，不构建新站：
#   1. 建父目录 + 把旧站封存成第一个 release + current 指向它（旧 /home/web/html 保持不动）
#   2. 在 /home/web/docker-compose.yml 的 nginx 服务里**追加**一个挂载：
#        ./hkmovie-site:/var/www/hkmovie
#      原来的 ./html:/var/www/html 保留 —— 旧 conf 回滚后照常服务旧站，不需要再重建容器
#   3. 重建 nginx 容器（docker rm + docker compose up -d nginx），期间旧 conf 仍指向
#      /var/www/html。容器停止至新容器就绪期间，所有共用该 nginx 的站点都会短暂断服。
#   4. 新容器起不来或旧站探测失败 → 自动恢复 compose 备份并重建旧容器
#
# 幂等：已迁移时修复共享目录权限，无需重建容器。
# 回滚到旧布局（手动，非必须）：
#   新 conf 已安装但想退回旧站：把下方打印的备份 conf 拷回 conf.d 并 reload（旧目录仍挂载）
#
# 用法（root）：
#   bash deploy/migrate-site-layout.sh
#   DRY_RUN=1 bash deploy/migrate-site-layout.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB_DIR="${WEB_DIR:-/home/web}"
SITE_ROOT="${SITE_ROOT:-${WEB_DIR}/hkmovie-site}"
LEGACY_DIR="${LEGACY_DIR:-${WEB_DIR}/html}"
COMPOSE_FILE="${COMPOSE_FILE:-${WEB_DIR}/docker-compose.yml}"
NGINX_CONTAINER="${NGINX_CONTAINER:-nginx}"
MOUNT_TARGET="${MOUNT_TARGET:-/var/www/hkmovie}"
SERVICE_USER="${SERVICE_USER:-hkmovie}"
SITE_DOMAIN="${SITE_DOMAIN:-hkmovie.yuurei.de}"
IMG_DOMAIN="${IMG_DOMAIN:-imgmove.yuurei.de}"
DRY_RUN="${DRY_RUN:-0}"
MIGRATE_HTTP_CHECK="${MIGRATE_HTTP_CHECK:-1}"
# 优先用随部署脚本一起上传的 node 切换器（POSIX 原子 rename；Windows 演练台走 junction）
SWITCH_HELPER="${SWITCH_HELPER:-${SCRIPT_DIR}/switch-release.mjs}"
[ -f "${SWITCH_HELPER}" ] || SWITCH_HELPER=""

log() { printf '▶ %s\n' "$*"; }
die() { printf '✖ %s\n' "$*" >&2; exit 1; }

if [ "${MIGRATE_ALLOW_NON_ROOT:-0}" != "1" ] && [ "$(id -u)" -ne 0 ]; then
  die "请用 root 运行（sync.sh 会以 root 调用）"
fi
command -v docker >/dev/null 2>&1 || die "需要 docker"
[ -d "${WEB_DIR}" ] || die "找不到 WEB_DIR=${WEB_DIR}"
[ -d "${LEGACY_DIR}" ] || [ -e "${SITE_ROOT}/current" ] || die "旧站点目录 ${LEGACY_DIR} 不存在，且未迁移过"

LOCK_FILE="${LOCK_FILE:-/tmp/hk-movie-rebuild.lock}"
if [ "${MIGRATE_ALLOW_NON_ROOT:-0}" != 1 ]; then
  id "$SERVICE_USER" >/dev/null || die "找不到发布用户 $SERVICE_USER"
  # 由发布用户创建锁，避免 root 首次创建后定时任务无法打开。
  runuser -u "$SERVICE_USER" -- touch -- "$LOCK_FILE"
fi
exec 9<"$LOCK_FILE"
flock -w "${LOCK_WAIT_SEC:-60}" 9 || { echo '迁移未取得重建锁' >&2; exit 75; }

container_has_mount() {
  docker inspect -f '{{range .Mounts}}{{.Destination}}|{{.Source}}{{"\n"}}{{end}}' "${NGINX_CONTAINER}" 2>/dev/null \
    | grep -qxF "${MOUNT_TARGET}|${SITE_ROOT}"
}

http_code() {
  local code
  code=$(curl -sk -m 8 -o /dev/null -w '%{http_code}' --resolve "${SITE_DOMAIN}:443:127.0.0.1" "https://${SITE_DOMAIN}/" 2>/dev/null || true)
  printf '%s' "${code:-000}"
}

# 在当前目录用 node 切换器创建/替换 current（不存在时即初始化）
switch_current_to() {
  local id="$1"
  if [ -n "${SWITCH_HELPER}" ] && command -v node >/dev/null 2>&1; then
    node "${SWITCH_HELPER}" --root "${SITE_ROOT}" --to "${id}" >/dev/null
  else
    ln -s "releases/${id}" "${SITE_ROOT}/.current.tmp.$$"
    mv -T "${SITE_ROOT}/.current.tmp.$$" "${SITE_ROOT}/current"
  fi
}

seed_shared() { # 把某个 release 的资源目录硬链接进 shared/（已存在的不覆盖）
  local rel="$1" d
  for d in _next/static posters cinemas fonts og; do
    [ -d "${rel}/${d}" ] || continue
    mkdir -p "${SITE_ROOT}/shared/${d}"
    cp -aln "${rel}/${d}/." "${SITE_ROOT}/shared/${d}/" 2>/dev/null \
      || cp -an "${rel}/${d}/." "${SITE_ROOT}/shared/${d}/" 2>/dev/null \
      || die "种入 shared 失败：$d"
  done
}

fix_owner() {
  [ "${MIGRATE_ALLOW_NON_ROOT:-0}" != 1 ] || return 0
  chown "$SERVICE_USER" "$SITE_ROOT" "$SITE_ROOT/releases"
  # 修复早期迁移遗留的 root 子目录，且不跟随符号链接。
  chown -R -P "$SERVICE_USER" "$SITE_ROOT/shared"
  find "$SITE_ROOT/shared" -type d -exec chmod u+rwx {} +
  runuser -u "$SERVICE_USER" -- test -w "$SITE_ROOT/shared"
}

HAVE_MOUNT=0
if container_has_mount; then HAVE_MOUNT=1; fi
NEED_LAYOUT=0
[ -e "${SITE_ROOT}/current" ] || NEED_LAYOUT=1

if [ "${HAVE_MOUNT}" = "1" ] && [ "${NEED_LAYOUT}" = "0" ]; then
  if [ "$DRY_RUN" != 1 ]; then fix_owner; fi
  log "已迁移（容器已挂载 ${SITE_ROOT} → ${MOUNT_TARGET}，current 已存在），无需重建容器"
  exit 0
fi

if [ "${DRY_RUN}" = "1" ]; then
  log "DRY_RUN：容器挂载=${HAVE_MOUNT}（需迁移=$((1 - HAVE_MOUNT))），布局 current 存在=$((1 - NEED_LAYOUT))"
  exit 0
fi

# ---------- 1. 父目录布局 + 封存旧站为第一个 release ----------
log "准备发布父目录 ${SITE_ROOT}"
mkdir -p "${SITE_ROOT}" "${SITE_ROOT}/releases" "${SITE_ROOT}/shared"
fix_owner

if [ "${NEED_LAYOUT}" = "1" ]; then
  if [ -s "${LEGACY_DIR}/index.html" ]; then
    LEGACY_ID="legacy-$(date +%Y%m%d-%H%M%S)"
    if [ -e "${SITE_ROOT}/releases/${LEGACY_ID}" ]; then
      _n=1
      while [ -e "${SITE_ROOT}/releases/${LEGACY_ID}-${_n}" ]; do _n=$((_n + 1)); done
      LEGACY_ID="${LEGACY_ID}-${_n}"
    fi
    _tmp="${SITE_ROOT}/releases/.${LEGACY_ID}.tmp"
    [ ! -e "${_tmp}" ] || { echo "✖ 残留临时目录 ${_tmp}，请人工检查" >&2; exit 1; }
    cp -a "${LEGACY_DIR}" "${_tmp}"
    mv "${_tmp}" "${SITE_ROOT}/releases/${LEGACY_ID}"
    if [ "${MIGRATE_ALLOW_NON_ROOT:-0}" != 1 ]; then
      chown -R -P "$SERVICE_USER" "$SITE_ROOT/releases/$LEGACY_ID"
    fi
    seed_shared "$SITE_ROOT/releases/$LEGACY_ID"
    fix_owner
    switch_current_to "$LEGACY_ID"
    log "旧站已封存为 releases/${LEGACY_ID}，current → releases/${LEGACY_ID}（原 ${LEGACY_DIR} 保持不动）"
  else
    log "旧站点目录为空或不存在（${LEGACY_DIR}），跳过封存；首次发布将创建 current"
  fi
fi

# ---------- 2. 容器挂载迁移 ----------
if [ "${HAVE_MOUNT}" = "1" ]; then
  log "容器已挂载父目录 ${SITE_ROOT} → ${MOUNT_TARGET}，跳过容器迁移"
  exit 0
fi

[ -f "${COMPOSE_FILE}" ] || die "找不到 compose 文件 ${COMPOSE_FILE}"
BK="${BK_PARENT:-/root}/hkmovie-layout-migration-$(date +%Y%m%d-%H%M%S)"
mkdir -p "${BK}"
cp -a "${COMPOSE_FILE}" "${BK}/"
for f in "${WEB_DIR}/conf.d/${SITE_DOMAIN}.conf" "${WEB_DIR}/conf.d/${IMG_DOMAIN}.conf"; do
  [ -f "${f}" ] && cp -a "${f}" "${BK}/" || true
done
docker inspect "${NGINX_CONTAINER}" > "${BK}/nginx.inspect.json" 2>/dev/null || true
log "已备份 docker-compose.yml 与站点 conf → ${BK}"

if [ "${SITE_ROOT}" = "${WEB_DIR}/hkmovie-site" ]; then
  MOUNT_SPEC="${SITE_ROOT}:${MOUNT_TARGET}"   # 写进 compose 时用相对路径
  MOUNT_LINE="./hkmovie-site:${MOUNT_TARGET}"
else
  MOUNT_SPEC="${SITE_ROOT}:${MOUNT_TARGET}"
  MOUNT_LINE="${SITE_ROOT}:${MOUNT_TARGET}"
fi

if grep -qF "${MOUNT_LINE}" "${COMPOSE_FILE}"; then
  log "compose 里已有 ${MOUNT_LINE} 挂载声明，跳过编辑"
else
  log "在 ${COMPOSE_FILE} 的 nginx 服务追加挂载：${MOUNT_LINE}"
  COMPOSE_TMP="${COMPOSE_FILE}.tmp-migrate.$$"
  awk -v line="      - ${MOUNT_LINE}" '
    /^  nginx:/ { in_nginx = 1 }
    /^  [A-Za-z0-9_.-]+:/ && !/^  nginx:/ { in_nginx = 0 }
    {
      print
      if (in_nginx && $0 ~ /^      - \.\/html:\/var\/www\/html/ && !done) {
        print line
        done = 1
      }
    }
  ' "${COMPOSE_FILE}" > "${COMPOSE_TMP}"
  if ! grep -qF "${MOUNT_LINE}" "${COMPOSE_TMP}"; then
    rm -f "${COMPOSE_TMP}"
    die "未能在 compose 的 nginx 服务里找到 ./html:/var/www/html 挂载行，放弃迁移（compose 未改动）"
  fi
  mv "${COMPOSE_TMP}" "${COMPOSE_FILE}"
fi

recover_old_container() {
  echo "✖ $1；恢复 compose 备份并重建旧容器" >&2
  cp -a "${BK}/$(basename "${COMPOSE_FILE}")" "${COMPOSE_FILE}"
  docker rm -f "${NGINX_CONTAINER}" >/dev/null 2>&1 || true
  if ( cd "${WEB_DIR}" && docker compose up -d --no-deps "${NGINX_CONTAINER}" >/dev/null 2>&1 ); then
    sleep 1
    echo "  已恢复旧容器（挂载不含父目录），旧站 HTTP $(http_code)（${LEGACY_DIR} 未改动）" >&2
  else
    echo "  ✖ 旧容器重建也失败，请立即人工检查：cd ${WEB_DIR} && docker compose up -d ${NGINX_CONTAINER}" >&2
  fi
  exit 1
}

log "注意：重建 nginx 会短暂中断该容器承载的所有站点，直到新容器就绪"
log "重建 nginx 容器以挂载父目录（旧站目录 ${LEGACY_DIR} 仍保留挂载，旧 conf 继续可用）"
docker rm -f "${NGINX_CONTAINER}" >/dev/null 2>&1 || true
if ! ( cd "${WEB_DIR}" && docker compose up -d --no-deps "${NGINX_CONTAINER}" ); then
  recover_old_container "新 nginx 容器启动失败"
fi

READY=0
for _i in $(seq 1 30); do
  if docker inspect -f '{{.State.Running}}' "${NGINX_CONTAINER}" 2>/dev/null | grep -qx 'true' \
    && docker exec "${NGINX_CONTAINER}" nginx -t >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done
[ "${READY}" = "1" ] || recover_old_container "新 nginx 容器未就绪"
container_has_mount || recover_old_container "新容器没有出现 ${MOUNT_TARGET} 挂载"

if [ "${MIGRATE_HTTP_CHECK}" = "1" ]; then
  CODE="${http_code}"
  [ "${CODE}" = "200" ] || recover_old_container "迁移容器后旧站探测失败（HTTP ${CODE}）"
  log "迁移容器后旧站仍由旧 conf 服务：HTTP ${CODE}"
fi

log "nginx 挂载迁移完成（${SITE_ROOT} → ${MOUNT_TARGET}）。旧站回滚方式：恢复 ${BK} 下的 conf 并 reload；旧目录 ${LEGACY_DIR} 始终保留"
