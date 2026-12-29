#!/usr/bin/env node
/**
 * 发布前产物完整性校验（P0-01）
 *
 * 由 deploy/rebuild-static.sh 在 `npm run build` 完成后、**合并 shared 旧资源与切换 current 之前**调用：
 * 被校验的是这一版自己的 staging 目录（--out-dir，P0-02 后为 releases/.staging-<id>），
 * 基线是 current 指向的上一版 release（--site-dir）。任何一项硬性检查不过就以非零退出，
 * rebuild-static.sh 在 set -e 下随之中止并清理 staging，线上 current 保持上一版不动。
 *
 * 检查内容：
 *   1. 入口页：首页 / /showing/ / /upcoming/ / /cinema/ 存在、非空、未被截断，且带预期链接
 *   2. 列表链接：列表页链到的电影页、戏院页在 out/ 里真实存在
 *   3. 样本页：抽检电影详情页与各院线戏院页，确认标题 / 面包屑等主体结构完整
 *   4. JS/CSS/图片：扫描全部 HTML（以及 CSS 内的 url()），确认引用的本地资源（含同源
 *      / imgmove 子域的 /posters、/og、/cinemas、字体）都存在且非空
 *   5. 场次数据：从戏院详情页里内嵌的场次 payload 统计每家戏院的场次数，与 data/ 中
 *      真实有效的场次对账（既不能少，也不能多出已过期的）
 *   6. 与上一版对比：优先读上一版站点里的 .publish-stats.json（含每家戏院各场 startAt 时间）；
 *      没有（首次引入本校验）则从上一版站点 HTML 解析各戏院场次 startAt 时间。
 *      逐院线、逐戏院、全站比较时，以「上版场次在当前时刻仍有效（startAt >= 现在）」为基准：
 *      - 上版仍有 ≥1 场未开映而本版清零（哪怕上版只有 1–4 场、本版戏院页仍在）→ 判定失败；
 *      - 上版场次已自然过期（startAt < 现在）→ 不计入对比，允许本版为 0；
 *      - 上版仍有效场次 ≥20 且本版不足 40% → 判定失败；
 *      - 院线戏院页数量（上版有、本版 0）仍单独检查。
 *      非空旧站若既读不到清单、也解析不出任何戏院页基线：默认中止并提示显式覆盖，
 *      不再静默跳过。
 *   7. 通过后把本版统计（含各戏院场次 startAt 时间）写入 out/.publish-stats.json，
 *      随站点一起发布，供下次对比；场次时间用于区分「被抓空」与「自然过期」。
 *
 * 应急开关：ALLOW_PREV_DROP=1（或 --allow-prev-drop）可显式跳过第 6 项数量对比
 * （例如某院线确实永久结业、需要放行一次时），仍会执行其余所有检查并打印警告；
 * 非空旧站无法解析基线时也必须显式设置它才能放行。
 *
 * 用法：
 *   node scripts/verify-publish.mjs --app-dir /opt/hk-movie --site-dir /home/web/html \
 *     --site-url https://hkmovie.yuurei.de --poster-origin https://imgmove.yuurei.de \
 *     --build-started-ms 1790000000000
 */
import fs from 'node:fs';
import path from 'node:path';
import { cinemaExclusions } from '../lib/cinema-exclusions.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = '1';
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const appDir = path.resolve(args['app-dir'] || process.env.APP_DIR || process.cwd());
const outDir = path.resolve(args['out-dir'] || path.join(appDir, 'out'));
const dataDir = path.resolve(args['data-dir'] || process.env.DATA_DIR || path.join(appDir, 'data'));
const siteDir = path.resolve(args['site-dir'] || process.env.SITE_DIR || '/home/web/hkmovie-site/current');
const siteUrl = args['site-url'] || process.env.SITE_URL || '';
const posterOrigin = args['poster-origin'] || process.env.POSTER_ORIGIN || '';
const buildStartedArg = Number(args['build-started-ms'] || process.env.PUBLISH_BUILD_STARTED_MS || 0);
const buildStartedMs = Number.isFinite(buildStartedArg) && buildStartedArg > 0 ? buildStartedArg : Date.now();
const allowPrevDrop =
  args['allow-prev-drop'] === '1' || process.env.ALLOW_PREV_DROP === '1' || process.env.ALLOW_PREV_DROP === 'true';

// 与 lib/data.ts 的读取层保持一致：英皇灣仔總部（57001）不是放映戏院，不生成戏院页。
// 构建时按 Date.now() 过滤场次；校验晚于构建开始，给时钟/秒级边界留 2 分钟容差。
const BUILD_BOUND_TOLERANCE_MS = 120_000;
// 判定「整条院线/戏院被清空或断崖下跌」的阈值（均按上版在当前时刻仍有效的场次计算）
const ZERO_CLEAR_MIN_STILL_LIVE = 1; // 上版仍有 ≥1 场未开映 → 本版 0 场：判失败（覆盖 1–4 场小样本）
const DROP_MIN_PREV = 20; // 上版仍有效 ≥ 20 场才做比例检查，避免小样本误报
const DROP_MAX_RATIO = 0.4; // 低于上版仍有效场次的 40%（跌幅 > 60%）判失败
const TOTAL_DROP_MIN_PREV = 50;
const TOTAL_DROP_MAX_RATIO = 0.5;
const SAMPLE_LIMIT = 12;

const errors = [];
const warnings = [];
const fail = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);
const log = (msg) => console.log(`  ${msg}`);

const ASSET_EXTS = new Set([
  '.css',
  '.js',
  '.mjs',
  '.webp',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.avif',
  '.woff',
  '.woff2',
]);
const IMAGE_EXTS = new Set(['.webp', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.avif']);

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    fail(`无法读取数据文件 ${p}：${e.message}`);
    return null;
  }
}
function walk(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}
function uniq(arr) {
  return [...new Set(arr)];
}
function pct(a, b) {
  if (!b) return '0';
  return ((a / b) * 100).toFixed(1);
}
function previewList(list, max = 8) {
  const shown = list.slice(0, max).join('、');
  return list.length > max ? `${shown} 等 ${list.length} 项` : shown;
}

/**
 * 提取戏院详情页内嵌的所有场次 startAt 时间（epoch ms，异常时间记为 Infinity）
 *
 * Next 静态导出的 RSC payload 把场次字段序列化为 \"startAt\":\"...\"（JSON 字符串再转义），
 * 个别构建/转义形式下也可能出现未转义的 "startAt":"..."。两种都认，取数量较多的一组。
 * 2026-10-11 构建的 39 家戏院页实测：提取数量与 data/shows.json 中构建时刻仍有效的场次
 * 逐家完全相等（合计 255 = 255）；2026-12-26 只读抽查线上 broadway-1 页同样命中 238 条。
 */
function extractStartTimes(html) {
  let best = [];
  for (const re of [/\\"startAt\\":\\"([^"\\]+)\\"/g, /"startAt":"([^"]+)"/g]) {
    const found = [];
    let m;
    while ((m = re.exec(html))) found.push(m[1]);
    if (found.length > best.length) best = found;
  }
  return best
    .map((v) => {
      const t = Date.parse(v);
      return Number.isFinite(t) ? t : Infinity;
    })
    .sort((a, b) => a - b);
}

/** 与 lib/live.ts 的 isLiveShow 同一规则 */
function isLiveShow(startAt, nowMs) {
  if (nowMs == null) return true;
  if (!startAt) return false;
  const t = Date.parse(startAt);
  if (!Number.isFinite(t)) return true; // 时间异常的场次构建时保留
  return t >= nowMs;
}

function extractHrefTargets(html, prefix) {
  const out = [];
  const re = /href="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const href = m[1];
    if (href.startsWith(prefix)) {
      const rest = href.slice(prefix.length).split(/[/?#]/)[0];
      if (rest) out.push(rest);
    }
  }
  return uniq(out);
}

function h1Text(html) {
  const m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (!m) return '';
  return m[1]
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function sampleEvenly(list, max) {
  if (list.length <= max) return [...list];
  const picked = new Set();
  for (let i = 0; i < max; i++) {
    picked.add(Math.round((i * (list.length - 1)) / (max - 1)));
  }
  return [...picked].sort((a, b) => a - b).map((i) => list[i]);
}

console.log(`▶ 发布前产物完整性校验`);
console.log(`  APP_DIR=${appDir}`);
console.log(`  OUT_DIR=${outDir}`);
console.log(`  DATA_DIR=${dataDir}`);
console.log(`  SITE_DIR=${siteDir}`);
console.log(`  构建开始=${new Date(buildStartedMs).toISOString()}`);

// ---------------------------------------------------------------------------
// 0. 基础前提
// ---------------------------------------------------------------------------
if (!isDir(outDir)) {
  console.error(`✖ 构建产物目录不存在：${outDir}`);
  process.exit(1);
}
const outFiles = walk(outDir);
const htmlFiles = outFiles.filter((f) => f.endsWith('.html'));
if (htmlFiles.length === 0) fail(`构建产物里没有任何 HTML 文件（${outDir}）`);

const movies = readJson(path.join(dataDir, 'movies.json'));
const shows = readJson(path.join(dataDir, 'shows.json'));
const cinemasRaw = readJson(path.join(dataDir, 'cinemas.json'));
if (!Array.isArray(movies)) fail('data/movies.json 不是数组或读取失败');
if (!Array.isArray(shows)) fail('data/shows.json 不是数组或读取失败');
if (!Array.isArray(cinemasRaw)) fail('data/cinemas.json 不是数组或读取失败');
if (errors.length) {
  for (const e of errors) console.error(`  ✖ ${e}`);
  process.exit(1);
}
for (const cinema of cinemasRaw) {
  if (cinemaExclusions.has(cinema?.id)) {
    log([cinema.id, cinema.nameZh, cinemaExclusions.get(cinema.id)].join(' '));
  }
}
const cinemaList = cinemasRaw.filter((c) => c && c.id && !cinemaExclusions.has(c.id));
const cinemaById = new Map(cinemaList.map((c) => [c.id, c]));
const expectedCinemaIds = cinemaList.map((c) => c.id);

// ---------------------------------------------------------------------------
// 1. 入口页：存在、非空、未截断
// ---------------------------------------------------------------------------
const entryPages = [
  { rel: 'index.html', label: '首页' },
  { rel: 'showing/index.html', label: '上映列表' },
  { rel: 'upcoming/index.html', label: '待映列表' },
  { rel: 'cinema/index.html', label: '戏院列表' },
];
const entryHtml = new Map();
for (const ep of entryPages) {
  const p = path.join(outDir, ep.rel);
  if (!isFile(p)) {
    fail(`${ep.label}缺失：out/${ep.rel}`);
    continue;
  }
  const text = readText(p) || '';
  entryHtml.set(ep.rel, text);
  if (Buffer.byteLength(text) < 1024) {
    fail(`${ep.label}内容过短（${Buffer.byteLength(text)} 字节）：out/${ep.rel}`);
  }
  if (!/<html[\s>]/i.test(text) || !/<\/html>/i.test(text)) {
    fail(`${ep.label}不是完整 HTML（缺 <html> 或 </html>）：out/${ep.rel}`);
  }
}

// 截断检查：全站 HTML 都应正常收尾
const truncated = [];
for (const f of htmlFiles) {
  const text = readText(f) || '';
  if (!text || !/<\/html>/i.test(text)) {
    truncated.push(path.relative(outDir, f));
  }
}
if (truncated.length) {
  fail(`有 ${truncated.length} 个 HTML 文件结尾缺少 </html>（疑似写出不完整）：${previewList(truncated)}`);
}
log(`入口页：首页 / showing / upcoming / cinema 均存在，共 ${htmlFiles.length} 个 HTML`);

const homeText = entryHtml.get('index.html') || '';
if (homeText) {
  for (const need of ['/showing', '/upcoming', '/cinema']) {
    if (!homeText.includes(`href="${need}`)) fail(`首页缺少到 ${need} 的导航链接`);
  }
  if (!/href="\/movie\/[^"/]+\//.test(homeText)) fail('首页没有任何电影链接');
}

// ---------------------------------------------------------------------------
// 2/3. 列表链接完整 + 电影/戏院样本页
// ---------------------------------------------------------------------------
function checkListPage(rel, label, linkKind, options = {}) {
  const text = entryHtml.get(rel);
  if (!text) return [];
  const prefix = linkKind === 'movie' ? '/movie/' : '/cinema/';
  const ids = extractHrefTargets(text, prefix);
  if (options.required && ids.length === 0) {
    fail(`${label}里没有任何 ${prefix}<id>/ 链接（列表为空或不完整）`);
  }
  const missing = [];
  for (const id of ids) {
    const target =
      linkKind === 'movie'
        ? path.join(outDir, 'movie', id, 'index.html')
        : path.join(outDir, 'cinema', id, 'index.html');
    if (!isFile(target) || fs.statSync(target).size === 0) missing.push(id);
  }
  if (missing.length) {
    fail(`${label}有 ${missing.length} 个链接指向不存在的页面：${previewList(missing)}`);
  }
  return ids;
}

const hasUpcomingMovies = movies.some((m) => m && m.status === 'upcoming');
const showingSlugs = checkListPage('showing/index.html', '上映列表', 'movie', { required: true });
const upcomingSlugs = checkListPage('upcoming/index.html', '待映列表', 'movie', { required: hasUpcomingMovies });
// Check the styles actually linked by the cinema page, not unrelated CSS chunks.
const cinemaHtml = readText(path.join(outDir, 'cinema/index.html')) || '';
const cinemaStyles = [...cinemaHtml.matchAll(/href="(\/_next\/static\/css\/[^"?]+\.css)/g)]
  .map((match) => readText(path.join(outDir, match[1])) || '')
  .join('\n');
if (!cinemaStyles.includes('CinemaGuideDialog_seatTip__') || !cinemaStyles.includes('--guide-accent:')) {
  fail('Missing cinema guide styles in the cinema page CSS');
}

const listedCinemaIds = checkListPage('cinema/index.html', '戏院列表', 'cinema', { required: true });

// 电影页目录盘点
const movieDir = path.join(outDir, 'movie');
const builtMovieDirs = isDir(movieDir)
  ? uniq(
      fs
        .readdirSync(movieDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && isFile(path.join(movieDir, e.name, 'index.html')))
        .map((e) => e.name)
    )
  : [];
if (builtMovieDirs.length === 0) fail('没有任何电影详情页（out/movie 为空）');

// 电影样本：从上映 + 待映列表链接里均匀抽检
const allLinkedSlugs = uniq([...showingSlugs, ...upcomingSlugs]);
const movieSamples = sampleEvenly(allLinkedSlugs, SAMPLE_LIMIT);
for (const slug of movieSamples) {
  const f = path.join(movieDir, slug, 'index.html');
  const text = readText(f);
  if (!text) {
    fail(`电影样本页不存在：out/movie/${slug}/index.html`);
    continue;
  }
  if (text.length < 1500) fail(`电影样本页内容过短（${text.length} 字节）：/movie/${slug}/`);
  if (!h1Text(text)) fail(`电影样本页缺少非空 <h1>：/movie/${slug}/`);
  if (!/<title[^>]*>[^<]+<\/title>/i.test(text)) fail(`电影样本页缺少 <title>：/movie/${slug}/`);
  if (!text.includes('data-page-nav=')) fail(`电影样本页缺少归属标记 data-page-nav：/movie/${slug}/`);
}
log(`列表链接：上映 ${showingSlugs.length} 部、待映 ${upcomingSlugs.length} 部、戏院 ${listedCinemaIds.length} 间，链接目标均存在`);
log(`电影样本：抽检 ${movieSamples.length}/${allLinkedSlugs.length} 页结构正常`);

// 戏院页完整性：data/cinemas.json（剔除不生成页面的总部）与 out/cinema/、戏院列表链接三方一致
const cinemaDirRoot = path.join(outDir, 'cinema');
const builtCinemaDirs = isDir(cinemaDirRoot)
  ? uniq(
      fs
        .readdirSync(cinemaDirRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && isFile(path.join(cinemaDirRoot, e.name, 'index.html')))
        .map((e) => e.name)
    )
  : [];
const builtCinemaSet = new Set(builtCinemaDirs);
const listedCinemaSet = new Set(listedCinemaIds);
const missingCinemaPages = expectedCinemaIds.filter((id) => !builtCinemaSet.has(id));
if (missingCinemaPages.length) {
  fail(`data 中有 ${missingCinemaPages.length} 间戏院没有生成详情页：${previewList(missingCinemaPages)}`);
}
const notInList = expectedCinemaIds.filter((id) => !listedCinemaSet.has(id));
if (notInList.length) {
  fail(`有 ${notInList.length} 间戏院的详情页没有出现在戏院列表里：${previewList(notInList)}`);
}
const extraBuilt = builtCinemaDirs.filter((id) => !cinemaById.has(id));
if (extraBuilt.length) {
  fail(`产物里有 ${extraBuilt.length} 个戏院页不在 data/cinemas.json 中（残留或错误页面）：${previewList(extraBuilt)}`);
}
const linkedMissingBuilt = listedCinemaIds.filter((id) => !builtCinemaSet.has(id));
if (linkedMissingBuilt.length) {
  fail(`戏院列表链接到不存在的戏院页：${previewList(linkedMissingBuilt)}`);
}

// 戏院样本：每条院线至少抽 1 间 + 全局均匀抽样，检查页面主体结构
const firstCinemaBySource = new Map();
for (const c of cinemaList) {
  if (!firstCinemaBySource.has(c.source)) firstCinemaBySource.set(c.source, c.id);
}
const cinemaSampleSet = new Set([
  ...firstCinemaBySource.values(),
  ...sampleEvenly(builtCinemaDirs, SAMPLE_LIMIT),
]);
for (const id of cinemaSampleSet) {
  const f = path.join(cinemaDirRoot, id, 'index.html');
  const text = readText(f);
  if (!text) {
    fail(`戏院样本页不存在：/cinema/${id}/`);
    continue;
  }
  if (text.length < 1000) fail(`戏院样本页内容过短（${text.length} 字节）：/cinema/${id}/`);
  if (!h1Text(text)) fail(`戏院样本页缺少非空 <h1>：/cinema/${id}/`);
  if (!/<title[^>]*>[^<]+<\/title>/i.test(text)) fail(`戏院样本页缺少 <title>：/cinema/${id}/`);
  if (!text.includes('data-page-nav="cinema"')) fail(`戏院样本页缺少归属标记 data-page-nav="cinema"：/cinema/${id}/`);
}
log(`戏院页：data ${expectedCinemaIds.length} 间 = 产出 ${builtCinemaDirs.length} 页 = 列表链接 ${listedCinemaIds.length} 间；抽检 ${cinemaSampleSet.size} 页结构正常`);

// ---------------------------------------------------------------------------
// 4. JS / CSS / 图片等本地资源引用
// ---------------------------------------------------------------------------
const origins = new Set();
for (const raw of [siteUrl, posterOrigin]) {
  if (!raw) continue;
  try {
    origins.add(new URL(raw).origin);
  } catch {
    /* 忽略非法配置，按相对路径处理 */
  }
}

function resolveLocalAsset(raw) {
  let u = String(raw || '').trim().replace(/&amp;/g, '&');
  if (!u) return null;
  if (/^(data|mailto|javascript|tel|blob):/i.test(u) || u.startsWith('#')) return null;
  if (u.startsWith('//')) return null;
  if (/^https?:\/\//i.test(u)) {
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      return null;
    }
    if (!origins.has(parsed.origin)) return null;
    u = parsed.pathname + parsed.search;
  } else if (!u.startsWith('/')) {
    return null;
  }
  u = u.split('#')[0].split('?')[0];
  try {
    u = decodeURIComponent(u);
  } catch {
    /* 保留原样 */
  }
  return u || null;
}

const assetRefs = {
  css: new Set(),
  js: new Set(),
  img: new Set(),
  font: new Set(),
};
const missingAssets = new Map(); // relPath -> Set(referrer)
let checkedAssetRefs = 0;

function checkAsset(raw, referrer) {
  const u = resolveLocalAsset(raw);
  if (!u) return;
  const ext = path.extname(u).toLowerCase();
  if (!ASSET_EXTS.has(ext)) return;
  checkedAssetRefs++;
  const rel = u.replace(/^\/+/, '');
  const abs = path.resolve(outDir, rel);
  const relOut = path.relative(outDir, abs);
  if (relOut.startsWith('..') || path.isAbsolute(relOut)) {
    fail(`产生越界的资源引用 ${raw}（来自 ${referrer}）`);
    return;
  }
  const category =
    ext === '.css'
      ? 'css'
      : ext === '.js' || ext === '.mjs'
        ? 'js'
        : IMAGE_EXTS.has(ext)
          ? 'img'
          : 'font';
  assetRefs[category].add(u);
  if (!isFile(abs) || fs.statSync(abs).size === 0) {
    if (!missingAssets.has(u)) missingAssets.set(u, new Set());
    missingAssets.get(u).add(referrer);
  }
}

const attrRe = /(?:href|src)="([^"]+)"/gi;
const srcsetRe = /(?:srcset|imagesrcset)="([^"]+)"/gi;
const metaTagRe = /<meta\b[^>]*>/gi;
for (const f of htmlFiles) {
  const text = readText(f) || '';
  const referrer = path.relative(outDir, f).replace(/\\/g, '/');
  let m;
  attrRe.lastIndex = 0;
  while ((m = attrRe.exec(text))) checkAsset(m[1], referrer);
  srcsetRe.lastIndex = 0;
  while ((m = srcsetRe.exec(text))) {
    for (const part of m[1].split(',')) {
      const cand = part.trim().split(/\s+/)[0];
      if (cand) checkAsset(cand, referrer);
    }
  }
  metaTagRe.lastIndex = 0;
  while ((m = metaTagRe.exec(text))) {
    const tag = m[0];
    if (!/(?:property|name)="(?:og:image|twitter:image)"/i.test(tag)) continue;
    const cm = tag.match(/content="([^"]+)"/i);
    if (cm) checkAsset(cm[1], referrer);
  }
}

// CSS 文件内部的 url(...) 引用（字体、图片）
let checkedCssUrls = 0;
for (const f of outFiles.filter((p) => p.endsWith('.css'))) {
  const text = readText(f) || '';
  const referrer = path.relative(outDir, f).replace(/\\/g, '/');
  for (const m of text.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)) {
    const raw = (m[2] || '').trim();
    if (!raw) continue;
    const u = resolveLocalAsset(raw);
    if (!u) continue;
    const ext = path.extname(u).toLowerCase();
    if (!ASSET_EXTS.has(ext)) continue;
    checkedCssUrls++;
    const category =
      ext === '.css'
        ? 'css'
        : ext === '.js' || ext === '.mjs'
          ? 'js'
          : IMAGE_EXTS.has(ext)
            ? 'img'
            : 'font';
    assetRefs[category].add(u);
    const abs = path.resolve(outDir, u.replace(/^\/+/, ''));
    if (!isFile(abs) || fs.statSync(abs).size === 0) {
      if (!missingAssets.has(u)) missingAssets.set(u, new Set());
      missingAssets.get(u).add(referrer);
    }
  }
}

if (assetRefs.css.size === 0) fail('全站 HTML 没有引用任何 CSS 文件');
if (assetRefs.js.size === 0) fail('全站 HTML 没有引用任何 JS 文件');
if (assetRefs.img.size === 0) fail('全站 HTML 没有引用任何本地图片资源');
if (missingAssets.size) {
  const list = [...missingAssets.entries()]
    .slice(0, 20)
    .map(([u, refs]) => `${u}（被 ${previewList([...refs].slice(0, 3), 3)} 引用）`);
  fail(
    `有 ${missingAssets.size} 个被引用的本地资源缺失或为空：${list.join('；')}${missingAssets.size > 20 ? ' …' : ''}`
  );
}
log(
  `资源引用：CSS ${assetRefs.css.size} 个 / JS ${assetRefs.js.size} 个 / 图片 ${assetRefs.img.size} 个 / 字体 ${assetRefs.font.size} 个` +
    `（共核对 ${checkedAssetRefs} 处 HTML 引用 + ${checkedCssUrls} 处 CSS url()），缺失 ${missingAssets.size} 个`
);

// ---------------------------------------------------------------------------
// 5. 场次数据对账：out 戏院页内嵌场次 vs data/shows.json
// ---------------------------------------------------------------------------
const nowMs = Date.now();
const liveMinByCinema = new Map();
const liveMaxByCinema = new Map();
let totalLiveMin = 0;
let totalLiveMax = 0;
for (const s of shows) {
  if (!s || !s.movieId || !s.cinemaId) continue;
  if (isLiveShow(s.startAt, nowMs)) {
    liveMinByCinema.set(s.cinemaId, (liveMinByCinema.get(s.cinemaId) || 0) + 1);
    totalLiveMin++;
  }
  if (isLiveShow(s.startAt, buildStartedMs - BUILD_BOUND_TOLERANCE_MS)) {
    liveMaxByCinema.set(s.cinemaId, (liveMaxByCinema.get(s.cinemaId) || 0) + 1);
    totalLiveMax++;
  }
}

const embeddedByCinema = new Map();
const embeddedStartsByCinema = new Map();
const cinemaHtmlCache = new Map();
for (const id of expectedCinemaIds) {
  const f = path.join(cinemaDirRoot, id, 'index.html');
  if (!isFile(f)) continue; // 缺页已在上面报错
  const html = readText(f) || '';
  cinemaHtmlCache.set(id, html);
  const starts = extractStartTimes(html);
  const actual = starts.length;
  embeddedByCinema.set(id, actual);
  embeddedStartsByCinema.set(id, starts);
  const expMin = liveMinByCinema.get(id) || 0;
  const expMax = liveMaxByCinema.get(id) || 0;
  if (actual < expMin) {
    fail(`戏院 ${id} 页面内场次 ${actual} 少于当前仍有效的 ${expMin} 场（场次数据缺失）`);
  } else if (actual > expMax) {
    fail(`戏院 ${id} 页面内场次 ${actual} 多于构建时应有的 ${expMax} 场（含已过期或来源不明的场次）`);
  }
}
const totalEmbedded = [...embeddedByCinema.values()].reduce((a, b) => a + b, 0);
if (totalLiveMin === 0 || totalEmbedded === 0) {
  fail(`产物中没有任何仍有效的场次（页面内嵌 ${totalEmbedded} 场，data 当前有效 ${totalLiveMin} 场），疑似空场次发布`);
} else if (totalEmbedded < totalLiveMin) {
  fail(`页面内嵌总场次 ${totalEmbedded} 少于 data 当前有效总场次 ${totalLiveMin}`);
} else if (totalEmbedded > totalLiveMax) {
  fail(`页面内嵌总场次 ${totalEmbedded} 多于构建时应有总场次 ${totalLiveMax}`);
}
log(`场次对账：页面内嵌 ${totalEmbedded} 场 / data 当前有效 ${totalLiveMin} 场 / 构建时上限 ${totalLiveMax} 场`);

// 本版统计（按戏院、按院线）
const perCinema = {};
const perSource = {};
for (const c of cinemaList) {
  const src = c.source || String(c.id).split('-')[0];
  const cnt = embeddedByCinema.get(c.id) || 0;
  perCinema[c.id] = { source: src, shows: cnt, starts: embeddedStartsByCinema.get(c.id) || [] };
  if (!perSource[src]) perSource[src] = { shows: 0, cinemas: 0 };
  perSource[src].shows += cnt;
  perSource[src].cinemas += 1;
}
const newStats = {
  version: 1,
  generatedAt: new Date().toISOString(),
  buildStartedAt: new Date(buildStartedMs).toISOString(),
  totals: {
    htmlPages: htmlFiles.length,
    movies: builtMovieDirs.length,
    cinemas: expectedCinemaIds.length,
    shows: totalEmbedded,
  },
  perCinema,
  perSource,
};

// ---------------------------------------------------------------------------
// 6. 与上一版对比：逐院线、逐戏院场次数与戏院页数量
// ---------------------------------------------------------------------------
function recomputePerSource(perCinemaObj) {
  const ps = {};
  for (const [id, row] of Object.entries(perCinemaObj)) {
    const src = row.source || id.split('-')[0];
    if (!ps[src]) ps[src] = { shows: 0, cinemas: 0 };
    ps[src].shows += Number(row.shows) || 0;
    ps[src].cinemas += 1;
  }
  return ps;
}

/** 解析上一版戏院页 HTML：每家戏院提取全部场次 startAt 时间 */
function parsePreviousHtmlStats() {
  const prevCinemaRoot = path.join(siteDir, 'cinema');
  if (!isDir(prevCinemaRoot)) return null;
  const pc = {};
  for (const ent of fs.readdirSync(prevCinemaRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const f = path.join(prevCinemaRoot, ent.name, 'index.html');
    if (!isFile(f)) continue;
    const html = readText(f) || '';
    const starts = extractStartTimes(html);
    const src = ent.name.split('-')[0];
    pc[ent.name] = { source: src, shows: starts.length, starts };
  }
  if (Object.keys(pc).length === 0) return null;
  return { perCinema: pc, perSource: recomputePerSource(pc) };
}

function loadPreviousStats() {
  if (!isDir(siteDir)) return { status: 'none', reason: 'SITE_DIR 不存在' };
  if (fs.readdirSync(siteDir).length === 0) return { status: 'none', reason: 'SITE_DIR 为空' };

  const manifestPath = path.join(siteDir, '.publish-stats.json');
  let manifest = null;
  let manifestProblem = null;
  if (isFile(manifestPath)) {
    try {
      const j = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (j && j.version === 1 && j.perCinema && typeof j.perCinema === 'object' && Object.keys(j.perCinema).length > 0) {
        manifest = j;
      } else {
        manifestProblem = '.publish-stats.json 格式不符或为空';
      }
    } catch (e) {
      manifestProblem = `.publish-stats.json 无法解析（${e.message}）`;
    }
  }
  // 兼容首次引入本校验的线上站点：没有统计清单时直接从上一版戏院页 HTML 解析
  const htmlStats = parsePreviousHtmlStats();

  if (manifest) {
    const pc = {};
    let missingStarts = 0;
    for (const [id, row] of Object.entries(manifest.perCinema)) {
      const src = (row && row.source) || id.split('-')[0];
      const declared = Number(row && row.shows) || 0;
      let starts;
      if (row && Array.isArray(row.starts)) {
        starts = row.starts
          .map((v) => {
            const n = v == null ? NaN : Number(v);
            return Number.isFinite(n) ? n : Infinity;
          })
          .sort((a, b) => a - b);
      } else if (htmlStats?.perCinema[id] && htmlStats.perCinema[id].starts.length === declared) {
        starts = htmlStats.perCinema[id].starts;
      } else {
        // 清单没有场次时间且上版页面无法补齐：没有时间可判断自然过期，按「全部仍有效」从严处理
        starts = Array.from({ length: declared }, () => Infinity);
        missingStarts++;
      }
      pc[id] = { source: src, shows: starts.length, starts };
    }
    if (missingStarts > 0) {
      warn(`上一版清单有 ${missingStarts} 间戏院缺少场次时间且无法从上版页面补齐，按「全部仍有效」从严对比`);
    }
    return { status: 'manifest', stats: { perCinema: pc, perSource: recomputePerSource(pc) } };
  }

  if (htmlStats) {
    if (manifestProblem) warn(`${manifestProblem}，已改用上一版 HTML 解析基线`);
    return { status: 'legacy', stats: htmlStats };
  }

  return {
    status: 'unreadable',
    reason: manifestProblem || '上一版没有 .publish-stats.json，也没有可解析的 cinema/<id>/index.html 场次页',
  };
}

const stillLiveAt = (row, atMs) =>
  (Array.isArray(row.starts) ? row.starts : []).filter((t) => t >= atMs).length;

const prev = loadPreviousStats();
if (prev.status === 'manifest' || prev.status === 'legacy') {
  const old = prev.stats;
  const oldTotal = Object.values(old.perCinema).reduce((a, r) => a + (Number(r.shows) || 0), 0);
  const oldTotalStillLive = Object.values(old.perCinema).reduce((a, r) => a + stillLiveAt(r, nowMs), 0);
  log(
    `上一版统计（${prev.status === 'manifest' ? '清单' : '上版 HTML 解析'}）：` +
      `${Object.keys(old.perCinema).length} 间戏院 / ${oldTotal} 场` +
      `（按当前时刻仍有效 ${oldTotalStillLive} 场，已自然过期 ${oldTotal - oldTotalStillLive} 场）`
  );
  if (allowPrevDrop) {
    warn('ALLOW_PREV_DROP=1：已显式跳过与上一版的场次数量对比（其余校验仍执行）');
  } else {
    // 逐院线：基准 = 上版场次中当前时刻仍未开映的那些（自然过期的不计入）
    const sources = uniq([
      ...Object.keys(old.perSource || {}),
      ...Object.keys(perSource),
      ...Object.values(old.perCinema).map((r) => r.source || ''),
      ...Object.keys(perCinema).map((id) => perCinema[id].source),
    ]).filter(Boolean);
    for (const src of sources) {
      const rows = Object.values(old.perCinema).filter((r) => (r.source || '') === src);
      const oldShows = rows.reduce((a, r) => a + (Number(r.shows) || 0), 0);
      const oldCine = rows.length || Number(old.perSource?.[src]?.cinemas ?? 0);
      const oldStillLive = rows.reduce((a, r) => a + stillLiveAt(r, nowMs), 0);
      const newShows = perSource[src]?.shows ?? 0;
      const newCine = perSource[src]?.cinemas ?? 0;
      if (oldCine >= 1 && newCine === 0) {
        fail(`院线 ${src}：上版有 ${oldCine} 间戏院页，本版 0 间（整条院线缺失）`);
      }
      if (oldStillLive >= ZERO_CLEAR_MIN_STILL_LIVE && newShows === 0) {
        fail(
          `院线 ${src}：上版仍有 ${oldStillLive} 场未开映（上版共 ${oldShows} 场），本版场次清空为 0（疑似整条院线返回空数据）`
        );
      } else if (oldStillLive >= DROP_MIN_PREV && newShows < oldStillLive * DROP_MAX_RATIO) {
        fail(
          `院线 ${src}：上版仍有 ${oldStillLive} 场未开映，本版仅 ${newShows} 场（仅剩 ${pct(newShows, oldStillLive)}%，跌幅超过 ${(1 - DROP_MAX_RATIO) * 100}%，疑似抓取不全）`
        );
      }
    }
    // 逐戏院：同样只比较上版在当前时刻仍未开映的场次
    for (const [id, row] of Object.entries(old.perCinema)) {
      const oldShows = Number(row.shows) || 0;
      const oldStillLive = stillLiveAt(row, nowMs);
      if (oldStillLive <= 0) continue; // 上版这些场次已自然过期，不因本版为 0 而判失败
      const newShows = perCinema[id]?.shows ?? 0;
      if (newShows === 0) {
        fail(`戏院 ${id}：上版仍有 ${oldStillLive} 场未开映（上版共 ${oldShows} 场），本版场次清空为 0`);
      } else if (oldStillLive >= DROP_MIN_PREV && newShows < oldStillLive * DROP_MAX_RATIO) {
        fail(
          `戏院 ${id}：上版仍有 ${oldStillLive} 场未开映，本版仅 ${newShows} 场（仅剩 ${pct(newShows, oldStillLive)}%，疑似该戏院数据缺失）`
        );
      }
    }
    // 总量
    if (oldTotalStillLive >= TOTAL_DROP_MIN_PREV && totalEmbedded < oldTotalStillLive * TOTAL_DROP_MAX_RATIO) {
      fail(
        `全站：上版仍有 ${oldTotalStillLive} 场未开映，本版 ${totalEmbedded} 场（仅剩 ${pct(totalEmbedded, oldTotalStillLive)}%，跌幅超过 ${(1 - TOTAL_DROP_MAX_RATIO) * 100}%）`
      );
    }
  }
} else if (prev.status === 'unreadable') {
  const msg =
    `上一版站点非空但无法解析基线（${prev.reason}）；为避免静默放行，默认中止发布。` +
    `若确认要跳过与上一版的数量对比，请显式设置 ALLOW_PREV_DROP=1`;
  if (allowPrevDrop) warn(`${msg}（已由 ALLOW_PREV_DROP=1 显式放行）`);
  else fail(msg);
} else {
  log(`上一版对比：${prev.reason || '无上一版站点'}，跳过数量对比`);
}

// ---------------------------------------------------------------------------
// 结果
// ---------------------------------------------------------------------------
if (warnings.length) {
  for (const w of warnings) console.log(`  ⚠️ ${w}`);
}
if (errors.length) {
  console.error(`\n✖ 发布前校验失败（${errors.length} 项）：`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

// 通过后写入本版统计清单，随 out/ 一起同步到站点目录，作为下一版的对比基准
const manifestPath = path.join(outDir, '.publish-stats.json');
fs.writeFileSync(manifestPath, JSON.stringify(newStats, null, 1) + '\n', 'utf8');
const prevShows = prev.status === 'manifest' || prev.status === 'legacy'
  ? Object.values(prev.stats.perCinema).reduce((a, r) => a + (Number(r.shows) || 0), 0)
  : null;
console.log(`\n✅ 发布前校验通过：${newStats.totals.cinemas} 间戏院 / ${newStats.totals.movies} 部电影 / ${newStats.totals.shows} 场` +
  (prevShows != null ? `（上一版 ${prevShows} 场）` : '') +
  `；已写入 out/.publish-stats.json`);
process.exit(0);
