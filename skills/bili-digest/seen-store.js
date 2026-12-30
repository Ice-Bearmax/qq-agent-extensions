// skills/bili-digest/seen-store.js —— 「已经推过的视频」记录
//
// 为什么要有这个文件（2026-10-31 修）：
//   主人在群里发现「昨天刷过的今天还在刷」。查真实会话：
//     10-30 17:00 推了 BV14txF65Efd（白蚁巢被大象蹭出小水坑）
//     10-31 07:03 又推了同一个，连"厕纸擦完又拿去敷面膜"这个比喻都原样再来一遍
//   根因不是调度重复触发（scheduler 有 todayRuns/间隔控制），而是**工具层根本没有
//   「这条我说过了」的记忆**：每次 bili_digest 都拿当天的热门榜前几个，而热门榜
//   几天内基本不换，于是同一批视频被翻来覆去地推。
//
// 设计取舍：
//   - 记的是 bvid（视频唯一 id），不是标题 —— 标题会被 UP 改，bvid 不会。
//   - 只记"交给过模型"的，不记"模型确实讲了"的 —— 工具层听不到模型最后说了啥。
//     宁可漏推也不重推：漏一次只是少说一句，重推一次就是"这机器人没记性"。
//   - 有有效期（默认 7 天）：冷门关键词的池子小，永久拉黑会把路堵死。
//   - 读写都走 tmp + rename，和 scheduler-state 一样防半截文件。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';

export const SEEN_FILE = path.join(DATA_DIR, 'bili-digest', 'seen.json');

/** 默认保留天数。过期之后允许再推 —— 池子小的时候不至于永远没东西可推。 */
export const DEFAULT_MAX_AGE_DAYS = 7;
/** 条数上限，防止 seen.json 无限长。 */
export const DEFAULT_MAX_ITEMS = 400;

export function loadSeen() {
  try {
    const j = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
    const items = j && j.items;
    return Array.isArray(items) ? items.filter((x) => x && typeof x.bvid === 'string' && x.bvid) : [];
  } catch {
    return []; // 没文件/坏了都当"什么都没推过"，不抛
  }
}

export function saveSeen(items) {
  try {
    fs.mkdirSync(path.dirname(SEEN_FILE), { recursive: true });
    const tmp = SEEN_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), items }, 'utf8'));
    fs.renameSync(tmp, SEEN_FILE);
    return true;
  } catch {
    return false; // 写不进去不影响本次出结果
  }
}

/**
 * 丢掉过期的、超出条数上限的（超了先丢最老的）。
 * 纯函数：不读不写文件，方便自检直接测。
 */
export function pruneSeen(items, { maxAgeDays = DEFAULT_MAX_AGE_DAYS, maxItems = DEFAULT_MAX_ITEMS, now = Date.now() } = {}) {
  const keepMs = Math.max(0, Number(maxAgeDays) || 0) * 86400000;
  let out = (Array.isArray(items) ? items : []).filter((x) => {
    if (!x || !x.bvid) return false;
    if (keepMs <= 0) return true;
    return (now - (Number(x.ts) || 0)) < keepMs;
  });
  // 同一个 bvid 可能出现多次（不同时间推过），按 ts 去重留最新
  const byId = new Map();
  for (const it of out) {
    const prev = byId.get(it.bvid);
    if (!prev || (Number(it.ts) || 0) >= (Number(prev.ts) || 0)) byId.set(it.bvid, it);
  }
  out = [...byId.values()].sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  const cap = Math.max(1, Math.round(Number(maxItems) || DEFAULT_MAX_ITEMS));
  return out.length > cap ? out.slice(out.length - cap) : out;
}

/**
 * 把候选视频分成「没推过的」和「推过的」。
 * 顺序保持不变 —— 热门榜/搜索结果本来就是按热度排的，去重不该打乱它。
 */
export function filterFresh(videos, seen) {
  const known = new Set((Array.isArray(seen) ? seen : []).map((x) => x && x.bvid).filter(Boolean));
  const fresh = [];
  const skipped = [];
  for (const v of videos || []) {
    if (v && v.bvid && known.has(v.bvid)) skipped.push(v);
    else fresh.push(v);
  }
  return { fresh, skipped };
}

/** 合并进记录（纯函数，不落盘）。 */
export function mergeSeen(items, videos, now = Date.now()) {
  let out = pruneSeen(items, { now });
  const byId = new Map(out.map((x) => [x.bvid, x]));
  for (const v of videos || []) {
    if (!v || !v.bvid) continue;
    byId.set(v.bvid, { bvid: v.bvid, title: String(v.title || '').slice(0, 120), ts: now });
  }
  return pruneSeen([...byId.values()], { now });
}

/** 落盘版：读 → 合并 → 写。返回写进去之后的完整记录。 */
export function markSeen(videos) {
  const next = mergeSeen(loadSeen(), videos);
  saveSeen(next);
  return next;
}

/** 「多久之前」的人话，给模型写"这个前天推过了"用。 */
export function humanAgo(ts, now = Date.now()) {
  // ts 缺失/非数字时 Number(ts)||0 会变成 1970，算出"56 年前"这种鬼话 ——
  // 宁可不说，也别编一个时间（自检里 humanAgo(undefined) 必须返回空串）。
  if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '';
  const ms = now - Number(ts);
  if (ms < 0) return ''; // 未来时间戳同样不说
  const h = ms / 3600000;
  if (h < 1) return '刚刚';
  if (h < 24) return `${Math.round(h)} 小时前`;
  const d = h / 24;
  if (d < 30) return `${Math.round(d)} 天前`;
  return `${Math.round(d / 30)} 个月前`;
}
