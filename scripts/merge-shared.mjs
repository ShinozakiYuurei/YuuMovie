#!/usr/bin/env node
/**
 * 跨版本保留旧哈希资源 + 回收（P0-02）
 *
 * 背景：站点切成 releases/<id>/ + current 原子指针后，旧版本虽然还留在 releases/ 里，
 * 但浏览器 / 反向代理 / 旧 HTML 仍在请求上一版的哈希资源（/_next/static/*、/posters/*、
 * /fonts/*、/og/*、/cinemas/*）。nginx 对这些路径用：
 *     try_files /current$uri /shared$uri =404;
 * 新版有的走 current，新版没有的（旧哈希、已下画影片的海报、旧分享卡）落到 shared/。
 *
 * 本脚本在**01 发布前校验通过之后、current 切换之前**运行：
 *   1. 把新 release 的以下资源目录硬链接进 shared/（同文件系统零拷贝；shared 已存在的
 *      同名文件保持不动，避免旧版覆盖新版 —— 服务时 current 优先，所以新版内容始终生效）：
 *        _next/static  posters  cinemas  fonts  og
 *   2. 维护 shared/.shared-index.json：记录每个文件最后一次出现在当前版本的时刻。
 *   3. 回收：某文件已不在本版 current，且距离最后一次出现超过 retention-days（默认 30 天）
 *      才从 shared 删除。旧 HTML 可能被浏览器/中间缓存引用多久无法精确知道，30 天是保守值。
 *
 * 注意：硬链接只发生在 shared 与 release 之间；本脚本**不会改动 release 目录内容**，
 * 也不会把旧文件拷进新 release —— 新 release 必须自给自足（01 校验据此判定）。
 *
 * 用法：
 *   node scripts/merge-shared.mjs --root <SITE_ROOT> --release <release-id>
 *        [--retention-days 30] [--now <epoch-ms>] [--no-gc]
 */
import fs from 'node:fs';
import path from 'node:path';

export const ASSET_DIRS = ['_next/static', 'posters', 'cinemas', 'fonts', 'og'];
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function die(msg) {
  console.error(`✖ merge-shared: ${msg}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const root = path.resolve(String(args.root || process.env.SITE_ROOT || '/home/web/hkmovie-site'));
const releaseId = typeof args.release === 'string' ? args.release : '';
if (!RELEASE_ID_RE.test(releaseId)) die(`缺少或非法的 --release：${args.release}`);
const releaseDir = path.join(root, 'releases', releaseId);
const sharedDir = path.join(root, 'shared');
if (!fs.existsSync(releaseDir) || !fs.statSync(releaseDir).isDirectory()) {
  die(`release 目录不存在：${releaseDir}`);
}
const retentionDays = args['retention-days'] !== undefined ? Number(args['retention-days']) : 30;
const now = args.now !== undefined ? Number(args.now) : Date.now();
const noGc = args['no-gc'] === true || args['no-gc'] === '1';
if (!Number.isFinite(now)) die('--now 需要 epoch 毫秒');
if (!Number.isFinite(retentionDays) || retentionDays < 0) die('--retention-days 需要非负数');

function walkFiles(dir, acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, acc);
    else if (ent.isFile()) acc.push(p);
  }
  return acc;
}

function relKey(abs) {
  return path.relative(releaseDir, abs).split(path.sep).join('/');
}

fs.mkdirSync(sharedDir, { recursive: true });

// ---------- 1. 盘点新 release 的资源文件 ----------
const releaseRel = new Set();
const releaseFiles = []; // { rel, src }
for (const assetDir of ASSET_DIRS) {
  const absDir = path.join(releaseDir, assetDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
  for (const f of walkFiles(absDir)) {
    const rel = relKey(f);
    releaseRel.add(rel);
    releaseFiles.push({ rel, src: f });
  }
}

// ---------- 2. 读旧索引，补齐 shared 现状 ----------
const indexFile = path.join(sharedDir, '.shared-index.json');
let index = { version: 1, files: {} };
if (fs.existsSync(indexFile)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === 'object') {
      index = parsed;
    }
  } catch (e) {
    console.error(`  ⚠️ shared/.shared-index.json 无法解析（${e.message}），按空索引重建`);
  }
}
const lastSeen = index.files;

// shared 里已有、索引里没有的文件（例如首次迁移时由迁移脚本种入）：从现在开始计保留期
let adopted = 0;
for (const assetDir of ASSET_DIRS) {
  const absDir = path.join(sharedDir, assetDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
  for (const f of walkFiles(absDir)) {
    const rel = path.relative(sharedDir, f).split(path.sep).join('/');
    if (!(rel in lastSeen)) {
      lastSeen[rel] = now;
      adopted++;
    }
  }
}

// ---------- 3. 把新 release 的资源硬链接进 shared（已存在的不覆盖） ----------
let linked = 0;
let kept = 0;
let copyFallback = 0;
for (const { rel, src } of releaseFiles) {
  // 双保险：rel 必须落在允许的资源目录下，杜绝越界写
  if (!ASSET_DIRS.some((d) => rel === d || rel.startsWith(d + '/'))) {
    die(`资源路径越界：${rel}`);
  }
  const dst = path.join(sharedDir, ...rel.split('/'));
  if (fs.existsSync(dst)) {
    kept++;
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
      fs.linkSync(src, dst);
      linked++;
    } catch (e) {
      if (e && (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'ENOTSUP')) {
        fs.copyFileSync(src, dst);
        copyFallback++;
      } else {
        throw e;
      }
    }
  }
  lastSeen[rel] = now;
}

// ---------- 4. 回收 ----------
const gcDeleted = [];
let gcSkipped = 0;
if (!noGc && retentionDays > 0) {
  const maxAgeMs = retentionDays * 86400 * 1000;
  for (const rel of Object.keys(lastSeen)) {
    if (releaseRel.has(rel)) continue; // 本版仍在用
    const seenAt = Number(lastSeen[rel]);
    if (Number.isFinite(seenAt) && now - seenAt <= maxAgeMs) {
      gcSkipped++;
      continue;
    }
    const abs = path.join(sharedDir, ...rel.split('/'));
    try {
      const st = fs.lstatSync(abs);
      if (st.isFile()) fs.unlinkSync(abs);
    } catch {
      /* 已经不存在：只清索引 */
    }
    delete lastSeen[rel];
    gcDeleted.push(rel);
  }
}

// 清理索引里指向已不存在文件的条目
for (const rel of Object.keys(lastSeen)) {
  const abs = path.join(sharedDir, ...rel.split('/'));
  if (!fs.existsSync(abs)) delete lastSeen[rel];
}

// ---------- 5. 写索引（原子替换） ----------
const nextIndex = {
  version: 1,
  updatedAt: new Date(now).toISOString(),
  files: lastSeen,
};
const tmp = `${indexFile}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(nextIndex, null, 1) + '\n', 'utf8');
fs.renameSync(tmp, indexFile);

console.log(
  JSON.stringify({
    ok: true,
    root,
    release: releaseId,
    assetsInRelease: releaseFiles.length,
    linked,
    keptExisting: kept,
    copyFallback,
    adoptedExisting: adopted,
    gcDeleted: gcDeleted.length,
    gcSkipped,
    retentionDays,
    indexed: Object.keys(lastSeen).length,
  })
);
