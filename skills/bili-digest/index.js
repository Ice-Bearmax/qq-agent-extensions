// skills/bili-digest/index.js —— B站速览（子代理刷站）
//
// 把 dsh-bili-subagent 的「派子代理刷 B站，主 AI 负责拟人推送」思路搬进 QQAgent。
// 这里没有真 spawn 一个子代理进程：QQAgent 是无状态会话架构，直接让模型基于
// 工具返回的「标题/播放/字幕/热评」自己写一份摘要再发出去，效果等价、还省一份进程。
//
// 工具清单（loader 会自动加 bili-digest__ 前缀）：
//   bili_search        搜索（带两道硬门槛）
//   bili_subtitle      取字幕正文
//   bili_comments      取热门评论
//   bili_digest        主入口：刷一站 + 写摘要 + 投递
//   bili_status        看调度状态（软依赖 bili-scheduler）
//   bili_whoami        当前登录账号
//   bili_login_start   扫码登录（生成二维码）
//   bili_login_poll    轮询扫码结果并落盘 cookie
//
// 数据层在 ./bili-api.js（纯 Node、零依赖）。

import fs from 'node:fs';
import path from 'node:path';
import { BiliClient, qrLoginStart, qrLoginPoll } from './bili-api.js';
import { extractFromBvid, findFfmpeg, humanTime } from './bili-frames.js';
import { loadSeen, filterFresh, markSeen, pruneSeen, mergeSeen, humanAgo } from './seen-store.js';
import qrcode from './vendor/qrcode.mjs';
import { DATA_DIR } from '../../src/config.js';

const COOKIE_FILE = path.join(DATA_DIR, 'bili-digest', 'cookies.json');
// ── 登录态双写 + 丢失自愈（2026-12-11）────────────────────────────────
// 症状：主人反复问「登录态老是掉」。取证结果不是"B站把登录踢了"——
// 报的是「没有 B站登录态」（我们这边文件里根本没有 SESSDATA），不是 -101。
// 全系统只有一处会删它：下面的 biliLoginClear（rmSync）。两个触发方：
//   ① 控制台「退出登录」按钮（主人自己点的，该删）；
//   ② scripts/bili/QQAgent-B站扫码登录界面自检.mjs —— 它直接 POST 这个动作，
//      跑一次自检就把生产登录态清一次，而症状只表现为"点赞/字幕没登录态"，
//      完全看不出是自检干的（已改成默认跳过）。
// 光把自检关掉还不够：以后再有人误触发，登录照样掉。所以加一层兜底：
//   · saveDataCookie 双写（主 + cookies.bak.json）；
//   · loadDataCookie 主文件缺失/内容不带 SESSDATA 时回落备份，并自动写回主文件；
//   · biliLoginClear 两个都删（"退出登录"语义不能留能自愈的备份），但**留一行日志**，
//     下次再出现"老是掉"能查到是谁在什么时候清的。
const COOKIE_BAK = path.join(DATA_DIR, 'bili-digest', 'cookies.bak.json');
const LOGIN_LOG = path.join(DATA_DIR, 'bili-digest', 'login-log.txt');

let apiRef = null;
let client = null;
let lastQrKey = '';
let runtimeCookie = ''; // 扫码得到的最新 cookie，优先级最高

/** 登录态事件留痕（只记事实，不记凭据内容）。 */
function logLogin(msg) {
  try {
    fs.mkdirSync(path.dirname(LOGIN_LOG), { recursive: true });
    fs.appendFileSync(LOGIN_LOG, `${new Date().toLocaleString('zh-CN')} ${msg}\n`, 'utf8');
  } catch { /* 记录失败不影响功能 */ }
}

/** 读一个 cookie 文件；不是合法 JSON、或内容里没有 SESSDATA 都算"没有"。 */
function readCookieFile(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const c = String(j?.cookie || '');
    return /SESSDATA=/.test(c) ? c : '';
  } catch {
    return '';
  }
}

function loadDataCookie() {
  const main = readCookieFile(COOKIE_FILE);
  if (main) return main;
  // 主文件没了/坏了 → 用备份，并把它写回主文件（自愈，下次别再走这条分支）
  const bak = readCookieFile(COOKIE_BAK);
  if (!bak) return '';
  try {
    fs.writeFileSync(COOKIE_FILE, JSON.stringify({ cookie: bak, ts: Date.now() }), 'utf8');
    logLogin(`主文件缺失或无效，已从 cookies.bak.json 自动恢复（${bak.length} 字节）`);
  } catch { /* 写不回去也不影响这次使用 */ }
  return bak;
}

function saveDataCookie(c) {
  try {
    fs.mkdirSync(path.dirname(COOKIE_FILE), { recursive: true });
    const body = JSON.stringify({ cookie: c, ts: Date.now() });
    fs.writeFileSync(COOKIE_FILE, body, 'utf8');
    fs.writeFileSync(COOKIE_BAK, body, 'utf8');
    // 留痕（2026-12-11）：之前只有「删除」有日志，「写入」没有 —— 于是 cookie 被写成
    // 一份不带 SESSDATA 的空值、登录态"莫名其妙掉了"时，查不出是谁写的。
    // 只记事实（有没有 SESSDATA、多少字节），不记凭据内容。
    logLogin(`saveDataCookie 写入：${/SESSDATA=[^;]{8,}/.test(String(c)) ? '含 SESSDATA' : '不含 SESSDATA（无效）'}，${String(c).length} 字节`);
  } catch (e) {
    apiRef?.warn('写 B站 cookie 失败：', e?.message);
  }
}

function getCookie() {
  return runtimeCookie || loadDataCookie() || (apiRef?.config()?.cookie || '');
}

function refreshClient() {
  client = new BiliClient({ cookie: getCookie() });
  return client;
}

function splitText(text, size) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length ? out : [''];
}

/** 播放量说成人话：12.3万 / 1.2亿。原料单里给数字，模型才知道该不该当回事。 */
function humanPlay(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return `${(v / 1e8).toFixed(1).replace(/\.0$/, '')} 亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1).replace(/\.0$/, '')} 万`;
  return String(v);
}

/** 发布多久了 —— 「2 天前」比 ageDays:2.3 有用，模型能据此说「刚发两天」。 */
function humanAge(ageDays) {
  const d = Number(ageDays) || 0;
  if (d <= 0) return '';
  if (d < 1) return `${Math.max(1, Math.round(d * 24))} 小时前`;
  if (d < 30) return `${Math.round(d)} 天前`;
  return `${Math.round(d / 30)} 个月前`;
}

/**
 * 字幕压一句能读的话。
 *
 * B站 AI 字幕是一行一句、连标点都没有的 ASR 流，原样截 300 字贴出去
 * 就是一团断句 —— 早先「看点」那一段读起来像乱码，模型也没法据此讲话。
 * 这里只留开头一小段，末尾加省略号，够判断"这期在讲什么"就行。
 */
function condense(text, max = 150) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 没字幕时「听」一遍视频音频，拿回它说了什么。
 *
 * 为什么需要：字幕只有三种状态 —— 有、没有、没登录拿不到。后两种情况下模型
 * 只能靠标题 + 简介 + 热评猜内容，抽帧又只知道画面。对「讲了个啥」这类问题，
 * 唯一靠谱的原料就是声音本身。
 *
 * 走软依赖 `media.transcribe-audio`（speech-to-text 技能提供）：
 *   · 技能没装 / 被关掉 → 静默返回空串，刷站照旧只用文字原料，不会整轮失败；
 *   · 只转前 `clipSeconds` 秒 —— 20 分钟的视频转全片能把刷站拖成十分钟。
 * 前 3 分钟足够判断"这期在讲什么"，其余内容交给标题和热评补。
 */
async function listenVideo(c, bvid, clipSeconds = 180) {
  try {
    const cap = apiRef?.capability;
    if (typeof cap !== 'function') return '';
    const info = await c.audioStream(bvid);
    if (!info?.url) return '';
    const r = await cap('media.transcribe-audio', {
      input: info.url,
      headers: c.streamHeaders ? c.streamHeaders() : {},
      clipSeconds
    });
    if (!r?.ok) return '';
    return String(r.text || '');
  } catch (error) {
    apiRef?.log?.(`听音频失败（${bvid}）：${error?.message ?? error}`);
    return '';
  }
}

/** 简介是不是标题的复读（去掉标点空白后比对，常见的赛程/活动页就是这样）。 */
function sameText(a, b) {
  const norm = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '');
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x.includes(y) || y.includes(x);
}

// ───────────────────── 扫码登录（设置页与工具共用） ─────────────────────
//
// 为什么要有这一层：登录态本来只有"扫码"和"手填 cookie"两条路。
// 早先只有 bili_login_start/poll 这两个**模型工具**，它们返回的是
// 一段 URL 文本 —— 用户得让机器人把链接发到 QQ 里再去点，多绕两跳；
// 而设置页上那个「B站登录态」输入框只接受手填 SESSDATA，容易被误解成
// "这就是获取登录态的正常方式"。实际上手填是最脏的兜底：要从浏览器
// 开发者工具里翻 Cookie，粘错一个字就静默失败。
//
// 所以这里把两条路都摆到设置页上：点一下出二维码 → 手机 B站 App 扫
// → 自动落盘。手填输入框保留，但文案改成"兜底路径"。
//
// ⚠️ 动作函数的签名是 routes.js 定的 `fn(settings, ctx)`（见
//    POST /api/skills/:id/test）。所以下面三个导出**必须**把第一个参数
//    当设置对象吞掉，不能当成 key —— 早先写 biliLoginPoll(key) 时，
//    设置对象被当成 qrcode_key 发给了 B站，永远返回"未扫码"。

/** 当前生效的 cookie（扫码结果 > data 文件 > 手填设置）。 */
export function currentCookie() {
  return getCookie();
}

/**
 * 生成登录二维码。
 * @returns {Promise<{qrDataUrl:string, url:string, expiresInSec:number, message:string}>}
 */
async function startQrLogin() {
  const { url, key } = await qrLoginStart();
  lastQrKey = key;
  // 二维码直接在这一层渲成 data URL：前端不用引入任何二维码库，
  // 也不用把 bilibili 的登录 URL 暴露成可点击链接（点开是给手机扫的，
  // 在桌面浏览器里打开只会看到一个空白授权页）。
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  return {
    qrDataUrl: qr.createDataURL(6, 24),
    // key 不外传：它等同于"这次登录会话"，只有本进程需要
    url,
    expiresInSec: 180,   // B站官方 180 秒后返回 86038 过期
    message: '用 B站 App 扫一扫 → 手机上点确认',
  };
}

/** 当前登录态概览。**故意不导出**：它不是给外部调的动作，
 *  而是被 biliLoginPoll「没有待扫码任务」时复用的一段内部查询。 */
async function describeLoginState() {
  const cookie = getCookie();
  if (!/SESSDATA=/i.test(cookie)) {
    return {
      ok: true,
      status: 'logged-out',
      loggedIn: false,
      message: cookie
        ? '有 cookie 但不含 SESSDATA，可能填错了'
        : '未登录（能搜，但结果更受限）',
    };
  }
  let name = '';
  let mid = 0;
  try {
    const me = await refreshClient().whoami();
    if (me.isLogin) { name = me.name; mid = me.mid; }
  } catch { /* 网络问题不影响"有凭证"这个事实 */ }
  return {
    ok: true,
    status: 'logged-in',
    loggedIn: true,
    name, mid,
    source: runtimeCookie ? '扫码' : (loadDataCookie() ? '扫码（已保存）' : '手填'),
    message: name ? `已登录：${name}（UID ${mid}）` : '有登录凭证，但取账号信息失败（网络？）',
  };
}

/** 动作：扫码登录（出二维码）。 */
export async function biliLoginStart(_settings) {
  const r = await startQrLogin();
  return { ok: true, ...r };
}

/** 动作：检查扫码结果。
 *
 *  这里有意把「没有待扫码任务」和「查当前登录态」合成一件事：
 *  用户点这个按钮时想问的其实是"我到底登上没有"，而不是"有没有进行中的会话"。
 *  早先它只答后者，于是刚打开设置页点一下会说"没有进行中的登录" ——
 *  等于什么都没告诉用户，还得再点一个按钮才知道自己已登录。
 */
export async function biliLoginPoll(_settings) {
  if (!lastQrKey) return describeLoginState();
  const r = await qrLoginPoll(lastQrKey);
  if (r.status === 'confirmed') {
    if (!r.cookie) {
      // Set-Cookie 拿不到 = B站改了口径，别假装成功
      lastQrKey = '';
      return { ok: false, status: 'failed', message: '扫码已确认，但没拿到登录凭证（B站接口可能变了），请重试' };
    }
    runtimeCookie = r.cookie;
    saveDataCookie(r.cookie);
    const c = refreshClient();
    lastQrKey = '';
    let name = '';
    let mid = 0;
    try {
      const me = await c.whoami();
      if (me.isLogin) { name = me.name; mid = me.mid; }
    } catch { /* 拿账号名失败不影响登录本身 */ }
    return {
      ok: true,
      status: 'confirmed',
      name, mid,
      message: name ? `已登录：${name}（UID ${mid}）` : '登录成功，凭证已保存',
    };
  }
  if (r.status === 'expired') {
    lastQrKey = '';
    return { ok: true, status: 'expired', message: '二维码已过期，请重新扫码' };
  }
  if (r.status === 'scanned') return { ok: true, status: 'scanned', message: '已扫描，请在手机上点「确认登录」' };
  return { ok: true, status: 'waiting', message: '等待扫码…' };
}

/**
 * 动作：退出登录（清掉扫码/文件保存的登录态，手填设置不受影响）。
 *
 * 二次确认（2026-12-11）：这一步是真删文件，且删的是两份（主 + 备份），删完没法自愈。
 * 12:33 那次修的只是"自检默认不调用"，但**接口本身还是谁 POST 谁就能删** ——
 * 任何脚本、任何误触都能把生产登录态清掉，而且症状只表现为"点赞/锐评没登录态"。
 * 所以把确认令牌收到路由层透传的 ctx.confirm 上：没有 `biliLoginClear` 这个令牌一律拒绝。
 */
export function biliLoginClear(_settings, ctx = {}) {
  if (ctx?.confirm !== 'biliLoginClear') {
    logLogin('biliLoginClear 被拒绝：调用方没带确认令牌（脚本/自检/误触）');
    return {
      ok: false,
      status: 'refused',
      message: '退出登录会真删登录态，必须由界面按钮二次确认；脚本调用一律拒绝',
    };
  }
  runtimeCookie = '';
  // 留痕（不存凭据副本，只记事实）：下次又出现「登录态老是掉」时，这行日志能直接答
  // 「谁清的、什么时候、当时有没有文件」。
  let existed = false;
  let size = 0;
  try {
    if (fs.existsSync(COOKIE_FILE)) {
      existed = true;
      size = fs.statSync(COOKIE_FILE).size;
    }
  } catch { /* 读大小失败不影响后面清理 */ }
  try { fs.rmSync(COOKIE_FILE, { force: true }); } catch { /* 没文件也算清干净 */ }
  // 备份必须一起删 —— 「退出登录」不能留一个能自动登回去的文件。
  try { fs.rmSync(COOKIE_BAK, { force: true }); } catch { /* 同上 */ }
  logLogin(`biliLoginClear 执行：主文件${existed ? `存在（${size} 字节）→ 已删除` : '本来就没有'}，备份一并删除`);
  refreshClient();
  const stillHandFilled = Boolean(apiRef?.config()?.cookie);
  return {
    ok: true,
    status: 'cleared',
    message: stillHandFilled
      ? '已清掉扫码凭证；设置里的手填 cookie 仍生效（要彻底退出请一并清空它并保存）'
      : '已退出登录，当前为未登录态',
  };
}

export async function setup(api) {
  apiRef = api;

  // ── bili_search ───────────────────────────────────────────────
  api.registerTool({
    id: 'bili_search',
    name: 'B站搜索',
    description: '按关键词搜 B站视频，自动用「最低播放量 / 最低发布天数」两道门槛过滤。返回视频列表（标题/UP/播放量/链接）。',
    category: 'query',
    icon: '🔍',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '搜索词，如「机械键盘」「今日热门」' },
        minPlay: { type: 'number', description: '最低播放量门槛（覆盖设置）' },
        minDays: { type: 'number', description: '最低发布天数门槛（覆盖设置）' },
        limit: { type: 'number', description: '返回几个' }
      },
      required: ['keyword']
    },
    async execute(_ctx, args) {
      try {
        const cfg = api.config();
        const c = refreshClient();
        const videos = await c.searchVideos(args.keyword || cfg.defaultKeyword || '今日热门', {
          minPlay: args.minPlay ?? cfg.minPlay ?? 0,
          minDays: args.minDays ?? cfg.minDays ?? 0,
          limit: Math.min(args.limit ?? cfg.limit ?? 3, 10)
        });
        if (!videos.length) {
          return { content: '没找到符合门槛的视频（可能播放量/发布时间不够）。换关键词或放宽门槛试试。' };
        }
        // 排版与 bili_digest 保持一致：给的是原料，不是可以直接粘出去的成品。
        // 早先这里用「UP：…｜播放 …」连排，模型会顺手抄成一条条播报。
        const text = videos
          .map((v, i) => {
            const meta = [`UP ${v.author}`, `${humanPlay(v.play)} 播放`];
            const age = humanAge(v.ageDays);
            if (age) meta.push(`${age}发的`);
            return `${i + 1}. ${v.title}\n   ${meta.join(' · ')}\n   ${v.url}`;
          })
          .join('\n');
        return { content: `找到 ${videos.length} 个（已过门槛）。说的时候用自己的话，别照抄字段：\n${text}` };
      } catch (e) {
        return { content: `搜索失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_subtitle ─────────────────────────────────────────────
  api.registerTool({
    id: 'bili_subtitle',
    name: 'B站字幕',
    description: '取某个视频的字幕正文（优先 AI 字幕）。参数 bvid：BV 号、av 号、任意 B站视频链接都认（会自动换算成 BV 号）。',
    category: 'query',
    icon: '📝',
    parameters: {
      type: 'object',
      properties: { bvid: { type: 'string', description: '视频 BV 号，如 BV1abc...；av1174... 或视频链接也认' } },
      required: ['bvid']
    },
    async execute(_ctx, args) {
      try {
        const c = refreshClient();
        const subs = await c.subtitles(args.bvid);
        if (!subs.length) {
          // 区分「真没字幕」和「没登录拿不到」—— 后者扫码登录后就有了
          if (subs.needLogin) {
            return { content: '这个视频有字幕，但当前未登录 B站，拿不到字幕轨。先 bili_login_start 扫码登录。' };
          }
          // 真没字幕：用本地 SenseVoice 听一遍音频（2026-12-22）。
          // 前 5 分钟，长视频也够判断它主要在讲什么。
          const heard = await listenVideo(c, args.bvid, 300);
          if (heard) {
            return {
              content: '这个视频没有字幕轨，以下是本地语音识别听出来的内容'
                + `（前 5 分钟，可能有同音错字）：\n${heard.slice(0, 4000)}`
            };
          }
          return {
            content: '这个视频没有字幕，本地语音识别也没听出内容'
              + '（可能没装「语音转文字」技能、音频下载失败，或视频没人说话）。'
          };
        }
        const ai = subs.find((s) => s.isAi) || subs[0];
        const text = await c.subtitleText(ai.url);
        if (!text) return { content: '字幕下载为空。' };
        return {
          content: `字幕（${ai.lanDoc || ai.lan}${ai.isAi ? '·AI' : ''}）前 4000 字：\n${text.slice(0, 4000)}`
        };
      } catch (e) {
        return { content: `取字幕失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_comments ─────────────────────────────────────────────
  api.registerTool({
    id: 'bili_comments',
    name: 'B站热评',
    description: '取某个视频的热门评论。参数 bvid（BV 号 / av 号 / 视频链接都认）。',
    category: 'query',
    icon: '💬',
    parameters: {
      type: 'object',
      properties: {
        bvid: { type: 'string', description: '视频 BV 号（av 号或链接也认）' },
        limit: { type: 'number', description: '取几条，默认 5' }
      },
      required: ['bvid']
    },
    async execute(_ctx, args) {
      try {
        const c = refreshClient();
        const cmts = await c.comments(args.bvid, { limit: Math.min(args.limit ?? 5, 20) });
        if (!cmts.length) return { content: '这个视频还没有评论。' };
        const text = cmts.map((m, i) => `${i + 1}. ${m.uname}（赞 ${m.like}）：${m.message}`).join('\n');
        return { content: `热门评论：\n${text}` };
      } catch (e) {
        return { content: `取评论失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_frames（让模型真的看见画面）─────────────────────────────
  //
  // 字幕只能告诉模型"说了什么"，告诉不了"画面里是什么"。有人发 B站链接时，
  // 光靠标题+字幕猜内容很容易说空话；抽几帧出来，它至少知道自己在讲什么。
  api.registerTool({
    id: 'bili_frames',
    name: 'B站视频画面',
    description:
      '抽某个 B站视频的几张画面截图，你能真的看见视频里长什么样。参数是 bvid：BV 号、av 号、视频链接都认（2026-10-31 起自动换算 —— 以前只认 BV，模型从 av 链接里抠出 av 号传进来会被接口拒）。别人发来 B站链接问"这视频讲啥/好看吗"，或你觉得只靠字幕猜不出内容时用它。抽到的是均匀分布的关键帧截图，不是连续视频 —— 帧与帧之间发生的事你没看到，别替它说话。',
    category: 'query',
    icon: '🖼️',
    parameters: {
      type: 'object',
      properties: {
        bvid: { type: 'string', description: '视频 BV 号，如 BV1xx411c7mD（av 号或视频链接也认）' },
        count: { type: 'number', description: '抽几张，默认用设置里的值（默认 3）' }
      },
      required: ['bvid']
    },
    async execute(_ctx, args) {
      try {
        const cfg = api.config();
        const c = refreshClient();
        const want = Math.max(1, Math.min(12, Math.round(Number(args.count) || Number(cfg.framesPerVideo) || 3)));
        let title = '';
        try { title = (await c.videoInfo(args.bvid)).title; } catch { /* 标题拿不到不影响看图 */ }
        const r = await extractFromBvid({
          client: c,
          bvid: args.bvid,
          count: want,
          maxWidth: Number(cfg.frameWidth) || 640,
          quality: Number(cfg.frameQuality) || 4,
          ffmpegPath: String(cfg.ffmpegPath || '')
        });
        if (!r.frames.length) {
          return { content: `没能抽出画面：${r.error || '未知原因'}（可以先让用户发个 BV 号再试）`, isError: true };
        }
        const stamp = r.frames.map((f) => humanTime(f.sec)).join('、');
        const parts = [{
          type: 'text',
          text:
            `${title ? `《${title}》` : '这个视频'}的画面截图 ${r.frames.length} 张` +
            `${r.durationSec ? `（全长 ${humanTime(r.durationSec)}）` : ''}，按时间顺序：第 ${stamp}。` +
            '\n这是截图不是连续视频，帧之间的过程你看不到，描述时别说成你看见了全过程。'
        }];
        for (const f of r.frames) parts.push({ type: 'image_url', image_url: { url: f.dataUrl } });
        return { content: parts };
      } catch (e) {
        return { content: `抽帧失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_digest（主入口）───────────────────────────────────────
  //
  // ⚠️ 这个工具**只取原料，不发消息**。
  //
  // 早先它自己在内部拼好「📺 B站速览 · 今日热门（挑 3 个）」+「【标题】/UP：…｜
  // 播放 …｜链接」的模板，然后直接 sendTextBatch 推到群里 —— 模型看到工具结果时
  // 消息早就出去了，根本没有改口的余地。skill.json 里写着"由你用自己的口吻组织
  // 成一段好读的介绍"，代码却把这条路堵死了，于是群里每次都是一模一样的播报腔。
  //
  // 现在把它拆成两半：工具负责确定性的部分（搜索、门槛、字幕、热评），
  // 组织语言交给模型（用 send_message 自己发）。要发空间就传 delivery=qzone，
  // 那条路没有"模型口吻"可言（说说正文也得模型写），所以单独保留 compose。
  api.registerTool({
    id: 'bili_digest',
    name: 'B站速览（取原料）',
    description:
      '刷一站 B站：搜视频、挑最值得看的几个、读字幕和热评，把原料交给你。它**不会自己发消息** —— 你拿到原料后用自己的口气讲给群里，再用 send_message 发出去。群友喊「刷刷B站」就调它。',
    category: 'query',
    icon: '📺',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '搜索词，留空用默认' },
        limit: { type: 'number', description: '挑几个视频，默认 3' }
      }
    },
    async execute(_ctx, args) {
      try {
        const cfg = api.config();
        const c = refreshClient();
        const keyword = args.keyword || cfg.defaultKeyword || '今日热门';
        const limit = Math.min(args.limit ?? cfg.limit ?? 3, 5);

        // 去重：先多捞一批候选，再剔掉最近推过的，最后才截到 limit。
        // 只捞 limit 个的话，热门榜前 3 名只要有一个昨天推过，今天就只剩 2 条可讲，
        // 而且会越刷越少（热门榜几天内基本不换）。
        // ⚠️ 不能写 `Number(cfg.dedupeDays) ?? 7`：`??` 只挡 null/undefined，
        // Number(undefined) 是 NaN，会漏过去变成"不去重"（§145 踩过同一类坑）。
        const rawDays = Number(cfg.dedupeDays);
        const dedupeDays = cfg.dedupe === false ? 0 : (Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 7);
        const poolSize = dedupeDays > 0 ? Math.min(30, Math.max(limit * 3, 10)) : limit;
        const pool = await c.searchVideos(keyword, {
          minPlay: cfg.minPlay ?? 0,
          minDays: cfg.minDays ?? 0,
          limit: poolSize
        });
        if (!pool.length) {
          return { content: `「${keyword}」没刷到符合门槛的视频（播放量/发布时间卡住了）。换个词，或让主人把门槛调低。` };
        }

        // 已推记录：bvid 在本文件里（seen-store.js）落盘，默认 7 天内不再推第二次。
        let videos = pool.slice(0, limit);
        let skipped = [];
        if (dedupeDays > 0) {
          const seen = pruneSeen(loadSeen(), { maxAgeDays: dedupeDays });
          const r = filterFresh(pool, seen);
          videos = r.fresh.slice(0, limit);
          skipped = r.skipped;
        }

        // 一条都不剩：别静默返回空，把"最近推过什么"摊开给模型 ——
        // 它可以换关键词再刷一次，也可以直接跟群里说"今天没新的"。
        if (!videos.length && skipped.length) {
          const seenAll = pruneSeen(loadSeen(), { maxAgeDays: dedupeDays });
          const ago = new Map(seenAll.map((x) => [x.bvid, humanAgo(x.ts)]));
          const lines = skipped.slice(0, 5).map((v, i) => `${i + 1}. ${v.title}（${ago.get(v.bvid) || '最近'}推过）`);
          return {
            content:
              `「${keyword}」这波刷到 ${pool.length} 个，但 ${skipped.length} 个最近都推过了，没有新货：\n` +
              lines.join('\n') +
              `\n\n别硬凑：可以换个关键词再刷一次，也可以直接跟群里说今天没啥新鲜的。` +
              `不要把推过的换个说法再讲一遍。`,
            isError: false
          };
        }

        // 记下这次交出去的 bvid。记的是"交给了模型"，不是"模型确实讲了"——
        // 工具层听不到模型最后说了什么，宁可漏推也不重推。
        if (dedupeDays > 0 && videos.length) markSeen(videos);

        // 画面：给前 framesVideos 个视频各抽 framesPerVideo 张。
        // 抽帧要真下载视频片段，是有成本的（网络 + ffmpeg），所以默认只给最靠前的
        // 几个抽，而不是每个都抽 —— 一次 digest 3 个视频各 3 张既慢又贵。
        const wantFrames = Math.max(0, Math.min(12, Math.round(Number(cfg.framesPerVideo ?? 3))));
        const framesTop = Math.max(0, Math.min(5, Math.round(Number(cfg.framesVideos ?? 2))));
        const ffPath = String(cfg.ffmpegPath || '');
        const ffOk = wantFrames > 0 ? Boolean(await findFfmpeg(ffPath)) : false;

        const parts = [{
          type: 'text',
          text:
            `刷到 ${videos.length} 个（关键词「${keyword}」）。以下是原料，不是要发出去的话 —— 拿它判断哪个值得安利，别照着念：` +
            (wantFrames > 0 && !ffOk ? '\n（本机没找到 ffmpeg，这一轮拿不到画面，只有文字原料 —— 别编你没看到的画面）' : '')
        }];

        for (const [i, v] of videos.slice(0, limit).entries()) {
          const meta = [`UP ${v.author}`, `${humanPlay(v.play)} 播放`];
          const age = humanAge(v.ageDays);
          if (age) meta.push(`${age}发的`);
          const lines = [`${i + 1}. ${v.title}`, `   ${meta.join(' · ')}`, `   ${v.url}`];

          let sub = '';
          let subNote = '';
          try {
            const subs = await c.subtitles(v.bvid);
            if (subs.length) {
              const ai = subs.find((s) => s.isAi) || subs[0];
              const t = await c.subtitleText(ai.url);
              sub = condense(t, 150);
            } else if (subs.needLogin) {
              // 单独一行，不混进「说了啥」—— 它不是内容，是"这条我读不到"
              subNote = '这期有字幕但没登录拿不到，别猜它讲了什么';
            }
          } catch { /* 字幕拿不到不影响其它信息 */ }

          // 没有字幕轨就听一遍音频（2026-12-22）：标题+简介猜不出"讲了什么"，
          // 抽帧只知道画面 —— 声音才是内容本身。只转前 3 分钟，够判断值不值得推。
          if (!sub && !subNote) {
            const heard = await listenVideo(c, v.bvid, 180);
            if (heard) sub = condense(heard, 150);
          }

          let hot = '';
          try {
            const cmts = await c.comments(v.bvid, { limit: 3 });
            hot = cmts.slice(0, 2).map((m) => m.message).filter(Boolean).join(' / ');
          } catch { /* 评论拿不到不影响其它信息 */ }

          // 「说了啥」这四个字会把模型往"复述内容"上带 —— 它照着这段念一遍就完事，
          // 群里看到的就成了观后感而不是安利。改标成"只给你判断用的"。
          if (sub) lines.push(`   大概讲啥（只给你判断值不值得推，**别照着复述**）：${sub}`);
          else if (v.description && !sameText(v.description, v.title)) {
            // 赛程类视频的简介就是标题复读一遍，留着只会让模型把同一句话写两遍
            lines.push(`   简介：${condense(v.description, 100)}`);
          }
          if (subNote) lines.push(`   ${subNote}`);
          if (hot) lines.push(`   热评：${hot.length > 120 ? hot.slice(0, 120) + '…' : hot}`);

          // 画面截图紧跟在它所属的视频后面：模型拿到的是一条拼好的消息，
          // 图片会被并成一批附在最后，所以文字必须先说清"下面 N 张是这个的"。
          let shots = [];
          if (wantFrames > 0 && ffOk && i < framesTop) {
            try {
              const r = await extractFromBvid({
                client: c,
                bvid: v.bvid,
                count: wantFrames,
                maxWidth: Number(cfg.frameWidth) || 640,
                quality: Number(cfg.frameQuality) || 4,
                ffmpegPath: ffPath
              });
              shots = r.frames || [];
            } catch { /* 某个视频抽不出画面不影响其它视频 */ }
          }
          if (shots.length) {
            lines.push(
              `   下面 ${shots.length} 张是它的画面（第 ${shots.map((f) => humanTime(f.sec)).join('、')}），是真截图，可以据此描述画面`
            );
          }

          parts.push({ type: 'text', text: lines.join('\n') });
          for (const f of shots) parts.push({ type: 'image_url', image_url: { url: f.dataUrl } });
        }

        parts.push({
          type: 'text',
          text: [
            '',
            '——怎么发——',
            '⚠️ 你是在**安利**，不是在写观后感：说清"这是个什么"＋"为什么你会想点开"，剩下的留给他自己看。',
            '别把视频内容从头讲到尾，别剧透结局/反转/包袱 —— 剧透完人家就不用点开了。',
            '别复述上面的"大概讲啥"，那行只是给你判断值不值得推的。',
            '别用"这期讲了／视频介绍了／主要内容是"这类总结腔开头。',
            '看过画面的，可以用画面里的一个具体镜头当钩子（"开场就是一整窝白蚁"）；没画面的别装作看过。',
            '标题照抄会带【】和一大堆修饰词，用你自己的话说明白就行。',
            '热评里的 @某人 和颜文字是别人的话，别抄，最多一句"评论区在说啥"。',
            '播放量只在确实夸张时才提；链接贴在提到它的那句话后面，不要集中堆在最后。',
            '可以只讲一两个，剩下的顺口带过，不要一二三条对齐着写。',
            '要发空间就自己写好正文再调 bili_post_qzone，别把这段原料原样搬过去。',
            '',
            // 2026-10-31 主人：「不强制发送信息 → 可以说也可以不说」。
            // 原来这里写的是「别只看不说话：拿到原料就要么安利两句发出去，要么说一句
            // 今天没啥好看的」—— 等于逼模型每次都得吐点东西，宁可讲一句平淡的也不许闭嘴。
            // 现在把「不说」放成一个正当选项：真没值得讲的，安静结束就行，
            // 不用为了交差硬凑一句。但也不能把原料咽下去装没看过（那等于白刷），
            // 所以下面是二选一，不是一个必选项。
            '⚠️ 说完不说由你定：有真觉得值得看的就安利两句；**都不值得讲就不说话，直接结束这轮**，不用交差。'
          ].join('\n')
        });

        return { content: parts };
      } catch (e) {
        return { content: `刷站失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_post_qzone（发空间，正文由模型写）─────────────────────
  //
  // 空间说说没有"群聊口吻"这回事 —— 正文本来就得模型写。所以这里保留
  // 一条投递通道，但要求消息正文由调用方传入，工具不自己拼模板。
  api.registerTool({
    id: 'bili_post_qzone',
    name: 'B站速览发空间',
    description: '把已经写好的一段 B站推荐正文发成 QQ 空间说说。正文必须由你写好再传进来，这个工具只负责投递。',
    category: 'messaging',
    icon: '📮',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '说说正文，你自己写的，不是工具给的原料' }
      },
      required: ['text']
    },
    async execute(ctx, args) {
      const text = String(args.text || '').trim();
      if (!text) return { content: '正文是空的，先写好再说。', isError: true };
      try {
        await ctx.onebot.call('send_qzone_msg', { content: splitText(text, 1000)[0], ugc_right: 1, images: [] });
        return { content: '已发到空间。不要在群里复述说说内容。' };
      } catch (e) {
        return { content: `发空间失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_status ───────────────────────────────────────────────
  api.registerTool({
    id: 'bili_status',
    name: 'B站刷站状态',
    description: '看今天自动刷过没、下次何时、额度剩多少。依赖 bili-scheduler 插件；没装就只报手动状态。',
    category: 'query',
    icon: '📊',
    parameters: { type: 'object', properties: {} },
    async execute(_ctx) {
      const scheduler = api.capability('bili.duty-status'); // 软依赖
      const cfg = api.config();
      const login = refreshClient().isLoggedIn();
      let extra = '';
      if (scheduler && typeof scheduler === 'object') {
        // 2026-11-24：口径改成「实际看完的部数」（watch 模式），不再按排班次数报
        const by = scheduler.countedBy || '排班次数';
        const unit = String(by).includes('部') ? '部' : '次';
        const cap = scheduler.maxRunsPerDay ? ` / ${scheduler.maxRunsPerDay}` : '';
        extra =
          `\n自动刷：${scheduler.summary || '已启用'}` +
          `\n下次：${scheduler.nextRun || '未知'}` +
          `\n今日已看：${scheduler.todayRuns ?? '?'}${cap} ${unit}（按${by}计）`;
      } else {
        extra = '\n（未装 bili-scheduler 插件：只有手动触发，没有定时自动刷）';
      }
      return {
        content: `登录态：${login ? '已登录' : cfg.cookie || runtimeCookie ? '有 cookie' : '未登录（搜索受限）'}${extra}`
      };
    }
  });

  // ── bili_whoami ───────────────────────────────────────────────
  api.registerTool({
    id: 'bili_whoami',
    name: 'B站当前账号',
    description: '看当前 B站登录的是哪个账号。',
    category: 'query',
    icon: '👤',
    parameters: { type: 'object', properties: {} },
    async execute(_ctx) {
      try {
        const me = await refreshClient().whoami();
        return {
          content: me.isLogin
            ? `已登录：${me.name}（UID ${me.mid}，Lv${me.level}）`
            : '未登录（使用未登录态搜索，结果受限）。'
        };
      } catch (e) {
        return { content: `查询失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_login_start ──────────────────────────────────────────
  api.registerTool({
    id: 'bili_login_start',
    name: 'B站扫码登录',
    description: '生成 B站登录二维码。返回的 url 是二维码图片，发给用户扫；扫完调 bili_login_poll 确认。',
    category: 'query',
    icon: '🔑',
    parameters: { type: 'object', properties: {} },
    async execute(_ctx) {
      try {
        const { url, expiresInSec } = await startQrLogin();
        return {
          content:
            `请打开 B站 App 扫这个二维码登录（${Math.round(expiresInSec / 60)} 分钟内有效）：\n${url}\n\n` +
            '扫完调 bili_login_poll 确认。'
        };
      } catch (e) {
        return { content: `生成二维码失败：${e.message}`, isError: true };
      }
    }
  });

  // ── bili_login_poll ───────────────────────────────────────────
  api.registerTool({
    id: 'bili_login_poll',
    name: 'B站登录轮询',
    description: '轮询扫码状态；确认成功后自动保存登录态到 DATA_DIR。',
    category: 'query',
    icon: '⏳',
    parameters: { type: 'object', properties: {} },
    async execute(_ctx) {
      try {
        // 与设置页共用同一段逻辑，文案在这里做面向聊天的润色
        const r = await biliLoginPoll();
        if (r.status === 'confirmed') return { content: `✅ ${r.message}，现在可以刷 B站了。` };
        if (r.status === 'expired') return { content: r.message };
        if (r.status === 'scanned') return { content: r.message };
        // 没有待扫码任务时 biliLoginPoll 回的是「当前登录态」，
        // 直接说明现状；未登录才提示去扫码，别让模型无脑再开一个二维码。
        if (r.status === 'logged-in') return { content: `${r.message}` };
        if (r.status === 'logged-out') {
          return { content: `${r.message}。要登录就调 bili_login_start 生成二维码。` };
        }
        return { content: '等待扫码中……扫完再调一次 bili_login_poll。' };
      } catch (e) {
        return { content: `轮询失败：${e.message}`, isError: true };
      }
    }
  });
}
