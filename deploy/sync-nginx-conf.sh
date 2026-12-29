#!/usr/bin/env bash
# 把仓库里的 nginx 站点配置同步到线上（需 root，由 deploy/sync.sh 调用）
#
# ── 为什么需要它 ──────────────────────────────────────────────
# ★ 2026-10-04 实际踩到的坑：deploy/nginx-static.conf 虽然早就收编入库
#   （注释里写着「此处收编入库」，见该文件头部），但**部署链路从不推它** ——
#   sync.sh 只推代码、跑 vps-deploy.sh，站点 conf 一直靠手工改。
#   后果：仓库里加了 map_hash_bucket_size，线上没有，于是新加的 include
#   让 nginx -t 直接失败（[emerg] could not build map_hash），
#   而那次失败又被静默吞掉（见下），线上带着一份**坏的磁盘配置**继续跑 ——
#   只要 nginx 容器重启，komari / jpstage / imgmove 会一起挂。
#
# ★ P0-02 起同时同步两份配置：
#   - 主域 <SITE_DOMAIN>.conf ← deploy/nginx-static.conf（root 指向 /var/www/hkmovie/current，
#     资源 try_files /current$uri /shared$uri）
#   - 图片子域 <IMG_DOMAIN>.conf ← deploy/nginx-img.conf（同一个父目录挂载）
#   二者依赖 deploy/migrate-site-layout.sh 已先完成（容器挂载父目录、current 存在），
#   缺失时这里直接报错，避免把站点指向还没挂载的路径。
#
# ── 它做什么（幂等）───────────────────────────────────────────
#   1. 确保 include 目录存在（调 setup-slug-redirects.sh --dir-only，含占位空表）
#   2. 用仓库模板渲染两个目标 conf（替换域名占位符）
#   3. 与线上比对：都一致就只做一次 nginx -t（快速返回，不做无谓 reload）
#   4. 有差异才：逐个备份 → 装新 → nginx -t → 失败则**全部自动回滚**并报错
#
# 用法（root）：
#   SITE_DOMAIN=hkmovie.yuurei.de bash deploy/sync-nginx-conf.sh
#   DRY_RUN=1 ... bash deploy/sync-nginx-conf.sh    # 只显示会改什么
set -euo pipefail

WEB_DIR="${WEB_DIR:-/home/web}"
SITE_ROOT="${SITE_ROOT:-${WEB_DIR}/hkmovie-site}"
CONF_DIR="${WEB_DIR}/conf.d"
SITE_DOMAIN="${SITE_DOMAIN:-hkmovie.yuurei.de}"
IMG_DOMAIN="${IMG_DOMAIN:-imgmove.yuurei.de}"
NGINX_CONTAINER="${NGINX_CONTAINER:-nginx}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SITE_TEMPLATE="${SCRIPT_DIR}/nginx-static.conf"
IMG_TEMPLATE="${SCRIPT_DIR}/nginx-img.conf"
DRY_RUN="${DRY_RUN:-0}"

log() { printf '▶ %s\n' "$*"; }
die() { printf '✖ %s\n' "$*" >&2; exit 1; }

if [ "${SYNC_NGINX_ALLOW_NON_ROOT:-0}" != "1" ] && [ "$(id -u)" -ne 0 ]; then
  die "请用 root 运行（sync.sh 会以 root 调用）"
fi
[ -f "${SITE_TEMPLATE}" ] || die "找不到模板 ${SITE_TEMPLATE}"
[ -f "${IMG_TEMPLATE}" ] || die "找不到模板 ${IMG_TEMPLATE}"
[ -d "${CONF_DIR}" ] || die "找不到 ${CONF_DIR}"
command -v docker >/dev/null 2>&1 || die "需要 docker"

# ---------- 0. 迁移前置守卫 ----------
# 新模板引用 /var/www/hkmovie（父目录挂载）；容器挂载与 current 由 migrate-site-layout.sh 准备。
if grep -qF '/var/www/hkmovie' "${SITE_TEMPLATE}"; then
  if [ ! -e "${SITE_ROOT}/current" ] && [ ! -L "${SITE_ROOT}/current" ]; then
    die "新 nginx 配置需要父目录布局，但 ${SITE_ROOT}/current 不存在：请先运行 deploy/migrate-site-layout.sh（sync.sh 会按顺序调用）"
  fi
  if ! docker inspect -f '{{range .Mounts}}{{.Destination}}|{{.Source}}{{"\n"}}{{end}}' "${NGINX_CONTAINER}" 2>/dev/null \
      | grep -qxF "/var/www/hkmovie|${SITE_ROOT}"; then
    die "nginx 容器还没有挂载 ${SITE_ROOT} → /var/www/hkmovie：请先运行 deploy/migrate-site-layout.sh（sync.sh 会按顺序调用）"
  fi
fi

# ---------- 1. include 目录与占位表 ----------
# 站点 conf 里是**精确路径** include，文件缺失时 nginx 起不来，
# 所以先保证目录与占位表存在（幂等）。
if [ -f "${SCRIPT_DIR}/setup-slug-redirects.sh" ]; then
  bash "${SCRIPT_DIR}/setup-slug-redirects.sh" --dir-only >/dev/null
else
  log "⚠️ 缺 setup-slug-redirects.sh，跳过 include 目录准备"
fi

# ---------- 2. 渲染两份目标 conf ----------
RENDERED_SITE="$(mktemp)"
RENDERED_IMG="$(mktemp)"
trap 'rm -f "${RENDERED_SITE}" "${RENDERED_IMG}"' EXIT
sed "s|__SITE_DOMAIN__|${SITE_DOMAIN}|g" "${SITE_TEMPLATE}" > "${RENDERED_SITE}"
sed "s|__IMG_DOMAIN__|${IMG_DOMAIN}|g" "${IMG_TEMPLATE}" > "${RENDERED_IMG}"

SITE_CONF="${CONF_DIR}/${SITE_DOMAIN}.conf"
IMG_CONF="${CONF_DIR}/${IMG_DOMAIN}.conf"

SITE_DIFF=1
IMG_DIFF=1
[ -f "${SITE_CONF}" ] && cmp -s "${RENDERED_SITE}" "${SITE_CONF}" && SITE_DIFF=0
[ -f "${IMG_CONF}" ] && cmp -s "${RENDERED_IMG}" "${IMG_CONF}" && IMG_DIFF=0

# ---------- 3. 都一致就早退 ----------
if [ "${SITE_DIFF}" = "0" ] && [ "${IMG_DIFF}" = "0" ]; then
  log "站点 conf 已是最新（${SITE_CONF}、${IMG_CONF}）"
  if ! docker exec "${NGINX_CONTAINER}" nginx -t >/dev/null 2>&1; then
    die "nginx 配置检查失败（配置虽未变，但磁盘上的配置是坏的，请立即排查）"
  fi
  exit 0
fi

if [ "${SITE_DIFF}" = "1" ]; then log "站点 conf 需要更新：${SITE_CONF}"; fi
if [ "${IMG_DIFF}" = "1" ]; then log "图片子域 conf 需要更新：${IMG_CONF}"; fi
if [ "${DRY_RUN}" = "1" ]; then
  if [ "${SITE_DIFF}" = "1" ]; then diff -u "${SITE_CONF}" "${RENDERED_SITE}" 2>/dev/null | head -60 || true; fi
  if [ "${IMG_DIFF}" = "1" ]; then diff -u "${IMG_CONF}" "${RENDERED_IMG}" 2>/dev/null | head -60 || true; fi
  log "DRY_RUN=1，未改动"
  exit 0
fi

# ---------- 4. 备份 → 安装 → 校验 → 失败回滚（两份一起回滚）----------
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_SITE="${SITE_CONF}.bak-conf-sync-${STAMP}"
BACKUP_IMG="${IMG_CONF}.bak-conf-sync-${STAMP}"
if [ "${SITE_DIFF}" = "1" ] && [ -f "${SITE_CONF}" ]; then cp -a "${SITE_CONF}" "${BACKUP_SITE}"; log "已备份 → ${BACKUP_SITE}"; fi
if [ "${IMG_DIFF}" = "1" ] && [ -f "${IMG_CONF}" ]; then cp -a "${IMG_CONF}" "${BACKUP_IMG}"; log "已备份 → ${BACKUP_IMG}"; fi
if [ "${SITE_DIFF}" = "1" ] && [ ! -f "${SITE_CONF}" ]; then log "线上还没有主域 conf，本次为新建"; fi
if [ "${IMG_DIFF}" = "1" ] && [ ! -f "${IMG_CONF}" ]; then log "线上还没有图片子域 conf，本次为新建"; fi

restore_conf() { # <conf> <backup> <existed:0|1>
  local conf="$1" bak="$2" existed="$3"
  if [ "${existed}" = "1" ]; then
    cp -a "${bak}" "${conf}"
    printf '  已回滚 %s ← %s\n' "${conf}" "${bak}" >&2
  else
    rm -f "${conf}"
    printf '  已删除新建的 conf：%s\n' "${conf}" >&2
  fi
}

if [ "${SITE_DIFF}" = "1" ]; then cp -a "${RENDERED_SITE}" "${SITE_CONF}"; fi
if [ "${IMG_DIFF}" = "1" ]; then cp -a "${RENDERED_IMG}" "${IMG_CONF}"; fi

if docker exec "${NGINX_CONTAINER}" nginx -t 2>&1 | sed 's/^/    /'; then
  docker exec "${NGINX_CONTAINER}" nginx -s reload
  log "已安装并 reload（主域 sha1 $(sha1sum < "${SITE_CONF}" | cut -c1-12)，图片子域 sha1 $(sha1sum < "${IMG_CONF}" | cut -c1-12)）"
else
  printf '✖ nginx 配置检查失败，回滚本次改动的 conf\n' >&2
  if [ "${SITE_DIFF}" = "1" ]; then
    if [ -f "${BACKUP_SITE}" ]; then restore_conf "${SITE_CONF}" "${BACKUP_SITE}" 1; else restore_conf "${SITE_CONF}" "" 0; fi
  fi
  if [ "${IMG_DIFF}" = "1" ]; then
    if [ -f "${BACKUP_IMG}" ]; then restore_conf "${IMG_CONF}" "${BACKUP_IMG}" 1; else restore_conf "${IMG_CONF}" "" 0; fi
  fi
  # 回滚后必须仍是好的；若连回滚都救不回来，就明确喊出来
  docker exec "${NGINX_CONTAINER}" nginx -t >/dev/null 2>&1 \
    || printf '  ✖ 回滚后配置仍不通过，请立即人工介入\n' >&2
  exit 1
fi
