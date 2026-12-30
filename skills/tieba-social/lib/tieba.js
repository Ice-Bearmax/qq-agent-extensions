// skills/tieba-social/lib/tieba.js —— 贴吧读帖 / 回帖 / 点赞（基于 tieba.js SDK 的单文件 bundle）
//
// ── 为什么能成（2026-12-11 实测）──────────────────────────────────────────
// 直接抓 www.tieba.baidu.com 的 PC 页面是**走不通的**：带完整浏览器头也只回
// 11183 字节的「贴吧 App 引导页」，零楼层数据 —— 服务端认的是 TLS 指纹，
// Node 的握手对不上（实测 4 种请求头组合稳定复现）。
//
// 客户端接口是另一条路：域名 `tiebac.baidu.com`，写操作走
// form + MD5 签名（`md5(排序后的参数串 + "tiebaclient!!!")` 大写），
// 读操作走 protobuf。这套东西 `tieba.js`（Dilettante258，MIT）已经实现，
// 这里用 esbuild 把它打成单文件 vendor 进来，免得依赖宿主的 node_modules
//（同 §134 的取舍：技能要「拷目录就能用」）。
//
// ── 实测记录（BDUSS 来自浏览器 cookie 库，13:40 扫码登录）─────────────────
//   getThreads({fname:'奥斯卡'})        → 13 条真实帖子           ✅
//   getPosts(tid, 1, {rn:5})            → 4 层楼、总页数 21、正文 ✅
//   getComments({tid, pid})             → 楼中楼结构              ✅
//   POST /c/c/post/add  (空 content)    → 300000 请输入回复内容   ✅（鉴权已过）
//   POST /c/c/agree/opAgree (post_id=0) → 3280004 操作太频繁      ✅（鉴权已过）
//
// ⚠️ tbs 必须从 `tiebac.baidu.com` 拿，且**请求要带 BDUSS cookie**：
//    不带 cookie 拿到的是游客 tbs，点赞会回 320022「TBS校验失败」。
//    SDK 的 getTbs() 走 `/c/s/login` + bdusstoken，已经是对的。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DATA_DIR } from '../../../src/config.js';
import { TiebaClient, initClient, consume, getPosts, getComments, getThreads } from '../vendor/tieba-sdk.mjs';
import { parseContentItems, parseInboxChain } from './richtext.js';

const DIR = path.join(DATA_DIR, 'tieba-social');
const BDUSS_FILE = path.join(DIR, 'bduss.json');
const BDUSS_BAK = path.join(DIR, 'bduss.bak.json');
const SENT_FILE = path.join(DIR, 'sent.json');
// 读过的帖子标题/吧名缓存（tid → {title, fname, ts}）。
// 为什么要有：回帖流水（sent.json）只记 tid/pid/len，刷站日汇总要写「在哪个吧回了什么帖」
// 时没有标题可写；tieba_read 是唯一能拿到标题的地方，顺手记一笔。
const THREADS_FILE = path.join(DIR, 'threads.json');
const LOGIN_LOG = path.join(DIR, 'login-log.txt');

const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const BASE = 'http://tiebac.baidu.com';
/** 同一帖两次发言的最小间隔（秒）：贴吧对同帖连发很敏感。 */
export const MIN_INTERVAL_SEC = 300;
/**
 * 任意两次发言之间的最小间隔（秒）—— 跨帖也管。
 *
 * 为什么需要（2026-12-12 实测）：12-11 16:03 那批「看帖 → 回帖」在 8 秒内连发了
 * 10 条（tid 各不相同，内容都还像人话），同帖间隔完全没拦住 —— 因为它只比对同一个 tid。
 * 贴吧的风控看的是**账号行为频率**，不看是不是同一个帖子。这类连发最容易弹验证码。
 */
export const MIN_GAP_SEC = 90;

function logLine(file, msg) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${new Date().toLocaleString('zh-CN')} ${msg}\n`, 'utf8');
  } catch { /* 记不下来不影响功能 */ }
}

// ── 凭据：双写 + 丢失自愈（与 B 站那套同构）────────────────────────────

function readBdussFile(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const v = String(j?.bduss || '');
    // BDUSS 是 192 字节的票据；明显短的当坏数据
    return v.length >= 100 ? v : '';
  } catch { return ''; }
}

export function loadBduss() {
  const main = readBdussFile(BDUSS_FILE);
  if (main) return main;
  const bak = readBdussFile(BDUSS_BAK);
  if (!bak) return '';
  try {
    fs.writeFileSync(BDUSS_FILE, JSON.stringify({ bduss: bak, ts: Date.now() }), 'utf8');
    logLine(LOGIN_LOG, `主文件缺失，已从 bduss.bak.json 自动恢复（${bak.length} 字节）`);
  } catch { /* ignore */ }
  return bak;
}

export function saveBduss(v) {
  const s = String(v || '').trim();
  if (s.length < 100) throw new Error('BDUSS 看起来不完整（长度不足 100）');
  fs.mkdirSync(DIR, { recursive: true });
  const body = JSON.stringify({ bduss: s, ts: Date.now() });
  fs.writeFileSync(BDUSS_FILE, body, 'utf8');
  fs.writeFileSync(BDUSS_BAK, body, 'utf8');
  logLine(LOGIN_LOG, `BDUSS 已更新（${s.length} 字节）`);
}

export function hasBduss() { return Boolean(loadBduss()); }

// ── SDK 初始化（进程内单例）────────────────────────────────────────────

let client = null;
let clientBduss = '';
function getClient() {
  const bduss = loadBduss();
  if (!bduss) throw new Error('没有贴吧登录态：先在设置里填 BDUSS');
  if (!client || clientBduss !== bduss) {
    client = new TiebaClient({ bduss });
    initClient(client);
    clientBduss = bduss;
  }
  return client;
}

// ── 读 ────────────────────────────────────────────────────────────────

/** tid 从 BV 无关：接受纯数字、`/p/123` 链接、带参数的链接。 */
export function normalizeTid(input) {
  const s = String(input || '').trim();
  const m = s.match(/(?:^|\/p\/)(\d{5,})/) || s.match(/^(\d{5,})$/);
  return m ? m[1] : '';
}

/**
 * 读一个帖子：标题、吧名/吧 id、楼层（含楼中楼可选）。
 * @returns {Promise<{tid, title, forum:{fid,name}, posts:Array, totalPage:number}>}
 */
export async function readThread(tid, { page = 1, rn = 8, withComments = true, commentRn = 3, commentFloors = 4 } = {}) {
  const c = getClient();
  const r = await consume(getPosts(Number(tid), Number(page) || 1, { rn, withComment: Boolean(withComments), commentRn }));
  const f = r?.forum || {};
  // 楼层的 author 常常是空壳（name / nameShow 都空），真名在 userList 里按 authorId 关联。
  const users = new Map((Array.isArray(r?.userList) ? r.userList : []).map((u) => [String(u?.id || ''), u]));
  const nameOf = (p) => String(
    p?.author?.nameShow || p?.author?.name
    || users.get(String(p?.authorId || ''))?.nameShow || users.get(String(p?.authorId || ''))?.name
    || '',
  );
  const posts = (Array.isArray(r?.postList) ? r.postList : []).map((p) => {
    // 统一走富媒体解析：图片/表情/语音/视频不再丢（详见 lib/richtext.js 头注释）。
    const parsed = parseContentItems(Array.isArray(p?.content) ? p.content : []);
    return {
      pid: String(p.id || ''),
      floor: Number(p.floor) || 0,
      authorId: Number(p.authorId) || 0,
      author: nameOf(p),
      isThreadAuthor: Boolean(p?.author?.isThreadAuthor),
      content: parsed.text,
      images: parsed.images,
      voices: parsed.voices,
      videos: parsed.videos,
      time: Number(p.time) || 0,
      agree: Number(p?.agree?.agreeNum) || 0,
      // ⚠️ 楼层对象上的字段是 `subPostNumber`，**没有 replyNum**（那是 thread 上的）。
      replyNum: Number(p.subPostNumber ?? p.replyNum) || 0,
      comments: [],
    };
  });

  // 楼中楼要**逐层单读** —— getPosts 不会带 subpostList（withComment 也没用）。
  // 只查前 commentFloors 个「确实有楼中楼」的层，避免一页 20 层打 20 个请求。
  if (withComments) {
    let budget = Math.max(0, Number(commentFloors) || 0);
    for (const p of posts) {
      if (budget <= 0) break;
      if (p.replyNum <= 0) continue;
      budget -= 1;
      try {
        const cm = await readComments(tid, p.pid, { pn: 1 });
        p.comments = cm.comments.slice(0, Math.max(1, Number(commentRn) || 3));
        p.commentsTotal = cm.total;
      } catch { /* 单层读失败不影响整页 */ }
    }
  }

  // 帖子标题在根级 `r.thread.title` —— 旧代码取 `posts[0].content.slice(0,40)` 是把首楼正文当标题。
  // 极少数已删帖 thread 字段为空时退回标题兜底文案，不再拿正文冒充标题。
  const realTitle = String(r?.thread?.title || '').trim();
  const authorOfThread = String(r?.thread?.author?.nameShow || r?.thread?.author?.name || posts[0]?.author || '').trim();

  return {
    tid: String(tid),
    title: realTitle || '（无标题或已失效）',
    threadAuthor: authorOfThread,
    replyNum: Number(r?.thread?.replyNum) || 0,
    viewNum: Number(r?.thread?.viewNum) || 0,
    forum: { fid: String(f.id || f.fid || ''), name: String(f.name || '') },
    posts,
    totalPage: Number(r?.page?.totalPage) || 1,
  };
}

/** 吧名 → 帖子列表（刷吧用）。 */
export async function listThreads(fname, { page = 1, rn = 10, sort = 1 } = {}) {
  // 必须先初始化 SDK 单例，否则底层抛「TiebaClient 未初始化」
  getClient();
  const r = await consume(getThreads({ fname: String(fname), page: Number(page) || 1, rn, sort }));
  const forum = r?.forum || {};
  return {
    forum: { fid: String(forum.id || forum.fid || ''), name: String(forum.name || fname) },
    threads: (r?.threadList || []).map((t) => ({
      tid: String(t.id || ''),
      title: String(t.title || ''),
      author: String(t?.author?.name || ''),
      replyNum: Number(t.replyNum) || 0,
      viewNum: Number(t.viewNum) || 0,
      isGood: Boolean(t.isGood),
    })),
  };
}

/** 楼中楼。
 *  ⚠️ 字段名是 `subpostList`（**p 小写**），不是 `subPostList` ——
 *  2026-12-11 实测：SDK 的 /c/f/pb/floor 返回顶层键
 *  `{page, post, subpostList, thread, forum}`，照 `subPostList` 取永远是空的，
 *  表现就是「帖子明明有 86 条楼中楼，读回来 0 条」。 */
export async function readComments(tid, pid, { pn = 1 } = {}) {
  await getClient();
  const r = await consume(getComments({ tid: Number(tid), pid: Number(pid), pn: Number(pn) || 1 }));
  const raw = r?.subpostList ?? r?.post?.subpostList
    ?? r?.subPostList ?? r?.post?.subPostList;
  const list = Array.isArray(raw) ? raw : [];
  const total = Number(r?.page?.totalCount) || list.length;
  return {
    total,
    totalPage: Number(r?.page?.totalPage) || 1,
    comments: list.map((s) => {
      const parsed = parseContentItems(Array.isArray(s?.content) ? s.content : []);
      return {
        pid: String(s?.id || ''),
        authorId: String(s?.author?.id || s?.authorId || ''),
        author: String(s?.author?.nameShow || s?.author?.name || ''),
        content: parsed.text,
        images: parsed.images,
        voices: parsed.voices,
        videos: parsed.videos,
        time: Number(s?.time) || 0,
        replyToId: String(s?.replyToId || ''),
      };
    }),
  };
}

// ── 收件箱：谁回复了我 / 谁 @ 了我（2026-12-23）──────────────────────────
//
// 贴吧客户端消息接口，实测（BDUSS 即可，不需要 tbs）：
//   POST /c/u/feed/replyme → reply_list  回复我的
//   POST /c/u/feed/atme    → at_list     @我的
//   POST /c/s/msg          → message     { fans, replyme, atme, agree, pletter, bookmark }
//
// ⚠️ 两个坑，都是实测踩出来的：
//   ① `post_id` 与 `quote_pid` **都是楼中楼 id，不是楼层 pid**。
//      拿它们去比对 readThread 的楼层列表，一个都对不上（本机实测：真楼层是
//      154282532649，而通知里是 154284563147/154284563915 这两条楼中楼）。
//      所以「要回他」必须先用 readThread 定位属于哪一层，再拿那层的 pid 去 addSubReply。
//   ② `/c/s/msg` 的 replyme/atme 是**未读数**，不是总数 —— 全读过之后是 0，
//      但 reply_list 里仍有历史记录。别拿它判断"有没有人理我"。
//
// 另注：这里刻意不调 SDK（vendor/tieba-sdk.mjs 里没有消息类接口，grep 过），
// 走与"写"那条链同一个 packRequest 签名实现，不额外引依赖。

/**
 * 拉「回复我的」或「@我的」。
 * @param {'reply'|'at'} kind
 * @returns {Promise<{items:Array, page:number, hasMore:boolean}>}
 */
export async function listInbox(kind = 'reply', { pn = 1, rn = 20, bduss } = {}) {
  const cookie = bduss || loadBduss();
  if (!cookie) throw new Error('没有贴吧登录态：先在设置里填 BDUSS');
  const isReply = kind !== 'at';
  const r = await fetch(BASE + (isReply ? '/c/u/feed/replyme' : '/c/u/feed/atme'), {
    method: 'POST',
    headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', cookie: `BDUSS=${cookie}` },
    body: packRequest({ pn: String(pn), rn: String(rn) }, cookie),
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* 下面统一报 */ }
  if (!j) throw new Error(`贴吧消息接口返回非 JSON（HTTP ${r.status}）：${text.slice(0, 100)}`);
  const code = Number(j.error_code ?? -1);
  if (code !== 0) throw new Error(`贴吧消息接口失败：${explainCode(code, j.error_msg)}`);

  const list = (isReply ? j.reply_list : j.at_list) || [];
  return {
    items: (Array.isArray(list) ? list : []).map((x) => {
      const ch = parseInboxChain(x.new_floor_info, x.content, x.quote_content);
      return {
        tid: String(x.thread_id || ''),
        title: String(x.title || ''),
        forum: String(x.fname || ''),
        from: String(x.replyer?.name_show || x.replyer?.name || ''),
        fromId: String(x.replyer?.id || ''),
        text: ch.text,
        // quote 保留最近一句被引内容（兼容旧调用方）；contextLines 是完整前情链（最多 3 条）
        quote: ch.quote,
        contextLines: ch.contextLines,
        images: ch.images,
        voices: ch.voices,
        videos: ch.videos,
        // 两个都是楼中楼 id：postId = 他这条，quotePid = 他回的那条（可能是你的）
        postId: String(x.post_id || ''),
        quotePid: String(x.quote_pid || ''),
        time: (Number(x.time) || 0) * 1000,
        unread: String(x.unread) === '1',
        isFloor: String(x.is_floor) === '1',
      };
    }),
    page: Number(j.page?.current_page) || 1,
    hasMore: String(j.page?.has_more) === '1',
  };
}

/**
 * 未读计数（回复 / @ / 赞 / 私信 / 收藏）。
 * 注意是**未读数**：全读过就是 0，不代表没人理过你。
 */
export async function inboxCounts({ bduss } = {}) {
  const cookie = bduss || loadBduss();
  if (!cookie) throw new Error('没有贴吧登录态：先在设置里填 BDUSS');
  const r = await fetch(BASE + '/c/s/msg', {
    method: 'POST',
    headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', cookie: `BDUSS=${cookie}` },
    body: packRequest({}, cookie),
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => null);
  if (!j) throw new Error(`贴吧消息接口返回非 JSON（HTTP ${r.status}）`);
  const code = Number(j.error_code ?? -1);
  if (code !== 0) throw new Error(`贴吧消息接口失败：${explainCode(code, j.error_msg)}`);
  const m = j.message || {};
  const num = (v) => Number(v) || 0;
  return {
    replyme: num(m.replyme),
    atme: num(m.atme),
    agree: num(m.agree),
    fans: num(m.fans),
    pletter: num(m.pletter),
    bookmark: num(m.bookmark),
  };
}

// ── 写 ────────────────────────────────────────────────────────────────

/**
 * 贴吧客户端接口的签名：参数按 key 排序拼成 a=1b=2 后接固定盐做 MD5（大写）。
 * 与 tieba.js 的 core/auth.js 一致；这里单独实现是为了让"写"这条链不依赖 SDK 的 Effect 封装。
 */
export function packRequest(data, bduss) {
  const p = new URLSearchParams(data);
  if (!p.has('BDUSS')) p.append('BDUSS', bduss);
  if (!p.has('_client_version')) p.append('_client_version', '12.57.4.2');
  if (!p.has('pn')) p.append('pn', p.get('page') || '1');
  p.delete('page');
  p.sort();
  const str = Array.from(p.entries()).map((e) => e.join('=')).join('');
  p.append('sign', createHash('md5').update(`${str}tiebaclient!!!`).digest('hex').toUpperCase());
  return Array.from(p.entries()).map((e) => e.join('=')).join('&');
}

export async function getTbs(bduss, fetchImpl = globalThis.fetch) {
  const r = await fetchImpl(`${BASE}/dc/common/tbs?_=${Date.now()}`, {
    headers: { 'user-agent': UA, cookie: `BDUSS=${bduss}` },
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  if (Number(j?.is_login) !== 1) throw new Error('贴吧登录态无效（BDUSS 可能过期）：请重新获取');
  const tbs = String(j.tbs || '');
  if (!tbs) throw new Error('拿不到 tbs（贴吧接口变了？）');
  return tbs;
}

// ── 网页端通道（楼中楼回复走这里）──────────────────────────────────────
//
// 2026-12-11 实测纠正：之前把「读帖页 11183 字节引导页 / c/c/post/add 回 110001」
// 归因为 TLS 指纹，**对读帖页成立，但对写接口不成立**。
// 网页端 `/f/commit/post/add` 用 Node fetch（undici）就能通，返回
// {"no":2007,"err_code":232007,...,"is_login":1}（2007 = 内容为空，说明鉴权已过）。
// 之前 110001 是 `/c/c/post/add` 这个**客户端端点**不吃 form 表单，不是指纹。

const WEB = 'https://tieba.baidu.com';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 网页端 tbs（与客户端域那个不是一套，别混用）。 */
async function getTbsWeb(bduss) {
  const r = await fetch(`${WEB}/dc/common/tbs?_=${Date.now()}`, {
    headers: {
      'user-agent': WEB_UA,
      cookie: `BDUSS=${bduss}`,
      referer: `${WEB}/`,
      // ⚠️ 少了这个头，未登录以外的判断也会退化成游客
      'x-requested-with': 'XMLHttpRequest',
    },
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  if (Number(j?.is_login) !== 1) throw new Error('贴吧登录态无效（BDUSS 可能过期）：请重新获取');
  const tbs = String(j.tbs || '');
  if (!tbs) throw new Error('拿不到网页端 tbs（贴吧接口变了？）');
  return tbs;
}

const WEB_CODE_TEXT = {
  0: '成功',
  2001: '被系统拦截（内容或账号风控）',
  2007: '内容为空',
  2009: '回复太频繁，等一会儿',
  2010: '该帖子已删除或不存在',
  2021: '账号被禁言',
  2029: '内容包含违禁词',
  232007: '内容为空',
  232009: '回复太频繁',
};
export function explainWebCode(no, errCode, msg) {
  const t = WEB_CODE_TEXT[Number(no)] || WEB_CODE_TEXT[Number(errCode)];
  const tail = msg ? `（${msg}）` : '';
  return t ? `${t}${tail}` : `贴吧返回 no=${no}${errCode ? ` err_code=${errCode}` : ''}${tail}`;
}

/**
 * 回复某一层下面的楼中楼。
 *
 * 参数（2026-12-11 实测）：
 *   ie / kw / fid / tbs / tid / content / quote_id=<楼层 pid>
 *   repost_id=<楼中楼 spid>（可选，回复楼中楼里某一条时带上）
 *
 * 「回复谁」是靠正文前缀文本表达的（贴吧的惯例），所以给了 replyTo 时
 * 自动在正文前面加 `回复 @某某 : `，与网页端行为一致。
 */
export async function addSubReply({ tid, pid, spid = '', replyTo = '', content, bduss }) {
  const text = String(content || '').trim();
  if (!text) throw new Error('回复内容是空的');
  if (!pid) throw new Error('缺楼层 pid（要回到哪一层下面）');

  const meta = { forum: await threadMeta(tid) };

  const body = String(replyTo || '').trim()
    ? `回复 @${String(replyTo).trim()} : ${text}`
    : text;

  const tbs = await getTbsWeb(bduss);
  const form = new URLSearchParams({
    ie: 'utf-8',
    kw: meta.forum.name,
    fid: meta.forum.fid,
    tbs,
    tid: String(tid),
    content: body,
    quote_id: String(pid),
  });
  // 只有真要回到某条楼中楼时才带 spid；`0`/空都不带，免得服务端当成无效目标
  const sp = String(spid || '').trim();
  if (sp && sp !== '0') form.set('repost_id', sp);

  const r = await fetch(`${WEB}/f/commit/post/add`, {
    method: 'POST',
    headers: {
      'user-agent': WEB_UA,
      cookie: `BDUSS=${bduss}`,
      referer: `${WEB}/p/${tid}`,
      'x-requested-with': 'XMLHttpRequest',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  });
  const raw = await r.text();
  let j = null;
  try { j = JSON.parse(raw); } catch { /* 下面统一报 */ }
  if (!j) throw new Error(`贴吧返回非 JSON（HTTP ${r.status}）：${raw.slice(0, 100)}`);
  const no = Number(j.no ?? j.err_code ?? -1);
  if (no !== 0) {
    const e = new Error(`楼中楼回复失败：${explainWebCode(no, j.err_code, j.error_msg || j.error)}`);
    e.code = no;
    e.forum = meta.forum;
    throw e;
  }
  return {
    ok: true,
    pid: String(j?.data?.pid || j?.data?.post_id || ''),
    forum: meta.forum,
    content: body,
  };
}

export async function postForm(endpoint, params, bduss, fetchImpl = globalThis.fetch) {
  const r = await fetchImpl(BASE + endpoint, {
    method: 'POST',
    headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', cookie: `BDUSS=${bduss}` },
    body: packRequest(params, bduss),
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON 交给上层 */ }
  if (!j) throw new Error(`贴吧返回非 JSON（HTTP ${r.status}）：${text.slice(0, 100)}`);
  const code = Number(j.error_code);
  if (code !== 0) {
    const e = new Error(`贴吧接口失败：${explainCode(code, j.error_msg)}`);
    e.code = code;
    throw e;
  }
  return j;
}

const CODE_TEXT = {
  0: '成功',
  4: '参数不对',
  300000: '内容为空',
  320022: 'tbs 校验失败（登录态或 tbs 不对）',
  3280004: '操作太频繁（贴吧限速，等几分钟）',
  340006: '帖子不存在或已删除',
  110001: '未知错误（多半是参数不全或吧 id 不对）',
  1: '贴吧通用错误',
};
export function explainCode(code, msg) {
  const t = CODE_TEXT[Number(code)];
  return t ? `${t}${msg ? `（${msg}）` : ''}` : `${msg || '未知错误'}（code=${code}）`;
}

/** 拿帖子的吧 id / 吧名（发帖写操作要用）。
 *  ⚠️ `rn` 不能给 1：实测（2026-12-11）rn=1 时贴吧直接回
 *  `error 29 这个楼层可能已被删除啦`，rn=2 起才正常。 */
async function threadMeta(tid) {
  const meta = await readThread(tid, { page: 1, rn: 3, withComments: false });
  if (!meta.forum.fid) throw new Error('拿不到吧 id（fid），没法回复');
  return meta.forum;
}

/**
 * 回复主题帖（顶层回复）。会先读一页拿到吧 id/吧名 —— `fid` 不对会被回 110001。
 * 不在这里做额度/间隔判断：调用方（echo index.js）统一做，便于演练模式先短路。
 */
export async function addThreadReply({ tid, content, bduss }) {
  const text = String(content || '').trim();
  if (!text) throw new Error('回复内容是空的');
  const forum = await threadMeta(tid);
  const tbs = await getTbs(bduss);
  let j = null;
  try {
    j = await postForm('/c/c/post/add', {
      tbs,
      kw: forum.name,
      fid: forum.fid,
      tid: String(tid),
      content: text,
      anonymous: '0',
      canNoForum: '0',
      isFeedback: '0',
    }, bduss);
  } catch (e) {
    if (e && typeof e === 'object') e.forum = forum;
    throw e;
  }
  return { ok: true, pid: String(j?.data?.pid || j?.data?.post_id || ''), forum };
}

/** 给某个楼层点赞（obj_type=3 是楼层）。 */
export async function likePost({ tid, pid, bduss }) {
  if (!pid) throw new Error('缺 pid（要点赞哪一层）');
  const tbs = await getTbs(bduss);
  await postForm('/c/c/agree/opAgree', {
    tbs,
    thread_id: String(tid),
    post_id: String(pid),
    obj_type: '3',
    agree_type: '2',
    op_type: '0',
  }, bduss);
  return { ok: true };
}

// ── 流水与额度 ────────────────────────────────────────────────────────

export function readSent() {
  try {
    const j = JSON.parse(fs.readFileSync(SENT_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return Array.isArray(j?.sent) ? j.sent : [];
  } catch { return []; }
}

export function appendSent(entry) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const sent = readSent();
    sent.push({ ts: Date.now(), ...entry });
    while (sent.length > 300) sent.shift();
    fs.writeFileSync(SENT_FILE, JSON.stringify({ sent }, null, 0), 'utf8');
    return true;
  } catch { return false; }
}

/** 记住读过的帖子（tid → 标题/吧名），供回帖流水与刷站日汇总引用。 */
export function rememberThread(tid, info = {}) {
  try {
    const id = String(tid || '').trim();
    if (!/^\d+$/.test(id)) return false;
    fs.mkdirSync(DIR, { recursive: true });
    let map = {};
    try {
      const j = JSON.parse(fs.readFileSync(THREADS_FILE, 'utf8').replace(/^\uFEFF/, ''));
      if (j && typeof j === 'object' && !Array.isArray(j)) map = j;
    } catch { /* 首次写入 */ }
    map[id] = {
      title: String(info.title || '').slice(0, 80),
      fname: String(info.fname || info.forum || '').slice(0, 40),
      ts: Date.now(),
    };
    const keys = Object.keys(map);
    if (keys.length > 800) {
      keys.sort((a, b) => (Number(map[a]?.ts) || 0) - (Number(map[b]?.ts) || 0));
      for (const k of keys.slice(0, keys.length - 800)) delete map[k];
    }
    fs.writeFileSync(THREADS_FILE, JSON.stringify(map), 'utf8');
    return true;
  } catch { return false; }
}

/** 查读过的帖子标题/吧名（查不到返回 null）。 */
export function lookupThread(tid) {
  try {
    const j = JSON.parse(fs.readFileSync(THREADS_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const it = j && typeof j === 'object' ? j[String(tid || '').trim()] : null;
    if (!it || typeof it !== 'object') return null;
    return { title: String(it.title || ''), fname: String(it.fname || '') };
  } catch { return null; }
}

const dayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

/** 今天成功发了几条（回帖 + 点赞分开算）。 */
export function countToday(kind = 'reply') {
  const k = dayKey(Date.now());
  return readSent().filter((s) => s.ok !== false && s.kind === kind && dayKey(Number(s.ts) || 0) === k).length;
}

/** 同一帖上次发言时间（0 = 没发过）。 */
export function lastReplyAt(tid) {
  const rows = readSent().filter((s) => s.kind === 'reply' && s.ok !== false && String(s.tid) === String(tid));
  return rows.length ? Number(rows[rows.length - 1].ts) || 0 : 0;
}

/** 任意帖子上的上次发言时间（跨帖节奏用，不区分 tid）。 */
export function lastReplyAnyAt() {
  const rows = readSent().filter((s) => s.kind === 'reply' && s.ok !== false);
  return rows.length ? Number(rows[rows.length - 1].ts) || 0 : 0;
}
