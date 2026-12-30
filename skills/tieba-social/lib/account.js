// skills/tieba-social/lib/account.js —— 贴吧账号自助维护（第 7 项：搜吧 / 我的发帖 / 赞我 / 粉丝 / 签到 / 关注）
//
// 接口选型全部来自 2026-12-23 真链实测（不靠猜）：
//   - 搜吧：SDK 自带的 searchForum（/c/s/search/forum/search）返回 HTTP 200 空 body，不可用！
//     改用 TiebaLite / RoTieba 等 6 个开源项目共用的 GET https://tieba.baidu.com/mo/q/search/forum?word=...，
//     实测返回 no:0，带 exactMatch 与 fuzzyMatch（每项含 forum_id, forum_name, concern_num_ori, post_num_ori, slogan）。
//   - 我的 uid：POST /c/s/login（body = packRequest({ bdusstoken: bduss })）→ user.id（进程内缓存）。
//   - 我的历史发帖/回复：必须走 SDK protobuf `getUserPost(uid, pn, true)`（needForumName=true 才带吧名）；
//     用 form 表单打这个端点实测回 110001。每项 { forumId, forumName, title, threadId, postId, createTime(秒), affiliated, content, replyTo }。
//   - 谁赞了我：POST http://tiebac.baidu.com/c/u/feed/agreeme（form pn=1 + MD5 签名 + BDUSS cookie），
//     实测 error_code=0，agree_list 每项含 thread_id, post_id, time, agreeer{id,name,name_show,portrait}, thread_info{title,fname}, post_info{author,content}。
//   - 谁关注了我：SDK getFans(uid, page) → user_list[{ id, name, name_show, portrait, follow_time, has_concerned, is_friend }]；
//     实测 `has_concerned === '1'` 表示「我已经关注了 ta」（当前账号关注 3 人、粉丝 19 人，粉丝列表 has_concerned 均为 '0'）。
//   - 写操作（签到 / 关注取关吧 / 关注取关用户）：
//     不走 bundle SDK 的 followForum（它的 buildParams 只传 fid、漏了 kw，而 6 个开源实现都要求 fid + kw + tbs）；
//     统一走 lib/tieba.js 已验证的 `postForm`（MD5 签名 + getTbs），并自带 `dryRun` 第一行短路（零网络请求）。

import fs from 'node:fs';
import path from 'node:path';
import { TiebaClient, initClient, consume, getUserPost, getFans } from '../vendor/tieba-sdk.mjs';
import { postForm, getTbs, packRequest, loadBduss, explainCode } from './tieba.js';
import { DATA_DIR } from '../../../src/config.js';

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const WEB_BASE = 'https://tieba.baidu.com';
const CLIENT_BASE = 'http://tiebac.baidu.com';

// ── SDK 客户端单例（读 protobuf 用；不复用 lib/tieba.js 的私有实例，保证换 BDUSS 时重建）──
let _sdkClient = null;
let _sdkBduss = '';
function ensureSdkClient(bduss) {
  if (!bduss) throw new Error('缺少 BDUSS 登录态');
  if (!_sdkClient || _sdkBduss !== bduss) {
    _sdkClient = new TiebaClient({ bduss });
    initClient(_sdkClient);
    _sdkBduss = bduss;
  }
  return _sdkClient;
}

/** 归一化吧名（允许用户/模型传「奥斯卡吧」，统一去掉末尾「吧」字）。 */
export function cleanForumName(raw) {
  return String(raw || '').trim().replace(/\s+/g, '').replace(/吧+$/u, '').slice(0, 30);
}

// ── 纯映射函数（离线桩单测直接测这些字段名，防「读不存在字段 → undefined 静默」）──

function mapForumItem(f, isExact = false) {
  if (!f || typeof f !== 'object') return null;
  const fid = String(f.forum_id ?? f.fid ?? '').trim();
  const name = String(f.forum_name ?? f.name ?? '').trim();
  if (!fid || !name) return null;
  return {
    fid,
    name,
    nameShow: String(f.forum_name_show || f.name_show || name),
    members: Number(f.concern_num_ori) || 0,
    posts: Number(f.post_num_ori) || 0,
    membersLabel: String(f.concern_num || f.concern_num_ori || '0'),
    postsLabel: String(f.post_num || f.post_num_ori || '0'),
    slogan: String(f.slogan || f.intro || '').slice(0, 80),
    isExact,
  };
}

export function parseSearchForumsResponse(json, limit = 10) {
  if (!json || typeof json !== 'object') throw new Error('搜吧返回不是 JSON 对象');
  if (Number(json.no) !== 0) {
    throw new Error(`搜吧接口报错：${json.error || json.errmsg || 'no=' + json.no}`);
  }
  const d = json.data || {};
  const out = [];
  const seen = new Set();
  const exact = mapForumItem(d.exactMatch, true);
  if (exact) { out.push(exact); seen.add(exact.fid); }
  for (const f of (Array.isArray(d.fuzzyMatch) ? d.fuzzyMatch : [])) {
    const m = mapForumItem(f, false);
    if (!m || seen.has(m.fid)) continue;
    seen.add(m.fid);
    out.push(m);
    if (out.length >= Math.max(1, limit)) break;
  }
  return out;
}

export function mapUserPostItems(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr.map((p) => {
    if (!p || typeof p !== 'object') return null;
    const tid = String(p.threadId || '').trim();
    if (!tid) return null;
    return {
      tid,
      postId: String(p.postId || p.cid || '').trim(),
      cid: String(p.cid || '').trim(),
      forumId: String(p.forumId || '').trim(),
      forumName: String(p.forumName || '').trim(),
      title: String(p.title || '').trim(),
      isReply: Boolean(p.affiliated),
      createTimeMs: Number(p.createTime) ? Number(p.createTime) * 1000 : 0,
      text: String(p.content || '').trim(),
      replyTo: String(p.replyTo || '').trim(),
    };
  }).filter(Boolean);
}

/** 贴吧接口里的正文可能是纯字符串，也可能是富文本数组 [{ text:'…', type:0 }]。 */
function plainRichText(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    return v.map((it) => {
      if (typeof it === 'string') return it;
      if (it && typeof it === 'object') {
        if (typeof it.text === 'string') return it.text;
        if (typeof it.content === 'string') return it.content;
      }
      return '';
    }).join(' ');
  }
  if (v && typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.content === 'string') return v.content;
  }
  return '';
}

export function mapAgreeItems(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr.map((x) => {
    if (!x || typeof x !== 'object') return null;
    const ag = x.agreeer || {};
    const tid = String(x.thread_id || '').trim();
    if (!tid || String(x.is_del) === '1') return null;
    return {
      agreeId: String(x.id || '').trim(),
      fromUid: String(ag.id || '').trim(),
      fromName: String(ag.name_show || ag.name || '').trim() || '匿名',
      portrait: String(ag.portrait || '').trim(),
      alreadyFollowing: false, // agree_list 里没有回关标记，回粉前由工具按需说明
      tid,
      postId: String(x.post_id || '').trim(),
      timeMs: Number(x.time) ? Number(x.time) * 1000 : 0,
      forumName: String(x.thread_info?.fname || '').trim(),
      threadTitle: String(x.thread_info?.title || '').trim(),
      likedAuthor: String(x.post_info?.author?.name_show || x.post_info?.author?.name || '').trim(),
      likedText: plainRichText(x.post_info?.content).replace(/\s+/g, ' ').trim().slice(0, 60),
    };
  }).filter(Boolean);
}

export function mapFanItems(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr.map((u) => {
    if (!u || typeof u !== 'object') return null;
    const uid = String(u.id || '').trim();
    if (!uid) return null;
    return {
      uid,
      name: String(u.name_show || u.name || '').trim() || uid,
      portrait: String(u.portrait || '').trim(),
      followTimeMs: Number(u.follow_time) ? Number(u.follow_time) * 1000 : 0,
      followedByMe: String(u.has_concerned ?? '0') === '1',
      isFriend: String(u.is_friend ?? '0') === '1',
    };
  }).filter(Boolean);
}

// ── 读接口 ───────────────────────────────────────────────────────────

const _uidCache = new Map();

export async function getMyUid(bduss, fetchImpl = globalThis.fetch) {
  const key = String(bduss || loadBduss());
  if (!key) throw new Error('缺少 BDUSS 登录态');
  if (_uidCache.has(key)) return _uidCache.get(key);
  const r = await fetchImpl(`${CLIENT_BASE}/c/s/login`, {
    method: 'POST',
    headers: { 'user-agent': MOBILE_UA, 'content-type': 'application/x-www-form-urlencoded', cookie: `BDUSS=${key}` },
    body: packRequest({ bdusstoken: key }, key),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => null);
  if (!j || Number(j.error_code) !== 0 || !j.user?.id) {
    throw new Error(`获取账号 uid 失败：${explainCode(Number(j?.error_code ?? -1), j?.error_msg)}`);
  }
  const uid = Number(j.user.id);
  _uidCache.set(key, uid);
  return uid;
}

/** 搜吧：GET /mo/q/search/forum?word=...（带移动端 UA 与 BDUSS）。 */
export async function searchForums(query, { limit = 10, bduss, fetchImpl = globalThis.fetch } = {}) {
  const q = String(query || '').trim();
  if (!q) throw new Error('搜索关键词不能为空');
  const b = String(bduss || loadBduss() || '');
  const headers = { 'user-agent': MOBILE_UA, Referer: `https://tieba.baidu.com/mo/q/searchpage?word=${encodeURIComponent(q)}` };
  if (b) headers.cookie = `BDUSS=${b}`;
  const r = await fetchImpl(`${WEB_BASE}/mo/q/search/forum?word=${encodeURIComponent(q)}`, {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  if (!text || !text.trim()) throw new Error(`搜吧接口返回空响应（HTTP ${r.status}）`);
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`搜吧返回非 JSON（HTTP ${r.status}）`); }
  return parseSearchForumsResponse(j, Math.min(30, Math.max(1, Number(limit) || 10)));
}

/** 把吧名解析成准确的 { fid, name }：先精确同名，找不到再报错并列出搜到的相近吧名。 */
export async function resolveForum(target, { bduss, fetchImpl = globalThis.fetch } = {}) {
  const clean = cleanForumName(target);
  if (!clean) throw new Error('吧名不能为空');
  if (/^\d+$/.test(String(target).trim())) {
    // 允许直接传 fid
    const fid = String(target).trim();
    return { fid, name: clean };
  }
  const list = await searchForums(clean, { limit: 12, bduss, fetchImpl });
  const exact = list.find((f) => f.name === clean);
  if (exact) return { fid: exact.fid, name: exact.name };
  const candidates = list.slice(0, 5).map((f) => `${f.name}（fid=${f.fid}）`).join('、');
  throw new Error(`没找到精确叫「${clean}」的吧${candidates ? `，搜到相近的有：${candidates}` : '，换个吧名试试'}`);
}

/** 我的历史发帖与回复（uid 不传默认查自己）。用 SDK protobuf getUserPost，needForumName=true 才有吧名。 */
export async function getUserPosts({ uid, page = 1, limit = 20, filter = 'all', bduss } = {}, ops = {}) {
  const b = String(bduss || loadBduss() || '');
  ensureSdkClient(b);
  const targetUid = Number(uid) || await (ops.getMyUidImpl || getMyUid)(b, ops.fetchImpl || globalThis.fetch);
  const raw = await consume(getUserPost(Number(targetUid), Math.max(1, Number(page) || 1), true));
  let items = mapUserPostItems(raw);
  if (filter === 'thread') items = items.filter((x) => !x.isReply);
  else if (filter === 'reply') items = items.filter((x) => x.isReply);
  return { uid: Number(targetUid), items: items.slice(0, Math.min(30, Math.max(1, Number(limit) || 20))) };
}

/** 谁赞了我（/c/u/feed/agreeme）。 */
export async function getAgreeList({ pn = 1, limit = 10, bduss, fetchImpl = globalThis.fetch } = {}) {
  const b = String(bduss || loadBduss() || '');
  const j = await postForm('/c/u/feed/agreeme', { pn: String(Math.max(1, Number(pn) || 1)) }, b, fetchImpl);
  const items = mapAgreeItems(j.agree_list).slice(0, Math.min(30, Math.max(1, Number(limit) || 10)));
  return { items, hasMore: Boolean(j.has_more) };
}

/** 谁关注了我（SDK getFans）+ 可选关注列表用于确认已关注关系。 */
export async function getFansList({ page = 1, bduss } = {}, ops = {}) {
  const b = String(bduss || loadBduss() || '');
  ensureSdkClient(b);
  const uid = await (ops.getMyUidImpl || getMyUid)(b, ops.fetchImpl || globalThis.fetch);
  const r = await consume(getFans(Number(uid), Math.max(1, Number(page) || 1)));
  const items = mapFanItems(r?.user_list);
  return { uid: Number(uid), items, totalPages: Number(r?.page?.total_page || r?.page?.totalPage || 0) || 0 };
}

// ── 写操作（带 dryRun 硬短路：true 时连 resolveForum / getTbs 都不调）────────────────────────

function shortTarget(opts) {
  const out = {};
  for (const [k, v] of Object.entries(opts)) if (v !== undefined && v !== '') out[k] = String(v).slice(0, 60);
  return out;
}

/**
 * 贴吧签到（支持单个或多吧数组，内部串行 + 每次间隔 intervalMs）。
 * @returns {Promise<{ ok:boolean, dryRun?:boolean, results:Array<{fname:string, ok:boolean, error?:string}>, stoppedEarly?:boolean }>}
 */
export async function signForumsAction(
  { fnames, bduss, dryRun = true, intervalMs = 3000 },
  deps = {},
) {
  const list = (Array.isArray(fnames) ? fnames : [fnames]).map(cleanForumName).filter(Boolean);
  const unique = [...new Set(list)].slice(0, 10);
  if (!unique.length) throw new Error('请至少给一个吧名');
  // 演练模式硬短路：一行都不往外发，也不去搜吧解析 fid
  if (dryRun) {
    return { ok: true, dryRun: true, results: unique.map((fname) => ({ fname, ok: true })) };
  }

  const b = String(bduss || loadBduss() || '');
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const results = [];
  let stoppedEarly = false;
  for (let i = 0; i < unique.length; i++) {
    const fname = unique[i];
    try {
      const f = await resolveForum(fname, { bduss: b, fetchImpl });
      const tbs = await getTbs(b, fetchImpl);
      const j = await postForm('/c/c/forum/sign', { kw: f.name, fid: f.fid, tbs }, b, fetchImpl);
      results.push({ fname: f.name, ok: true, errorCode: Number(j?.error_code ?? 0) });
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 120);
      results.push({ fname, ok: false, error: msg, code: e?.code });
      // 3280004 = 操作太频繁：贴吧风控限速信号，立刻停止后续批次，不硬怼
      if (Number(e?.code) === 3280004) { stoppedEarly = true; break; }
    }
    if (i < unique.length - 1 && !stoppedEarly) await sleepImpl(intervalMs);
  }
  return { ok: results.some((r) => r.ok), dryRun: false, results, stoppedEarly };
}

/** 关注 / 取关吧（必须 fid + kw + tbs；取关端点 /c/c/forum/unfavolike）。 */
export async function forumFollowAction(
  { action = 'follow', fname, fid = '', bduss, dryRun = true },
  deps = {},
) {
  const clean = cleanForumName(fname);
  const cleanFid = String(fid || '').trim();
  if (!clean && !cleanFid) throw new Error('缺吧名 fname');
  const follow = action !== 'unfollow';
  const summary = { action: follow ? 'follow' : 'unfollow', fname: clean, fid: cleanFid };
  if (dryRun) return { ok: true, dryRun: true, ...summary };

  const b = String(bduss || loadBduss() || '');
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  let realFid = cleanFid;
  let realKw = clean;
  if (!realFid) {
    const f = await resolveForum(clean, { bduss: b, fetchImpl });
    realFid = f.fid;
    realKw = f.name;
  } else if (!realKw) {
    // 只有 fid 也补吧名（部分端点 kw 不能为空）
    const sr = await searchForums(realFid, { limit: 5, bduss: b, fetchImpl }).catch(() => []);
    realKw = (sr.find((x) => x.fid === realFid) || sr[0] || {}).name || '';
  }
  const tbs = await getTbs(b, fetchImpl);
  const endpoint = follow ? '/c/c/forum/like' : '/c/c/forum/unfavolike';
  await postForm(endpoint, { fid: realFid, ...(realKw ? { kw: realKw } : {}), tbs }, b, fetchImpl);
  return { ok: true, dryRun: false, action: summary.action, fname: realKw || clean, fid: realFid };
}

/** 关注 / 回粉 / 取关用户（portrait 是贴吧头像 id，从 agree_list / getFans 结果里原样拿，不能用 uid）。 */
export async function userFollowAction(
  { action = 'follow', portrait, bduss, dryRun = true },
  deps = {},
) {
  const p = String(portrait || '').trim();
  if (!p) throw new Error('缺 portrait（贴吧头像 id，从收件箱「谁赞了我/粉丝」结果里拿）');
  const follow = action !== 'unfollow';
  if (dryRun) return { ok: true, dryRun: true, action: follow ? 'follow' : 'unfollow', portrait: p };

  const b = String(bduss || loadBduss() || '');
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const tbs = await getTbs(b, fetchImpl);
  const endpoint = follow ? '/c/c/user/follow' : '/c/c/user/unfollow';
  await postForm(endpoint, { portrait: p, tbs }, b, fetchImpl);
  return { ok: true, dryRun: false, action: follow ? 'follow' : 'unfollow', portrait: p };
}

// ── 账号写操作独立流水（不污染回帖/点赞 sent.json 的 countToday 统计）────────────────────────

function accountLogFile() {
  return path.join(DATA_DIR, 'tieba-social', 'account-actions.json');
}

export function readAccountLog() {
  try {
    const j = JSON.parse(fs.readFileSync(accountLogFile(), 'utf8'));
    return Array.isArray(j?.log) ? j.log : [];
  } catch { return []; }
}

export function appendAccountLog(entry) {
  try {
    const file = accountLogFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const log = readAccountLog();
    log.push({ ts: Date.now(), ...entry });
    while (log.length > 300) log.shift();
    fs.writeFileSync(file, JSON.stringify({ log }), 'utf8');
  } catch { /* 记不下流水不影响业务 */ }
}

export function countTodayAccountWrites() {
  const d = new Date();
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return readAccountLog().filter((x) => x.ok !== false && Number(x.ts) >= dayStart).length;
}

export function lastAccountWriteAt() {
  const ok = readAccountLog().filter((x) => x.ok !== false);
  return ok.length ? Number(ok[ok.length - 1].ts) || 0 : 0;
}
