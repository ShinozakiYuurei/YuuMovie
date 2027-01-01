/**
 * 补充数据（enrichment）的缓存键
 *
 * ★ 为什么单独一个文件、而且是 .js：
 *   抓取侧 scrapers/enrich.js（纯 Node ESM）与读取侧 lib/data.ts（Next 编译）
 *   必须算出**完全相同**的 key，否则豆瓣/IMDb 的缓存就查不到。
 *   tsconfig 已开 allowJs，所以 TS 侧可以直接 import 这个 JS 模块，
 *   不必把逻辑抄两份、也不必引入 tsx/ts-node。
 *
 * 与 lib/versions.ts 的 normalizeTitle 的区别：
 *   normalizeTitle 还要剥年份、做重音折叠，服务于「同一部电影在多家院线的
 *   条目合并」；这里只服务于「跨进程查找一个 JSON 的键」，
 *   所以刻意做得更保守 —— 稳定优先，宁可漏合不可错合。
 */

/** 放映格式标记：片名里出现这些词不代表另一部电影 */
const FORMAT_WORDS = [
  'imax',
  'imax3d',
  '4dx',
  'dbox',
  'mx4d',
  'dolby',
  'dolbyatmos',
  'atmos',
  '3d',
  '2d',
  '4k',
  '2k',
  'cinity',
  'screenx',
  'dubox',
  '激光',
  '巨幕',
  '全景声',
  '杜比',
  '三维',
  '立体',
  '优先场',
  '特別場',
  '特别场',
  '午夜场',
  '完整版',
  '加长版',
  '重映',
  '粤语',
  '国语',
  '原声',
  '字幕',
];

/**
 * 生成 enrichment key
 *
 * 步骤都是「去噪」，不做繁简转换、不做翻译 ——
 * 因为两侧输入都来自同一份 data/movies.json 的字符串，
 * 任何跨语言归一反而会引入误合。
 *
 * @param {string | null | undefined} name
 * @returns {string} 归一化后的键；空名返回 ''
 */
export function enrichKey(name) {
  if (!name) return '';
  let s = String(name);

  // 去掉括号及其内容：「阿凡达：火與燼 (IMAX 3D)」→「阿凡达：火與燼」
  s = s.replace(/[（(〔[【{「『＜<][^（()）)〕\][\]}」』＞>]*[）)〕\]】}」』＞>]/g, ' ');
  // 竖线/破折号后的营销尾巴：「XX｜優先場」
  s = s.split(/[|｜]/)[0];

  // 去格式词（带边界，避免误删正片名里的 3D 之类）
  for (const w of FORMAT_WORDS) {
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ascii = /^[\x00-\x7F]+$/.test(w);
    s = ascii
      ? s.replace(new RegExp(`(^|[^a-z0-9])${esc}(?![a-z0-9])`, 'gi'), '$1 ')
      : s.replace(new RegExp(esc, 'gi'), ' ');
  }

  // 统一标点 + 压缩空白 + 小写
  s = s
    .replace(/[：:·・・—–\-_,，。、!！?？'"“”‘’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  return s;
}

/**
 * Identify a production company used to separate stage-recording scores.
 * Keep the aliases and return values in sync with goscraper/internal/enrichkey.
 * @param {string | null | undefined} title
 * @returns {string}
 */
export function stageCompany(title) {
  const s = String(title || '').toLowerCase();
  if (s.includes('national theatre live') || s.includes('nt live') || s.includes('英国国家剧院现场')) return 'nt-live';
  if (s.includes('paris opera ballet') || s.includes('opera national de paris') || s.includes('巴黎歌剧院芭蕾')) return 'paris-opera-ballet';
  if (s.includes('royal ballet') || s.includes('rb&o live') || s.includes('royal ballet & opera') || s.includes('英国皇家芭蕾') || s.includes('皇家芭蕾舞团')) return 'royal-ballet';
  if (s.includes('english national ballet') || s.includes('英国国家芭蕾舞团') || s.includes('英格兰国家芭蕾舞团')) return 'english-national-ballet';
  if (s.includes('royal danish ballet') || s.includes('丹麦皇家芭蕾')) return 'royal-danish-ballet';
  if (s.includes('bolshoi ballet') || s.includes('bolshoi theatre ballet') || s.includes('莫斯科大剧院芭蕾')) return 'bolshoi-ballet';
  if (/(^|[^a-z0-9])the\s+met([^a-z0-9]|$)|[（(]\s*met\s+20\d{2}\s*[）)]/i.test(s) || s.includes('met opera') || s.includes('metropolitan opera') || s.includes('大都会歌剧院')) return 'met';
  return '';
}

/**
 * Match the score-cache key for one venue listing. Only production-tagged
 * stage recordings receive a separate namespace.
 * @param {string | null | undefined} nameZh
 * @param {string | null | undefined} nameEn
 * @returns {string}
 */
export function enrichListingKey(nameZh, nameEn) {
  const base = enrichKey(nameZh) || enrichKey(nameEn);
  const company = stageCompany(nameZh) || stageCompany(nameEn);
  const season = String(nameZh || '').match(/((?:19|20)[0-9]{2})(?:\s*[-–—]\s*((?:(?:19|20)[0-9]{2}|[0-9]{2})))?/) || String(nameEn || '').match(/((?:19|20)[0-9]{2})(?:\s*[-–—]\s*((?:(?:19|20)[0-9]{2}|[0-9]{2})))?/);
  if (!base || !company) return base;
  const seasonLabel = season ? season[1] + (season[2] ? '-' + (season[2].length === 2 ? season[1].slice(0, 2) + season[2] : season[2]) : '') : '';
  return base + ' {stage:' + company + (seasonLabel ? ':' + seasonLabel : '') + '}';
}
