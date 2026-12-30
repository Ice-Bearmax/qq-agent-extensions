// 「实际看了几部」的唯一真相源（2026-11-24，主人：「按实际看的次数来算」）
//
// 为什么单独记账，不让调度器自己数：
// 旧口径把「写待办」当成一次运行 —— tick 里 todayRuns+1。2026-11-24 实测：排班 4 次，
// 真正调 bili_watch 看完的只有 2 次（08:21 那次还 aborted），另两次的待办被 wake 闸门
// 拦下、15 分钟后过期作废，可配额已经算满 4/4，当天再也刷不了。主人一句话点破：
// 配额该数的是「看了几部」，不是「排了几次班」。
//
// 谁真的看完，只有 skill 自己知道（bili_watch 拿到帧才算看），所以由它写一行；
// 调度器只负责数行数。两边不互相调用，靠这个文件解耦。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';

const LOG_FILE = path.join(DATA_DIR, 'bili-digest', 'watched.jsonl');
const KEEP_DAYS = 14;
const MAX_LINES = 400;

function startOfToday(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function readAll() {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((x) => x && typeof x.ts === 'number');
  } catch {
    return [];
  }
}

/** 记一次「真的看完了」。只在拿到帧之后调 —— 报错/没画面的不算看。 */
export function recordWatch(entry = {}) {
  const rec = {
    ts: Date.now(),
    kind: 'watch',
    bvid: String(entry.bvid || ''),
    aid: entry.aid ?? null,
    title: String(entry.title || '').slice(0, 120),
    frames: Number(entry.frames) || 0,
    seconds: Math.round(Number(entry.seconds) || 0),
  };
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify(rec) + '\n', 'utf8');
    prune();
  } catch {
    // 记账失败不影响看片本身：配额最多退化到「少算一次」，不能因此让功能报错
  }
  return rec;
}

/** 超过 400 行就按 14 天重写一遍，防止这个文件长成第二本台账。 */
function prune() {
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
    if (lines.length <= MAX_LINES) return;
    const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
    const kept = lines.filter((line) => {
      try { return (JSON.parse(line).ts || 0) >= cutoff; } catch { return false; }
    });
    fs.writeFileSync(LOG_FILE, kept.length ? kept.join('\n') + '\n' : '', 'utf8');
  } catch { /* 修剪失败无所谓，下次再说 */ }
}

/** 今天真看了几部 */
export function countWatchesToday(now = Date.now()) {
  const from = startOfToday(now);
  return readAll().filter((x) => x.ts >= from).length;
}

/** 最后一次看完的时间戳（0 = 从没看过）。配额间隔按它算，而不是按排班时间算。 */
export function lastWatchAt() {
  const all = readAll();
  if (!all.length) return 0;
  return all.reduce((max, x) => (x.ts > max ? x.ts : max), 0);
}

/** 今天看过哪几部（排查用：日志 / 状态面板） */
export function watchesToday(now = Date.now()) {
  const from = startOfToday(now);
  return readAll().filter((x) => x.ts >= from);
}

export { LOG_FILE as WATCH_LOG_FILE };
