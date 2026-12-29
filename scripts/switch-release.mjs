#!/usr/bin/env node
/**
 * 站点发布版本指针切换（P0-02 原子发布 / 回滚入口）
 *
 * 站点目录布局（SITE_ROOT，容器挂载这个父目录）：
 *   SITE_ROOT/
 *     releases/<id>/...   每个版本一份完整、不可变的静态产物
 *     shared/...          跨版本保留的旧哈希资源（海报、_next/static、字体、OG、场馆照）
 *     current  -> releases/<id>   线上正在服务的版本（nginx root 指向它）
 *     previous -> releases/<id>   回滚入口（上一次发布的版本）
 *
 * 用法：
 *   node scripts/switch-release.mjs --root <SITE_ROOT> --to <release-id>
 *   node scripts/switch-release.mjs --root <SITE_ROOT> --to <release-id> --previous <id|none>
 *   node scripts/switch-release.mjs --root <SITE_ROOT> --to none --previous none   # 撤销首次发布
 *   node scripts/switch-release.mjs --root <SITE_ROOT> --rollback                  # current <-> previous
 *   node scripts/switch-release.mjs --root <SITE_ROOT> --current                   # 打印当前版本 id
 *   node scripts/switch-release.mjs --root <SITE_ROOT> --previous                  # 打印回滚目标 id
 *   node scripts/switch-release.mjs --root <SITE_ROOT> --show                      # JSON
 *
 * 原子性：
 *   - Linux/macOS：先在 SITE_ROOT 下建临时相对符号链接 releases/<id>，再用 rename(2)
 *     覆盖 current —— 同目录同文件系统，内核保证原子替换，任一时刻读到的都是完整指针。
 *   - Windows 演练台：首次建立 junction，后续用 WIN_JUNCTION_RETARGET_PY
 *     指定的本地测试工具原地更新重解析点，避免两次 rename 间的路径缺口。
 *
 * 不变量：这里的任何操作都不会删除或修改 releases/ 里的文件；切换前先校验目标
 * 版本存在且 index.html 非空，避免把 current 指到半成品。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const isWin = process.platform === 'win32';
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function die(msg) {
  console.error(`✖ switch-release: ${msg}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const root = path.resolve(String(args.root || process.env.SITE_ROOT || '/home/web/hkmovie-site'));
const releasesDir = path.join(root, 'releases');
const currentLink = path.join(root, 'current');
const previousLink = path.join(root, 'previous');

function winPath(p) {
  return path.win32.normalize(path.resolve(p));
}

function linkExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** 删除一个链接指针（POSIX symlink / Windows junction），绝不递归删除目标内容 */
function removeLink(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return;
  }
  if (!st.isSymbolicLink()) {
    die(`拒绝删除非链接路径：${p}（不是符号链接/junction，可能不是由本脚本创建）`);
  }
  if (isWin) {
    // rmdir 不带 /s：只移除 junction 重解析点本身，不触碰 releases/ 里的目标目录
    const r = spawnSync('cmd', ['/c', 'rmdir', winPath(p)], { encoding: 'utf8' });
    if (r.status !== 0) die(`删除 junction 失败：${p}：${(r.stderr || r.stdout || '').trim()}`);
  } else {
    fs.unlinkSync(p);
  }
}

/** 在临时路径 tmpLink 上创建指向 releases/<id> 的链接 */
function makeLink(releaseId, tmpLink) {
  const targetAbs = path.join(releasesDir, releaseId);
  if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isDirectory()) {
    die(`目标版本目录不存在：${targetAbs}`);
  }
  const indexFile = path.join(targetAbs, 'index.html');
  if (!fs.existsSync(indexFile) || fs.statSync(indexFile).size === 0) {
    die(`目标版本缺少非空 index.html，拒绝切换：${targetAbs}`);
  }
  if (linkExists(tmpLink)) removeLink(tmpLink);
  if (isWin) {
    const r = spawnSync('cmd', ['/c', 'mklink', '/J', winPath(tmpLink), winPath(targetAbs)], {
      encoding: 'utf8',
    });
    if (r.status !== 0) die(`创建 junction 失败：${(r.stderr || r.stdout || '').trim()}`);
  } else {
    fs.symlinkSync(path.join('releases', releaseId), tmpLink);
  }
}

/** 读取链接当前指向的 release id（用 realpath 解析，兼容 symlink 与 junction） */
function readLinkRelease(linkPath) {
  let st;
  try {
    st = fs.lstatSync(linkPath);
  } catch {
    return null;
  }
  if (!st.isSymbolicLink()) return null;
  let real;
  try {
    real = fs.realpathSync(linkPath);
  } catch {
    return null; // 悬浮链接
  }
  let rootReal;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return null;
  }
  const rel = path.relative(path.join(rootReal, 'releases'), real);
  if (!rel || rel.startsWith('..') || rel.includes(path.sep) || rel.includes('/')) return null;
  return rel;
}

/** 原子地把 linkPath 指向 releases/<releaseId> */
function replaceLink(linkPath, releaseId) {
  fs.mkdirSync(root, { recursive: true });
  const base = path.basename(linkPath);
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpLink = path.join(root, `.${base}.tmp-${stamp}`);
  makeLink(releaseId, tmpLink);
  if (isWin && linkExists(linkPath) && process.env.WIN_JUNCTION_RETARGET_PY) {
    const result = spawnSync('python', [process.env.WIN_JUNCTION_RETARGET_PY, linkPath, path.join(releasesDir, releaseId)], {encoding: 'utf8'});
    removeLink(tmpLink);
    if (result.status !== 0) die(result.stderr || String(result.error));
    return;
  }
  if (!isWin) {
    // POSIX：rename(2) 原子覆盖旧 symlink
    fs.renameSync(tmpLink, linkPath);
    return;
  }
  // Windows 演练台：有原子替换 helper 时，用 SetFileInformationByHandle(FileRenameInfoEx,
  // REPLACE_IF_EXISTS|POSIX_SEMANTICS) 把新 junction 原子替换到 current 上（与 POSIX rename 等价，无缺口）。
  if (isWin) {
    const helper = process.env.WIN_ATOMIC_SWAP_PS1 || '';
    if (helper && fs.existsSync(helper) && linkExists(linkPath)) {
      const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helper, winPath(tmpLink), winPath(linkPath)], { encoding: 'utf8' });
      if (r.status !== 0) {
        try { removeLink(tmpLink); } catch {}
        die('原子替换 junction 失败（helper exit ' + r.status + '）：' + String(r.stderr || r.stdout || '').trim());
      }
      return; // tmpLink 已被原子替换为 linkPath（旧 junction 被替换），无缺口
    }
  }
  // 回退（无 helper 的 Windows 环境）：同一进程内两次 rename 交换（窗口为微秒级）
  const hadOld = linkExists(linkPath);
  const oldTmp = path.join(root, `.${base}.old-${stamp}`);
  if (hadOld) {
    let st;
    try {
      st = fs.lstatSync(linkPath);
    } catch {
      st = null;
    }
    if (!st || !st.isSymbolicLink()) die(`${linkPath} 已存在且不是链接，拒绝覆盖`);
    fs.renameSync(linkPath, oldTmp);
  }
  try {
    fs.renameSync(tmpLink, linkPath);
  } catch (e) {
    if (hadOld) fs.renameSync(oldTmp, linkPath);
    try {
      removeLink(tmpLink);
    } catch {
      /* 忽略清理失败 */
    }
    die(`切换失败：${e.message}`);
  }
  if (hadOld) removeLink(oldTmp);
}

function currentId() {
  return readLinkRelease(currentLink);
}
function previousId() {
  return readLinkRelease(previousLink);
}

function printState(extra) {
  console.log(
    JSON.stringify({
      ok: true,
      root,
      current: currentId(),
      previous: previousId(),
      ...extra,
    })
  );
}

if (args.show) {
  printState({});
  process.exit(0);
}

if (args.current) {
  const id = currentId();
  if (!id) {
    console.error('✖ switch-release: current 不存在或无法解析');
    process.exit(1);
  }
  console.log(id);
  process.exit(0);
}

if (args.previous && !args.rollback && typeof args.to !== 'string') {
  const id = previousId();
  if (!id) {
    console.error('✖ switch-release: previous 不存在或无法解析');
    process.exit(1);
  }
  console.log(id);
  process.exit(0);
}

function validReleaseId(id, label) {
  if (typeof id !== 'string' || !RELEASE_ID_RE.test(id)) die(`非法的 ${label}：${id}`);
}

if (args.rollback) {
  const target = previousId();
  if (!target) die('没有可回滚的上一版（previous 不存在）');
  const oldCurrent = currentId();
  replaceLink(currentLink, target);
  if (oldCurrent && oldCurrent !== target) {
    replaceLink(previousLink, oldCurrent);
  } else {
    removeLink(previousLink);
  }
  printState({ reason: 'rollback', oldCurrent });
  process.exit(0);
}

if (typeof args.to === 'string') {
  const target = args.to;
  if (target === 'none') {
    const oldCurrent = currentId();
    removeLink(currentLink);
    if (args.previous === 'none') removeLink(previousLink);
    else if (typeof args.previous === 'string') {
      validReleaseId(args.previous, 'previous');
      replaceLink(previousLink, args.previous);
    }
    printState({ reason: 'clear', oldCurrent });
    process.exit(0);
  }
  validReleaseId(target, 'release id');
  const oldCurrent = currentId();
  const oldPrevious = previousId();
  replaceLink(currentLink, target);

  if (args.previous === 'none') {
    removeLink(previousLink);
  } else if (typeof args.previous === 'string') {
    validReleaseId(args.previous, 'previous');
    replaceLink(previousLink, args.previous);
  } else if (oldCurrent && oldCurrent !== target) {
    // 默认：上一版就是回滚入口
    replaceLink(previousLink, oldCurrent);
  }
  printState({ reason: 'switch', oldCurrent, oldPrevious });
  process.exit(0);
}

die('缺少参数：需要 --to <release-id> / --rollback / --current / --previous / --show');
