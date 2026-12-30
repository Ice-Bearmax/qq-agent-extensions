/**
 * hot-trend-tracker —— 热梗事件收集（确定性型插件 / API v1）
 *
 * ── 它解决什么 ────────────────────────────────────────────────────────────
 * 机器人平时是"被动"的：群里没人提，它就不知道外面发生了什么。想让它跟上
 * 最近的梗和热点，原生只有一条路 —— 每次聊到都现场 web_search + web_fetch，
 * 又慢又费 token，而且当前配置下 webSearch.provider 指向 keyless 的渠道时
 * 直接报错（见 README 的"本机实测"一节）。
 *
 * 本插件把那件事挪到**后台预先做好**：每天固定时间抓一次榜单，压成小卡片存
 * 本地，机器人要用的时候查一下就行。
 *
 * ── 为什么是插件，不是技能 ────────────────────────────────────────────────
 * 判据（src/skills/manifest.js 的 DIR_KIND + plugin-loader 的 lintKindPlacement）：
 *   plugins/ 确定性型 —— 提供能力/钩子，条件满足**必然执行**，不经过 LLM。
 *   skills/  LLM 型   —— 注册工具，用不用由模型自己判断。
 *
 * "每天到点抓一次、抓完落盘、过期删掉" 这件事**不需要任何判断**，也不该让
 * 模型来决定要不要更新知识库（它要是忘了，知识库就馊了）。所以定时抓取这一半
 * 必须是插件，在这里由定时器无条件执行 —— 而且**完全不消耗 token**。
 * 另一半"要不要用、怎么用"由同名技能 hot-trends 负责，那是模型该判断的事。
 *
 * ── 分工边界（和 hot-trends 技能）────────────────────────────────────────
 *   本插件：抓取 / 去重 / 保鲜期 / 落盘 / 统计 / 需要时递一小把热点
 *   hot-trends：注册工具 + 提示词片段，让模型自己决定查不查、怎么用
 *   两者通过能力名 knowledge.hot-trends 连接（软依赖，谁都不硬绑谁）
 *
 * ── 数据来源（本机逐个实测过，都是 keyless 公开接口）────────────────────
 *   贴吧热议   含人工简介，理解"这梗是什么"最好用 → 权重最高
 *   B 站热门   网梗发源地，带 UP 主与视频简介
 *   百度热搜   覆盖面最广，但只有标题
 *   （微博/知乎/tophub/抖音/游戏榜 实测不通或需鉴权，已排除；
 *     B 站 ranking/v2 接口实测返回空，改用实测可用的 popular 接口。）
 *
 * ── 踩坑备忘 ─────────────────────────────────────────────────────────────
 *   · 百度榜单的**真实列表在 data.cards[0].content[0].content**，不是
 *     data.cards[0].content —— 差一层就会解析出 0 条且不报错（典型静默失效）。
 *   · 百度 tab 名写错时接口返回 {"success":false,...} 但仍带 HTTP 200：
 *     必须检查 success 字段，不能只看状态码。
 *   · 简介里带换行/多余空白，落盘前必须压平，否则会破坏小抄的排版与字数估算。
 *   · 配置每次执行现读（cfg()），不在 setup 时快照 —— 用户在界面上改了设置
 *     要立刻生效，而不是等下次重启。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';

const BUILD_TAG = 'v1.1.0';
const STORE_FILE = path.join(DATA_DIR, 'hot-trends.json');
const STORE_VERSION = 1;
// 顺序决定「同样热度时谁先被递出去」：带简介的排前面（模型能理解"这梗是什么"）。
const SOURCE_ORDER = ['tieba', 'zhihu', 'bilibili', 'weibo', 'douyin', 'baidu'];

// 每个来源的权重：贴吧带人工简介 → 最有用；知乎有提问正文摘要 → 次之；
// B 站有 UP/简介；微博热搜最贴当下但只有标题；抖音热榜只有标题+热度；百度只有标题。
const SOURCE_WEIGHT = { tieba: 1.25, zhihu: 1.1, bilibili: 1.0, weibo: 1.05, douyin: 0.95, baidu: 0.95 };
const SOURCE_LABEL = {
  baidu: '百度热搜', tieba: '贴吧热议', bilibili: 'B站热门',
  weibo: '微博热搜', zhihu: '知乎热榜', douyin: '抖音热榜'
};
const SOURCE_PAGE = {
  baidu: 'https://top.baidu.com/board?tab=realtime',
  tieba: 'https://tieba.baidu.com/hottopic/browse/topicList',
  bilibili: 'https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1',
  weibo: 'https://weibo.com/ajax/side/hotSearch',
  zhihu: 'https://api.zhihu.com/topstory/hot-lists/total?limit=40',
  douyin: 'https://www.douyin.com/aweme/v1/web/hot/search/list/'
};

/**
 * 每个来源必须带自己的 Referer。
 * ⚠️ 这里踩过一个坑：为了治百度的风控，曾经给所有请求统一加百度的 Referer，
 * 结果 B 站接口直接返回 403（实测：带百度 referer = 403，带 bilibili.com = 200）。
 * Referer 必须按来源给，不能全局设一个。
 */
const SOURCE_REFERER = {
  baidu: 'https://top.baidu.com/board?tab=realtime',
  tieba: 'https://tieba.baidu.com/',
  bilibili: 'https://www.bilibili.com/',
  weibo: 'https://weibo.com/',
  zhihu: 'https://www.zhihu.com/hot',
  douyin: 'https://www.douyin.com/'
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const DEFAULTS = {
  enabled: true,
  collectHour: 6,
  catchUpOnStart: true,
  checkIntervalMin: 15,
  sourceBaidu: false,
  sourceTieba: true,
  sourceBilibili: true,
  // 2026-12-11 新增三个只读源（主人「能否加入别的社交媒体」→ 选「只读热榜层」）。
  // 默认全开：它们是**免登录公开榜单**，失败也只是少一个源，不影响贴吧/B站。
  // 只读，不做发帖/评论/点赞 —— 那需要各平台登录态与签名，是另一档事。
  sourceWeibo: true,
  sourceZhihu: true,
  sourceDouyin: true,
  perSourceLimit: 20,
  keepDays: 7,
  maxTopics: 300,
  minDescriptionChars: 8,
  injectBrief: true,
  triggerWords: '热搜,热梗,什么梗,最近火,最近流行,最近的梗,网上都在说,新鲜事,新梗,吃瓜,出什么事了,发生什么了,out了',
  maxInjectChars: 480,
  hookCount: 5,
  briefDescChars: 40,
  notifyChatKey: '',
  maxSourceFailures: 5,
  // ── 「说过的梗别再递」（2026-11-03 修热梗重复）──
  // spoken：真在群里讲出来 → 冷却 7 天（这就是主人听到的"重复"）。
  // served：只是递给了模型、还不知道有没有采纳 → 冷却 24 小时，
  //         万一这轮没用上，第二天还能再说，不会永久废掉一条梗。
  usedCooldownHours: 168,
  servedCooldownHours: 24
};

// ───────────────────────────── 运行态（内存，重启即清） ─────────────────────────────

const state = {
  timer: null,
  running: false,        // 抓取进行中，防重入
  startedAt: Date.now(),
  lastRunAt: 0,
  lastRunOk: null,       // null=还没跑过
  lastError: '',
  lastReport: '',        // 最近一次抓取的逐源结果，供 hot_status 显示
  runCount: 0
};

let cfg = () => ({});
let log = () => {};
let warn = () => {};

// ───────────────────────────── 小工具 ─────────────────────────────

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function bool(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  return v !== false;
}

function str(v, dflt = '') {
  const s = String(v ?? '').trim();
  return s || dflt;
}

/** 配置读取：每次现读，缺项用出厂默认补齐。 */
function settings() {
  const s = (typeof cfg === 'function' ? cfg() : null) || {};
  const pick = (k) => (s[k] === undefined || s[k] === null || s[k] === '' ? DEFAULTS[k] : s[k]);
  return {
    enabled: bool(s.enabled, DEFAULTS.enabled),
    collectHour: Math.max(0, Math.min(23, Math.round(num(pick('collectHour'), DEFAULTS.collectHour)))),
    catchUpOnStart: bool(s.catchUpOnStart, DEFAULTS.catchUpOnStart),
    checkIntervalMin: Math.max(1, Math.min(240, Math.round(num(pick('checkIntervalMin'), DEFAULTS.checkIntervalMin)))),
    sourceBaidu: bool(s.sourceBaidu, DEFAULTS.sourceBaidu),
    sourceTieba: bool(s.sourceTieba, DEFAULTS.sourceTieba),
    sourceBilibili: bool(s.sourceBilibili, DEFAULTS.sourceBilibili),
    sourceWeibo: bool(s.sourceWeibo, DEFAULTS.sourceWeibo),
    sourceZhihu: bool(s.sourceZhihu, DEFAULTS.sourceZhihu),
    sourceDouyin: bool(s.sourceDouyin, DEFAULTS.sourceDouyin),
    perSourceLimit: Math.max(5, Math.min(50, Math.round(num(pick('perSourceLimit'), DEFAULTS.perSourceLimit)))),
    keepDays: Math.max(1, Math.min(60, Math.round(num(pick('keepDays'), DEFAULTS.keepDays)))),
    maxTopics: Math.max(20, Math.min(2000, Math.round(num(pick('maxTopics'), DEFAULTS.maxTopics)))),
    minDescriptionChars: Math.max(0, Math.min(100, Math.round(num(pick('minDescriptionChars'), DEFAULTS.minDescriptionChars)))),
    injectBrief: bool(s.injectBrief, DEFAULTS.injectBrief),
    triggerWords: Array.isArray(s.triggerWords) ? s.triggerWords.join(',') : str(s.triggerWords, DEFAULTS.triggerWords),
    maxInjectChars: Math.max(100, Math.min(3000, Math.round(num(pick('maxInjectChars'), DEFAULTS.maxInjectChars)))),
    hookCount: Math.max(1, Math.min(12, Math.round(num(pick('hookCount'), DEFAULTS.hookCount)))),
    briefDescChars: Math.max(0, Math.min(200, Math.round(num(pick('briefDescChars'), DEFAULTS.briefDescChars)))),
    notifyChatKey: str(s.notifyChatKey),
    maxSourceFailures: Math.max(1, Math.min(50, Math.round(num(pick('maxSourceFailures'), DEFAULTS.maxSourceFailures)))),
    // 冷却按「小时」配；0 = 关闭排除（合法意图），非法/缺失回落默认。
    usedCooldownHours: clampHours(s.usedCooldownHours, DEFAULTS.usedCooldownHours),
    servedCooldownHours: clampHours(s.servedCooldownHours, DEFAULTS.servedCooldownHours)
  };
}

/** 冷却小时数：0 = 关闭排除；非法/缺失回落默认。 */
function clampHours(v, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(0, Math.min(24 * 60, Math.round(n)));
}

/** 压平空白：标题/简介里混换行会破坏小抄排版与字数估算。 */
function flatten(s, max = 400) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

/** 去重键：标题归一化（去掉标点/空白/大小写差异）。 */
function dedupeKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：""''《》（）()【】\[\]…—\-~·!?,.;:"']/g, '')
    .slice(0, 40);
}

/**
 * 「同一件事」指纹（2026-11-03 新增）。
 *
 * ── 为什么 `dedupeKey` 不够 ─────────────────────────────────────────────
 * 主人选了「换角度讲同一件事」这档重复。取证：鲸鱼吧那一件事在库里躺着
 * **6 个完全不同的标题**（榜单每天换措辞）：
 *   · 赛博鱼塘!大肥鱼AI涌入鲸鱼吧
 *   · 大肥鱼闹智械危机?吧友打假
 *   · AI被当真人,大肥鱼遭网恋哥骚扰
 *   · 大肥鱼适合做女朋友吗？（2）
 *   · 表情包终极对决,大肥鱼vs滑稽
 *   · 假如带着豆包和蓝色大肥鱼等一众AI穿越到2018年…
 * `dedupeKey` 逐字比对 → 6 条互不相干；标题级冷却 → 讲完第 1 条，第 2~6 条照递。
 *
 * 做法：取标题里的**罕见实词**作指纹（"大肥鱼""鲸鱼""鱼塘"这类专名，
 * 而不是"表情包""大赛""网友"这种到处都是的词）。两条梗只要共享一个罕见词，
 * 就判定为"同一件事"。
 *
 * ⚠️ 刻意不用向量/embedding：这个插件是纯本地的，引入模型依赖会让它在
 * 没网/没 API 时整个失效（本项目已有的教训：旁路功能不能拖垮主功能）。
 */
const EVENT_STOPWORDS = new Set([
  '网友', '这个', '什么', '怎么', '为什么', '网友说', '大家', '今天', '最近', '一个',
  '表情包', '大赛', '排行', '视频', '直播', '官方', '回应', '翻车', '热搜', '第一',
  '时候', '现在', '已经', '还是', '可以', '不是', '没有', '就是', '这么', '那么',
  'UP主', '事件', '通报', '新闻', '评论', '吧友', '玩家', '主播', '选手', '游戏'
]);

/**
 * 抽标题里的"罕见实词"。
 *
 * ⚠️ 先把拉丁字母/数字当分隔符（"大肥鱼AI涌入鲸鱼吧" → 大肥鱼 / 涌入鲸鱼吧）：
 * 中文专名常常被英文缩写夹在中间，不切开就抽不出"大肥鱼"这个关键指纹。
 * 再在每段内取 2~4 字滑窗（覆盖"大肥鱼闹智械危机"里嵌着的"大肥鱼"）。
 */
export function eventTokens(title) {
  const t = String(title || '').replace(/[^\p{Script=Han}]+/gu, ' ').trim();
  if (!t) return [];
  const out = new Set();
  for (const seg of t.split(/\s+/)) {
    if (seg.length >= 2 && seg.length <= 6) out.add(seg);
    for (const len of [4, 3, 2]) {
      for (let i = 0; i + len <= seg.length; i++) out.add(seg.slice(i, i + len));
    }
  }
  const keep = [...out].filter((w) => w.length >= 2 && !EVENT_STOPWORDS.has(w));
  // ⚠️ 不要按长度截断（踩过）：`大肥鱼` 这种 3 字专名会被 4 字滑窗（"大肥鱼闹"）
  // 挤到列表尾部截掉，而它恰恰是最能指认事件的词。指纹宁多勿少，判定时按下文取交集。
  return keep;
}

/**
 * "同一件事"判定用的罕见词：只保留在整个库里出现次数少的词。
 *
 * ⚠️ 阈值和"共享占比"两道关都要有（2026-11-03 用线上 215 条真实库调出来的）：
 *   · 只靠罕见词 → "赛博"这种词会误伤（"火鸡面配薯片,新型赛博灯泡?" 被判成和
 *     "赛博鱼塘"同一件事）。中文 2 字滑窗必然产生这种半截词。
 *   · 所以判定时不只看"有没有共享词"，还要求**共享词占对方指纹的比例够高**
 *     （见 isSameEvent），半截词共享 1 个不足以判同。
 */
const RARE_MAX_FREQ = 8;

function rareTokensOf(title, freq) {
  return eventTokens(title).filter((w) => (freq.get(w) || 0) <= RARE_MAX_FREQ);
}

/**
 * 两条梗是否在讲同一件事。
 *
 * 判据：共享的罕见词里存在一个**不被其他共享词包含**、且长度 ≥3 的"极大词"
 * （如"大肥鱼"）。长度门槛 3 是关键 —— 2 字词（"赛博""网友"）太容易撞。
 *
 * ⚠️ 为什么用"极大词"而不是"共享个数/占比"（都试过，都被滑窗坑了）：
 * `eventTokens` 是滑窗产物，同一个专名会生成 3 个切片
 * （"大肥鱼" / "大肥" / "肥鱼"）。按个数算，3 个切片共享看着很多，
 * 但占比只有 3/18 = 0.17，反而被判成"不同事件"（实测漏网）；
 * 而又因为"赛博"这种 2 字半截词共享 1 个就够，会把
 * 「火鸡面配薯片,新型赛博灯泡?」误判成同一件事。
 * 滑窗噪声只能用"取极大词"消掉 —— 它是同一个信息的多次重复，不该参与计数。
 */
function isSameEvent(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return false;
  const setB = new Set(tokensB);
  const share = [...new Set(tokensA.filter((w) => setB.has(w)))];
  if (!share.length) return false;
  // 去掉被其他共享词包含的短切片（"大肥""肥鱼" 被 "大肥鱼" 包含）
  const maximal = share.filter((w) => !share.some((o) => o !== w && o.includes(w)));
  return maximal.some((w) => w.length >= 3);
}

/** 库里每个词的条数（给 rareTokensOf 用）。一次性算好，不在循环里反复重算。 */
function tokenFreq(topics) {
  const freq = new Map();
  for (const t of topics) {
    for (const w of eventTokens(t.title)) freq.set(w, (freq.get(w) || 0) + 1);
  }
  return freq;
}

// ───────────────────────────── 北京时间 ─────────────────────────────
// 后端统一按 UTC+8 判定"今天"，与用户所在时区无关：这是给中国用户的 QQ 机器人，
// 用服务器本地时区算会导致"到点了却不抓"（机器时区不是 +8 时）。

const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;

function bjParts(ts = Date.now()) {
  const d = new Date(ts + BJ_OFFSET_MS);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    min: d.getUTCMinutes(),
    dayKey: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  };
}

function bjClock(ts) {
  const p = bjParts(ts);
  return `${p.dayKey} ${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`;
}

// ───────────────────────────── 存储 ─────────────────────────────

const emptyStore = () => ({
  version: STORE_VERSION,
  updatedAt: 0,
  lastCollectedAt: 0,
  lastCollectedDay: '',
  collectedDays: [],          // 已成功抓取过的北京日期（用于"今天抓过没"判断）
  sources: { baidu: { ok: 0, fail: 0, streak: 0, lastError: '', lastOkAt: 0, lastCount: 0 } },
  topics: [],
  stats: { served: 0, injected: 0, collectRuns: 0, lastRunMs: 0 }
});

function loadStore() {
  let raw = '';
  try {
    raw = fs.readFileSync(STORE_FILE, 'utf8');
  } catch {
    return emptyStore();          // 首次运行：文件还不存在，正常
  }
  try {
    const s = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
    const parsed = JSON.parse(s);
    if (!parsed || typeof parsed !== 'object') throw new Error('不是对象');
    const base = emptyStore();
    return {
      ...base,
      ...parsed,
      sources: { ...base.sources, ...(parsed.sources || {}) },
      stats: { ...base.stats, ...(parsed.stats || {}) },
      topics: Array.isArray(parsed.topics) ? parsed.topics.filter((t) => t && t.title) : [],
      collectedDays: Array.isArray(parsed.collectedDays) ? parsed.collectedDays.slice(-40) : []
    };
  } catch (error) {
    // 损坏时不能让整个插件挂掉：备份坏文件，从空库继续（下次抓取自然重建）
    const bad = `${STORE_FILE}.bad-${Date.now()}`;
    try { fs.renameSync(STORE_FILE, bad); } catch { /* 备份失败也要继续 */ }
    warn(`知识库文件损坏，已备份为 ${path.basename(bad)} 并重建：${error?.message ?? error}`);
    return emptyStore();
  }
}

function saveStore(store) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STORE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1), 'utf8');
    fs.renameSync(tmp, STORE_FILE);      // 原子替换：半截文件不会被读到
    return true;
  } catch (error) {
    warn(`写入知识库失败：${error?.message ?? error}`);
    return false;
  }
}

// ───────────────────────────── 三个来源 ─────────────────────────────

/**
 * 带超时的 GET + JSON 解析。
 *
 * ⚠️ 超时定时器**故意不 unref**。这里踩过一个真实的坑：
 *   为了"别让定时器拖住进程退出"，曾经把超时和重试都用 unref —— 结果更糟：
 *   抓取进行中时事件循环里除了这个定时器没有任何"被引用"的任务，
 *   进程会**在请求还没回来的时候直接退出**（实测：脚本 0.59 秒就结束，
 *   顶层 await 永远不 settle；在真实项目里就是"用户正好在这几秒关掉 QQ Agent，
 *   这次抓取被静默截断"）。
 *   正确的界线是：表示"正在干活"的定时器保持引用（它最多个 12 秒，不会长期挂住
 *   进程）；只有表示"空闲等待下一轮"的定时器才 unref（调度器的 setInterval）。
 */
async function getJson(url, timeoutMs = 12000, referer = '') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${timeoutMs}ms）`)), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': UA,
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
        ...(referer ? { referer } : {})
      },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      // 走到这儿最常见的原因是拿到了风控验证页（HTML）。
      // 直接说清楚是"被风控"而不是"接口坏了"，否则排查时只会以为改版了。
      const isHtml = /^\s*<(!doctype|html)/i.test(text);
      throw new Error(isHtml
        ? `被风控返回了验证页（不是 JSON，${text.length} 字节）——稍后重试通常就好`
        : `返回的不是 JSON（前 60 字：${flatten(text, 60)}）`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 百度实时热搜。
 * ⚠️ 列表在 data.cards[0].content[0].content —— 少一层就静默拿到 0 条。
 * ⚠️ 榜单名写错时返回 success:false 但状态码仍是 200，必须显式检查。
 */
export function parseBaidu(json, limit = 20) {
  if (json?.success === false) {
    throw new Error(`接口返回失败：${json?.error?.message || '未知原因'}`);
  }
  const card = json?.data?.cards?.[0];
  const level1 = card?.content;
  const list = Array.isArray(level1?.[0]?.content) ? level1[0].content
    : (Array.isArray(level1) ? level1 : []);
  const out = [];
  for (const item of list) {
    const title = flatten(decodeEntities(item?.word), 120);
    if (!title) continue;
    out.push({ title, desc: '', url: String(item?.url || ''), rawRank: num(item?.index, out.length + 1) });
    if (out.length >= limit) break;
  }
  if (!out.length) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  return out;
}

/** 贴吧热议：唯一带人工简介的来源，价值最高。 */
export function parseTieba(json, limit = 20) {
  const list = json?.data?.bang_topic?.topic_list;
  if (!Array.isArray(list)) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  const out = [];
  for (const item of list) {
    const title = flatten(decodeEntities(item?.topic_name), 120);
    if (!title) continue;
    const desc = flatten(decodeEntities(item?.topic_desc || item?.abstract), 260);
    out.push({ title, desc, url: String(item?.topic_url || ''), rawRank: num(item?.idx_num, out.length + 1) });
    if (out.length >= limit) break;
  }
  if (!out.length) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  return out;
}

/** B 站综合热门（ranking/v2 实测返回空，故用 popular）。 */
export function parseBilibili(json, limit = 20) {
  if (num(json?.code, 0) !== 0) throw new Error(`接口返回 code=${json?.code}：${flatten(json?.message, 60) || '未知'}`);
  const list = json?.data?.list;
  if (!Array.isArray(list)) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  const out = [];
  for (const item of list) {
    const title = flatten(decodeEntities(item?.title), 120);
    if (!title) continue;
    const up = flatten(item?.owner?.name, 40);
    const desc = flatten(decodeEntities(item?.desc), 220);
    out.push({
      title,
      desc: desc ? `${up ? `UP主 ${up}：` : ''}${desc}` : (up ? `UP主 ${up}` : ''),
      url: String(item?.short_link_v2 || (item?.bvid ? `https://www.bilibili.com/video/${item.bvid}` : '')),
      rawRank: out.length + 1
    });
    if (out.length >= limit) break;
  }
  if (!out.length) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  return out;
}

/** 微博实时热搜（2026-12-11 实测免登录可读：weibo.com/ajax/side/hotSearch → 200 / 20KB）。
 *
 *  ⚠️ 这里只读**热搜榜**，不碰搜索接口：`m.weibo.cn/api/container/getIndex` 实测
 *  302 跳验证页，免登录走不通。要读某条微博正文/评论就得上 cookie —— 那是另一档事，
 *  不在「只读热榜」范围里。
 *  `word_scheme` 带 #话题# 符号，搜索页命中率比裸词高；链接指向 s.weibo.com 的搜索页。
 */
export function parseWeibo(json, limit = 20) {
  const list = json?.data?.realtime;
  if (!Array.isArray(list)) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  const out = [];
  for (const item of list) {
    const title = flatten(decodeEntities(item?.word || item?.note), 120);
    if (!title) continue;
    const q = String(item?.word_scheme || item?.word || title);
    const mark = flatten(item?.icon_desc || item?.label_name, 6);
    out.push({
      title,
      desc: mark ? `微博热搜标记「${mark}」` : '',
      url: `https://s.weibo.com/weibo?q=${encodeURIComponent(q)}`,
      rawRank: num(item?.realpos, out.length + 1)
    });
    if (out.length >= limit) break;
  }
  if (!out.length) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  return out;
}

/** 知乎热榜（2026-12-11 实测免登录可读：api.zhihu.com/topstory/hot-lists/total → 200 / 65KB）。
 *
 *  这是六个源里**简介质量第二好**的：`target.excerpt` 直接是提问正文开头，
 *  比只有标题的微博/抖音有用得多，所以权重给了 1.1（介于贴吧 1.25 与 B 站 1.0 之间）。
 *  `target.url` 给的是 api.zhihu.com/questions/<id>，要换成人能点的 www 链接。
 */
export function parseZhihu(json, limit = 20) {
  const list = json?.data;
  if (!Array.isArray(list)) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  const out = [];
  for (const item of list) {
    const target = item?.target || {};
    const title = flatten(decodeEntities(target?.title), 140);
    if (!title) continue;
    const id = String(target?.id || '');
    const url = id
      ? `https://www.zhihu.com/question/${id}`
      : String(target?.url || '').replace('api.zhihu.com/questions', 'www.zhihu.com/question');
    out.push({
      title,
      desc: flatten(decodeEntities(target?.excerpt), 260),
      url,
      rawRank: out.length + 1
    });
    if (out.length >= limit) break;
  }
  if (!out.length) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  return out;
}

/** 抖音热榜（2026-12-11 实测免登录可读：douyin.com/aweme/v1/web/hot/search/list/ → 200 / 64KB，48 条）。
 *
 *  只有标题 + 热度，没有简介 —— 权重给 0.95（与百度同级）。
 *  链接用热榜专题页 `douyin.com/hot/<sentence_id>`：普通搜索页对未登录访客会弹滑块的，
 *  专题页能直接看这一条的热门视频列表。
 */
export function parseDouyin(json, limit = 20) {
  const list = json?.data?.word_list;
  if (!Array.isArray(list)) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  const out = [];
  for (const item of list) {
    const title = flatten(decodeEntities(item?.word), 120);
    if (!title) continue;
    const sid = String(item?.sentence_id || '');
    out.push({
      title,
      desc: '',
      url: sid ? `https://www.douyin.com/hot/${sid}` : '',
      rawRank: num(item?.position, out.length + 1)
    });
    if (out.length >= limit) break;
  }
  if (!out.length) throw new Error('榜单结构里没有解析到条目（接口可能已改版）');
  return out;
}
const FETCHERS = {
  baidu: { label: SOURCE_LABEL.baidu, url: SOURCE_PAGE.baidu, parse: parseBaidu },
  tieba: { label: SOURCE_LABEL.tieba, url: SOURCE_PAGE.tieba, parse: parseTieba },
  bilibili: { label: SOURCE_LABEL.bilibili, url: SOURCE_PAGE.bilibili, parse: parseBilibili },
  weibo: { label: SOURCE_LABEL.weibo, url: SOURCE_PAGE.weibo, parse: parseWeibo },
  zhihu: { label: SOURCE_LABEL.zhihu, url: SOURCE_PAGE.zhihu, parse: parseZhihu },
  douyin: { label: SOURCE_LABEL.douyin, url: SOURCE_PAGE.douyin, parse: parseDouyin }
};

/** 当前配置下启用的来源。 */
function activeSources(s) {
  const on = [];
  if (s.sourceTieba) on.push('tieba');
  if (s.sourceZhihu) on.push('zhihu');
  if (s.sourceBilibili) on.push('bilibili');
  if (s.sourceWeibo) on.push('weibo');
  if (s.sourceDouyin) on.push('douyin');
  if (s.sourceBaidu) on.push('baidu');
  return on;
}

// ───────────────────────────── 抓取主体 ─────────────────────────────

/**
 * 各来源的"重试一次"策略。
 * 百度是唯一有风控抖动的来源（实测偶发返回验证页），重试一次能救回大部分情况；
 * 其余来源要么稳定、要么失败就是真失败，重试只会白等一遍超时。
 */
const RETRY_ONCE = { baidu: 1500 };

/** 抓一个来源；对易抖动的来源失败后等一会再试一次。 */
async function fetchSourceWithRetry(key, s) {
  const delay = RETRY_ONCE[key];
  const referer = SOURCE_REFERER[key] || '';
  try {
    const json = await getJson(FETCHERS[key].url, 12000, referer);
    return FETCHERS[key].parse(json, s.perSourceLimit);
  } catch (firstError) {
    if (!delay) throw firstError;
    log(`${SOURCE_LABEL[key]} 第一次失败（${flatten(firstError?.message ?? firstError, 60)}），${delay}ms 后重试一次…`);
    // ⚠️ 必须把 setTimeout 包成 Promise 再 await。直接 await setTimeout(...)
    // 拿到的是 timer 对象（不是 thenable），等于完全没等待，重试会立刻打出去 ——
    // 而那正是最容易再次触发风控的做法。
    // 这里同样不 unref：等待重试属于"正在干活"，unref 会让进程在等待中途退出。
    await new Promise((resolve) => { setTimeout(resolve, delay); });
    const json = await getJson(FETCHERS[key].url, 12000, referer);
    return FETCHERS[key].parse(json, s.perSourceLimit);
  }
}

/**
 * 抓一轮，合并进知识库并落盘。
 * @param {{reason?:string, force?:boolean}} opts
 * @returns {Promise<{ok:boolean, added:number, total:number, pruned:number, sources:object, ms:number, error?:string}>}
 */
export async function collect({ reason = 'manual', force = false } = {}) {
  if (state.running) return { ok: false, added: 0, total: 0, pruned: 0, sources: {}, ms: 0, error: '已有一次抓取正在进行' };
  const s = settings();
  if (!s.enabled && !force) return { ok: false, added: 0, total: 0, pruned: 0, sources: {}, ms: 0, error: '自动收集已被关闭' };

  state.running = true;
  try {
    return await runCollect({ reason, s });
  } finally {
    // 必须放 finally：中途抛错若不走这行，state.running 会永远停在 true，
    // 之后**每一次**抓取都被自己的重入锁挡住（表现为"到点了但再也没更新过"）。
    state.running = false;
  }
}

/** 抓取的实际逻辑（重入锁由 collect 负责）。 */
async function runCollect({ reason, s }) {
  const started = Date.now();
  const store = loadStore();
  const now = Date.now();
  const sourcesReport = {};
  const incoming = [];
  let anyOk = false;

  for (const key of SOURCE_ORDER) {
    const health = store.sources[key] || (store.sources[key] = { ok: 0, fail: 0, streak: 0, lastError: '', lastOkAt: 0, lastCount: 0 });
    if (!activeSources(s).includes(key)) continue;
    if (health.streak >= s.maxSourceFailures) {
      // 连续失败太多次：本来源已自动停用，避免每轮都白等一次超时。
      sourcesReport[key] = { label: SOURCE_LABEL[key], status: 'disabled', note: `连续失败 ${health.streak} 次，已自动停用（可在设置里关掉本来源，或等它恢复）` };
      continue;
    }
    try {
      const items = await fetchSourceWithRetry(key, s);
      for (const it of items) {
        incoming.push({
          source: key,
          title: it.title,
          desc: it.desc,
          url: it.url,
          rank: it.rawRank
        });
      }
      health.ok += 1;
      health.streak = 0;
      health.lastError = '';
      health.lastOkAt = now;
      health.lastCount = items.length;
      anyOk = true;
      sourcesReport[key] = { label: SOURCE_LABEL[key], status: 'ok', count: items.length, note: '' };
    } catch (error) {
      const msg = flatten(error?.message ?? error, 120);
      health.fail += 1;
      health.streak += 1;
      health.lastError = msg;
      sourcesReport[key] = {
        label: SOURCE_LABEL[key],
        status: 'fail',
        count: 0,
        note: health.streak >= s.maxSourceFailures ? `${msg}（已达失败上限，之后自动跳过）` : msg
      };
      warn(`${SOURCE_LABEL[key]} 抓取失败：${msg}`);
    }
  }

  // ── 合并去重 ──
  const report = mergeTopics(store, incoming, s, now);

  // ── 保鲜期与上限 ──
  const before = store.topics.length;
  store.topics = pruneTopics(store.topics, s, now);
  const pruned = before - store.topics.length;

  store.updatedAt = now;
  store.stats.collectRuns += 1;
  store.stats.lastRunMs = Date.now() - started;
  if (anyOk) {
    const day = bjParts(now).dayKey;
    store.lastCollectedAt = now;
    store.lastCollectedDay = day;
    if (!store.collectedDays.includes(day)) store.collectedDays.push(day);
    store.collectedDays = store.collectedDays.slice(-40);
  }
  saveStore(store);

  state.lastRunAt = now;
  state.lastRunOk = anyOk;
  state.runCount += 1;
  state.lastError = anyOk ? '' : Object.values(sourcesReport).map((r) => r.note).filter(Boolean).join('；');
  state.lastReport = Object.entries(sourcesReport)
    .map(([, r]) => `${r.label}：${r.status === 'ok' ? `成功 ${r.count} 条` : `失败（${r.note}）`}`)
    .join('；') || '没有启用任何来源';

  const ms = Date.now() - started;
  if (anyOk) {
    log(`✅ 抓取完成（${reason}）：新增 ${report.added} 条、更新 ${report.updated} 条、清理过期 ${pruned} 条，`
      + `知识库共 ${store.topics.length} 条，耗时 ${ms}ms｜${state.lastReport}`);
  } else {
    warn(`❌ 本轮全部来源都失败（${reason}）：${state.lastError || '未知原因'}`);
  }

  if (anyOk && s.notifyChatKey) {
    notify(s.notifyChatKey, report, store, state.lastReport);
  }

  return {
    ok: anyOk,
    added: report.added,
    updated: report.updated,
    total: store.topics.length,
    pruned,
    skipped: report.skipped,
    sources: sourcesReport,
    ms,
    error: anyOk ? undefined : (state.lastError || '所有来源都失败了')
  };
}

/**
 * 合并一批新抓到的条目。
 * 去重规则：标题归一化后相同即视为同一话题；保留"描述更长"的那条
 * （贴吧有人工简介、B站有视频简介，比只有标题的强），并合并来源标记。
 */
function mergeTopics(store, incoming, s, now) {
  const byKey = new Map();
  for (const t of store.topics) byKey.set(t.key || dedupeKey(t.title), t);

  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const item of incoming) {
    if (!item.title || item.title.length < 2) { skipped += 1; continue; }
    const key = dedupeKey(item.title);
    if (!key) { skipped += 1; continue; }
    const score = sourceScore(item);
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, {
        key,
        title: item.title,
        desc: item.desc || '',
        url: item.url || '',
        sources: [item.source],
        ranks: { [item.source]: item.rank },
        firstSeenAt: now,
        lastSeenAt: now,
        score,
        seen: 1
      });
      added += 1;
      continue;
    }

    // 已存在：更新"最近出现时间"，按描述长度决定是否替换文案
    const keepExistingText = (existing.desc || '').length >= (item.desc || '').length
      || (item.desc || '').length < s.minDescriptionChars;
    existing.lastSeenAt = now;
    existing.seen = num(existing.seen, 1) + 1;
    existing.score = Math.max(num(existing.score, 0), score);
    existing.ranks = { ...(existing.ranks || {}), [item.source]: item.rank };
    if (!existing.sources.includes(item.source)) existing.sources.push(item.source);
    if (!keepExistingText) {
      existing.desc = item.desc;
      existing.title = item.title;
      if (item.url) existing.url = item.url;
    } else if (!existing.url && item.url) {
      existing.url = item.url;
    }
    updated += 1;
  }

  store.topics = [...byKey.values()];
  return { added, updated, skipped };
}

/** 热度打分：来源权重 × 排名衰减 + 描述加成。只用于淘汰排序。 */
function sourceScore(item) {
  const w = SOURCE_WEIGHT[item.source] ?? 1;
  const rank = Math.max(1, num(item.rank, 99));
  const rankScore = 1 / Math.log2(rank + 1);
  const descBonus = Math.min(0.35, (item.desc || '').length / 600);
  return Math.round((w * rankScore + descBonus) * 1000) / 1000;
}

/** 保鲜期 + 总量上限。 */
function pruneTopics(topics, s, now) {
  const maxAge = s.keepDays * 24 * 60 * 60 * 1000;
  const alive = topics.filter((t) => now - num(t.lastSeenAt, num(t.firstSeenAt, now)) <= maxAge);
  if (alive.length <= s.maxTopics) return alive;
  // 超上限：按"新鲜度 + 热度"排序，留最好的
  const scored = alive
    .map((t) => ({
      t,
      v: num(t.score, 0) + 1 / (1 + (now - num(t.lastSeenAt, now)) / (24 * 60 * 60 * 1000))
    }))
    .sort((a, b) => b.v - a.v)
    .slice(0, s.maxTopics)
    .map((x) => x.t);
  return scored;
}

/**
 * 抓取完成后的记录（§372）。
 *
 * 原先这里会往群里发「热梗库更新完了：新增 X 条…」，为此还专门维护了一个
 * senderCache（在 after-response 里顺手捡 ctx.sender，供定时抓取时复用）。
 * 2026-11-17 主人要求群里不许有任何未经主模型的消息 —— 这条通知被移除，
 * senderCache 随之失去了唯一用途，一并删掉（留着就是下一次"绕回去直发"的入口）。
 *
 * 热梗库的作用是**供她聊天时取用**，不需要向群友汇报"我更新了数据库"。
 */
function notify(chatKey, report, store, sourceReport) {
  try {
    log(`[hot-trend] 抓取完成（仅记录，不发群）：${chatKey} 新增 ${report.added} 条 / 共 ${store.topics.length} 条。${sourceReport}`);
  } catch { /* 日志失败不影响抓取结果 */ }
}

// ───────────────────────────── 调度 ─────────────────────────────

/** 今天这个点该抓了吗？（按北京时间判定"今天是否已抓过"） */
function shouldRunNow(s, store, now = Date.now()) {
  if (!s.enabled) return { due: false, why: '自动收集已关闭' };
  const p = bjParts(now);
  if (p.h < s.collectHour) return { due: false, why: `还没到 ${s.collectHour} 点` };
  if (store.lastCollectedDay === p.dayKey) return { due: false, why: '今天已经抓过了' };
  return { due: true, why: store.lastCollectedAt
    ? `上次成功抓取是 ${bjClock(store.lastCollectedAt)}，今天（${p.dayKey}）还没抓`
    : '知识库还是空的，先抓一次' };
}

function tick(reason = 'timer') {
  try {
    const s = settings();
    if (!s.enabled) return;
    const store = loadStore();
    const { due, why } = shouldRunNow(s, store);
    if (!due) return;
    log(`到点了（${why}），开始抓取…`);
    collect({ reason }).catch((e) => warn(`抓取出错：${e?.message ?? e}`));
  } catch (error) {
    warn(`定时检查出错：${error?.message ?? error}`);
  }
}

function startTimer() {
  stopTimer();
  const s = settings();
  const intervalMs = s.checkIntervalMin * 60 * 1000;
  state.timer = setInterval(() => tick('timer'), intervalMs);
  state.timer.unref?.();        // 不因为这个定时器拖住进程退出
  log(`定时器已启动：每 ${s.checkIntervalMin} 分钟检查一次，每天 ${s.collectHour}:00（北京时间）抓取`);
}

function stopTimer() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

// ───────────────────────────── 查询 / 维护接口（导出给技能用） ─────────────────────────────

/**
 * 每条梗的「用过账本」：`used[chatKey] = { servedAt, spokenAt }`，
 * 外加 `usedAll = { spokenAt }` —— **跨会话的全局口径**。
 *
 * ── 为什么必须有这个（2026-11-03）────────────────────────────────────────
 * 主人反馈「热梗重复说这个 bug 还是没修好」。取证：同一条热梗
 * 「大肥鱼 / 鲸鱼娘 / 赛博鱼塘」在主动开话题里**连续出场 13 轮**，
 * 跨 3 个群 + 2 个私聊、从 11-02 16:08 说到 11-03 10:01。
 *
 * 根因就在这个字段不存在：原来的 `seen` 是「被榜单抓到过几次」，
 * 跟「在哪个群说过」毫无关系；`brief()` / `query()` 只做排序和字数截断，
 * **从不排除已经说过的**。库里 215 条，`score` 最高的那条恒排第一，
 * 于是每轮主动开口拿到的都是同一个答案。
 *
 * 三级冷却，口径必须分开：
 *   · `servedAt`（递过）—— 小抄递出去了，模型这一轮就大概率会用它。
 *     冷却短（默认 24h）：万一这轮没采纳，第二天还能再用，不会永久废掉一条梗。
 *     按 chatKey 记：同一个群连着两轮看到同一条也烦。
 *   · `spokenAt`（说过）—— 真的在群里讲出来了。冷却长（默认 7d）：
 *     这就是主人听到的"重复"，必须按天算。同样按 chatKey 记。
 *   · `usedAll.spokenAt`（**在任何会话说过**）—— 2026-11-03 新增。
 *     主人耳朵里只有一个"小鲸鱼"，它不区分群。同一天在群 A 讲完、转头在私聊
 *     又讲一遍，主人看到的就是同一件事讲了两遍。所以「说过」必须全局生效。
 *     ⚠️ 但「递过」不能全局 —— 群 B 的人没听过这条，不该因为它递给群 A 就不给群 B。
 */
function usedOf(t) {
  if (!t || typeof t !== 'object') return {};
  if (!t.used || typeof t.used !== 'object') t.used = {};
  return t.used;
}

/** 跨会话全局账本（只有 spokenAt）。 */
function usedAllOf(t) {
  if (!t || typeof t !== 'object') return {};
  if (!t.usedAll || typeof t.usedAll !== 'object') t.usedAll = {};
  return t.usedAll;
}

const HOUR_MS = 60 * 60 * 1000;

/** 这条梗对某个会话是否还在冷却里。没传 chatKey = 只查全局「说过」。 */
function inCooldown(t, chatKey, s, now) {
  // ⚠️ 0 是「关闭这一级冷却」的合法配置（见 clampHours 注释），不能用 `|| 168`
  // —— `0 || 168` 会把"关闭"读成"168 小时"，设置页上关掉冷却却毫无效果。
  const spokenHours = num(s.usedCooldownHours, 168);
  const servedHours = num(s.servedCooldownHours, 24);

  // 全局「说过」：任何会话讲过都算（这是主人耳朵里的重复）
  const g = t.usedAll || {};
  if (spokenHours > 0 && num(g.spokenAt, 0) > 0 && now - num(g.spokenAt, 0) < spokenHours * HOUR_MS) return true;

  const key = String(chatKey || '');
  if (!key) return false;          // 不传会话 = 只按全局口径排除
  const u = t.used?.[key];
  if (!u) return false;
  if (spokenHours > 0 && num(u.spokenAt, 0) > 0 && now - num(u.spokenAt, 0) < spokenHours * HOUR_MS) return true;
  if (servedHours > 0 && num(u.servedAt, 0) > 0 && now - num(u.servedAt, 0) < servedHours * HOUR_MS) return true;
  return false;
}

/**
 * 记「这条梗已经递给了这个会话」。
 * 批量写一次，不在循环里 `saveStore`（一次 brief 可能递 5 条）。
 */
export function markServed(chatKey, titles = [], { now = Date.now() } = {}) {
  const key = String(chatKey || '');
  if (!key || !Array.isArray(titles) || !titles.length) return 0;
  try {
    const store = loadStore();
    const want = new Set(titles.map((x) => String(x || '').trim()).filter(Boolean));
    if (!want.size) return 0;
    let n = 0;
    for (const t of store.topics) {
      if (!want.has(t.title)) continue;
      const u = usedOf(t);
      const prev = u[key] || {};
      u[key] = { ...prev, servedAt: now };
      n += 1;
    }
    if (n) saveStore(store);
    return n;
  } catch {
    return 0;      // 记账失败绝不能影响递小抄
  }
}

/**
 * 记「这条梗真的在群里说出来了」。
 *
 * 判据是**标题里的实词命中发言**：标题是榜单原文（"赛博鱼塘!大肥鱼AI涌入鲸鱼吧"），
 * 模型说出来时不会逐字照抄，所以按 2 字以上的切片做包含匹配，
 * 命中 2 个以上切片才算说过（1 个切片容易误伤，比如只说了"AI"）。
 *
 * @returns {string[]} 命中的标题（供日志取证）
 */
export function markSpoken(chatKey, text, { now = Date.now(), minHits = 2 } = {}) {
  const key = String(chatKey || '');
  const body = String(text || '').trim();
  if (!key || !body) return [];
  try {
    const store = loadStore();
    // spokenAt 冷却为 0（关闭）时，标记仍照写，只是不挡后面的匹配（判重成本也省了）
    const coolSpokenH = num(settings().usedCooldownHours, 168);
    const coolSpokenMs = coolSpokenH > 0 ? coolSpokenH * 60 * 60 * 1000 : 0;
    // 只看最近还在保鲜期内的，老条目没必要扫
    const hits = [];
    for (const t of store.topics) {
      const title = String(t.title || '');
      if (!title || title.length < 4) continue;
      const u = usedOf(t);
      if (num(u[key]?.spokenAt, 0) > 0 && now - num(u[key].spokenAt, 0) < coolSpokenMs) continue;
      // 先按标点/符号把标题切成段（"赛博鱼塘!大肥鱼AI涌入鲸鱼吧" → 赛博鱼塘 / 大肥鱼AI涌入鲸鱼吧），
      // 段内取 2~3 字滑窗 + 整段。⚠️ 这里踩过一版坑：只取 4 字滑窗且限 12 个，
      // 全是"塘!大肥"这种带标点的窗口 —— 模型转述从不照抄 4 字串，判据永远不命中，
      // 等于「说过记账」整个形同虚设。人类转述一个梗，留下的正是"鱼塘""大肥鱼"这种实词。
      const grams = new Set();
      for (const seg of title.split(/[^\p{Script=Han}\p{L}\p{N}]+/u).filter(Boolean)) {
        if (seg.length >= 2 && seg.length <= 8) grams.add(seg);
        for (const len of [3, 2]) {
          for (let i = 0; i + len <= seg.length; i++) grams.add(seg.slice(i, i + len));
        }
      }
      let hit = 0;
      for (const g of grams) if (body.includes(g)) { hit += 1; if (hit >= minHits) break; }
      if (hit < minHits) continue;
      const prev = u[key] || {};
      u[key] = { ...prev, spokenAt: now };
      // 全局账本：同一件事在**任何**会话讲过，7 天内哪个群/私聊都别再递。
      // 主人耳朵里只有一个"小鲸鱼"，它不区分群 —— 群 A 讲完转头私聊再讲一遍，
      // 主人看到的就是同一件事讲了两遍（2026-11-03 实测 12:15 群 / 12:23 私聊）。
      const all = usedAllOf(t);
      all.spokenAt = now;
      hits.push(title);
    }
    if (hits.length) saveStore(store);
    return hits;
  } catch {
    return [];
  }
}

/**
 * 查知识库。全部是**免费**的本地操作，不联网。
 * @param {{query?:string, limit?:number, sinceDays?:number, includeStale?:boolean,
 *          chatKey?:string, skipUsed?:boolean}} args
 */
export function query(args = {}) {
  const s = settings();
  const store = loadStore();
  const now = Date.now();
  const limit = Math.max(1, Math.min(50, Math.round(num(args.limit, 12))));
  let q = str(args.query).toLowerCase();

  // ── 平台名当过滤条件（2026-12-11，加微博/知乎/抖音之后）──
  // 问「微博今天在聊什么」时不该把贴吧/B站的条目递上去。
  // 模型不一定会传 source 参数，所以这里同时从 query 里认平台名：
  // 认出来就按 sources 过滤，并把平台词从关键词里摘掉（否则搜索必然 0 命中）。
  const PLATFORM_WORDS = [
    ['weibo', ['微博']],
    ['zhihu', ['知乎']],
    ['douyin', ['抖音']],
    ['tieba', ['贴吧']],
    ['bilibili', ['b站', 'b 站', '哔哩', 'bilibili']],
    ['baidu', ['百度']],
  ];
  let platform = str(args.source).toLowerCase();
  for (const [key, words] of PLATFORM_WORDS) {
    const hit = words.find((w) => q.includes(w));
    if (!hit) continue;
    if (!platform) platform = key;
    q = q.split(hit).join(' ').trim();
    // 摘掉平台词后剩下的常是「在聊什么」「今天有什么」这类填充词 —— 当关键词搜必然 0 命中。
    // 清掉它们；清完是空的就当作「没给关键词」，按平台给最新的一批。
    q = q.replace(/在聊什么|在聊啥|在说什么|在说啥|聊什么|说什么|有什么|有哪些|今天|最近|都|在|的|上|了/g, ' ').trim();
    break;
  }
  if (platform && !SOURCE_LABEL[platform]) platform = '';

  const sinceDays = num(args.sinceDays, 0);
  const cutoff = sinceDays > 0 ? now - sinceDays * 24 * 60 * 60 * 1000 : 0;
  // 只有调用方明确给了 chatKey 才做「说过就别再给」的排除 ——
  // 不给就保持老行为（设置页、状态查询这些场景不该被账本影响）
  const chatKey = str(args.chatKey);
  const skipUsed = args.skipUsed !== false && Boolean(chatKey);

  // 默认只给"还在保鲜期内"的：过期的等于旧闻，喂给模型只会让它说过时的话
  const fresh = store.topics.filter((t) => now - num(t.lastSeenAt, 0) <= s.keepDays * 24 * 60 * 60 * 1000);
  let list = cutoff ? fresh.filter((t) => num(t.lastSeenAt, 0) >= cutoff) : fresh;
  // 指定了平台就只留那家的条目（详见上面 PLATFORM_WORDS 的说明）
  if (platform) list = list.filter((t) => Array.isArray(t.sources) && t.sources.includes(platform));

  // 说过/递过的先摘出去。摘干净后如果一条不剩，调用方会看到 usedOut 标记，
  // 由它决定「老实说没新鲜事」还是「允许重复给」—— 这个判断不能在插件里替它做。
  let usedOut = 0;
  if (skipUsed) {
    const before = list.length;
    const freq = tokenFreq(store.topics);
    // ① 直接命中冷却的（同一条标题）
    const cooled = list.filter((t) => !inCooldown(t, chatKey, s, now));
    usedOut = list.length - cooled.length;
    // ② 同一件事的**其他标题**也要摘掉（2026-11-03「换角度讲同一件事」）：
    //    库里同一事件常有 6 个不同标题，只按标题冷却的话，讲完第 1 条，
    //    第 2~6 条照样被递上去 —— 模型换着角度讲，主人听着还是同一件事。
    //    做法：把已经说过/递过的梗当作"禁区"，凡是跟它判为同一件事的新条目一并摘掉。
    const blocked = [];
    for (const t of store.topics) {
      if (inCooldown(t, chatKey, s, now)) blocked.push(rareTokensOf(t.title, freq));
    }
    const kept = cooled.filter((t) => {
      if (!blocked.length) return true;
      const mine = rareTokensOf(t.title, freq);
      return !blocked.some((b) => isSameEvent(mine, b));
    });
    usedOut += cooled.length - kept.length;
    list = kept;
  }

  if (q) {
    const terms = q.split(/[\s,，、]+/).filter(Boolean);
    list = list
      .map((t) => {
        const hay = `${t.title} ${t.desc}`.toLowerCase();
        let hit = 0;
        for (const term of terms) if (hay.includes(term)) hit += 1;
        return { t, hit };
      })
      .filter((x) => x.hit > 0)
      .sort((a, b) => b.hit - a.hit || num(b.t.lastSeenAt, 0) - num(a.t.lastSeenAt, 0))
      .map((x) => x.t);
  } else {
    // 不指定关键词：给"最新 + 最热"的
    list = [...list].sort((a, b) => num(b.lastSeenAt, 0) - num(a.lastSeenAt, 0) || num(b.score, 0) - num(a.score, 0));
  }

  const picked = list.slice(0, limit);
  if (picked.length) store.stats.served += 1;

  // 简介按调用方要求截断：模型上下文里每一段都要付 token。
  // 小抄（brief）给得短，工具查询给得长 —— 因为工具查询是模型**主动**要的，
  // 说明它确实需要细节；小抄是"顺手递一眼"，长了就是白花钱。
  const descChars = Math.max(0, Math.min(400, Math.round(num(args.descChars, 200))));

  return {
    ok: true,
    query: args.query || '',
    // 问「微博在聊什么」时，渲染层据此写明"只看微博热搜"
    platform: platform ? (SOURCE_LABEL[platform] || platform) : '',
    total: store.topics.length,
    fresh: fresh.length,
    matched: list.length,
    returned: picked.length,
    usedOut,
    lastCollectedAt: store.lastCollectedAt,
    lastCollectedText: store.lastCollectedAt ? bjClock(store.lastCollectedAt) : '从未',
    keepDays: s.keepDays,
    topics: picked.map((t) => ({
      title: t.title,
      desc: descChars > 0 ? flatten(t.desc, descChars) : '',
      descFull: num(t.desc?.length, 0),
      sources: (t.sources || []).map((x) => SOURCE_LABEL[x] || x),
      lastSeenText: bjClock(num(t.lastSeenAt, now)),
      url: t.url || ''
    }))
  };
}

/**
 * 新鲜度优先的热点清单，用于"递小抄"。
 *
 * @param {{limit?:number, maxChars?:number, descChars?:number|null, chatKey?:string}} args
 *   `chatKey` 给了才会排除「在这个会话已经说过/递过」的条目 —— 这是 2026-11-03 修
 *   「热梗重复」的核心：不给 chatKey 就保持老行为（比如状态页只想看库里有什么）。
 */
export function brief({ limit = 5, maxChars = 480, descChars = null, chatKey = '' } = {}) {
  const s = settings();
  const descLimit = descChars === null || descChars === undefined ? s.briefDescChars : num(descChars, s.briefDescChars);
  const res = query({
    limit: Math.max(1, Math.min(20, Math.round(num(limit, s.hookCount)))),
    descChars: descLimit,
    chatKey
  });
  if (!res.returned) {
    // 排除「说过/递过」之后一条不剩，要和"库里本来就空"分开说清楚：
    // 前者是"该换角度了"，后者是"该去抓新梗了"，模型的动作完全不同。
    const reason = res.usedOut > 0
      ? `保鲜期内的梗基本都已经在这个会话里用过（${res.usedOut} 条在冷却），别再重复讲，换个方向或干脆不说话`
      : (res.total ? '知识库里没有还在保鲜期内的话题' : '知识库还是空的');
    return { ok: true, text: '', count: 0, usedOut: res.usedOut || 0, reason };
  }
  const lines = [];
  const servedTitles = [];
  let used = 0;
  let count = 0;
  for (const t of res.topics) {
    const desc = t.desc ? `｜${t.desc}` : '';
    const line = `· ${t.title}${desc}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    servedTitles.push(t.title);
    used += line.length + 1;
    count += 1;
  }
  const text = count
    ? `【最近网上的热点（本地知识库，${res.lastCollectedText} 更新，共 ${res.fresh} 条在保鲜期）】\n${lines.join('\n')}`
    : '';
  if (count) {
    const store = loadStore();
    store.stats.injected += 1;
    saveStore(store);
    // 记「这些已经递给了这个会话」—— 下一轮同一条梗就不会再排在最前
    if (chatKey) markServed(chatKey, servedTitles);
    return { ok: true, text, count, usedOut: res.usedOut || 0, limited: count < res.returned };
  }
  return { ok: true, text: '', count: 0, reason: '字数上限太小，一条都放不下' };
}

/**
 * 健康与省 token 统计。这是"不静默失效"的兜底：任何来源挂了都在这儿看得见。
 */
export function status() {
  const s = settings();
  const store = loadStore();
  const now = Date.now();
  const fresh = store.topics.filter((t) => now - num(t.lastSeenAt, 0) <= s.keepDays * 24 * 60 * 60 * 1000);
  let bytes = 0;
  try { bytes = fs.statSync(STORE_FILE).size; } catch { /* 文件不存在 */ }
  const srcRows = {};
  for (const key of SOURCE_ORDER) {
    const health = store.sources[key] || {};
    srcRows[key] = {
      label: SOURCE_LABEL[key],
      enabled: activeSources(s).includes(key),
      ok: num(health.ok, 0),
      fail: num(health.fail, 0),
      streak: num(health.streak, 0),
      lastOkText: health.lastOkAt ? bjClock(health.lastOkAt) : '从未成功',
      lastCount: num(health.lastCount, 0),
      lastError: health.lastError || ''
    };
  }
  const nextCheck = s.enabled
    ? (store.lastCollectedDay === bjParts(now).dayKey
      ? `明天 ${s.collectHour}:00 之后`
      : (bjParts(now).h < s.collectHour ? `今天 ${s.collectHour}:00 之后` : '下一次检查时（已到点，还没抓）'))
    : '已关闭自动收集';
  return {
    ok: true,
    buildTag: BUILD_TAG,
    enabled: s.enabled,
    storeFile: STORE_FILE,
    bytes,
    total: store.topics.length,
    fresh: fresh.length,
    keepDays: s.keepDays,
    maxTopics: s.maxTopics,
    lastCollectedText: store.lastCollectedAt ? bjClock(store.lastCollectedAt) : '从未',
    lastCollectedDay: store.lastCollectedDay || '',
    nextRunText: nextCheck,
    lastRunOk: state.lastRunOk,
    lastError: state.lastError,
    lastReport: state.lastReport,
    timerRunning: Boolean(state.timer),
    sources: srcRows,
    stats: {
      collectRuns: num(store.stats.collectRuns, 0),
      lastRunMs: num(store.stats.lastRunMs, 0),
      served: num(store.stats.served, 0),
      injected: num(store.stats.injected, 0)
    },
    sourcePage: SOURCE_PAGE
  };
}

/** 手动清空（完全免费，不联网）。用于"用完即走"。 */
export function clear({ keepToday = false } = {}) {
  const store = loadStore();
  const before = store.topics.length;
  if (keepToday) {
    const day = bjParts().dayKey;
    // 保留今天抓到的（firstSeenAt 落在今天）
    store.topics = store.topics.filter((t) => bjParts(num(t.firstSeenAt, 0)).dayKey === day);
  } else {
    store.topics = [];
  }
  store.updatedAt = Date.now();
  saveStore(store);
  const removed = before - store.topics.length;
  log(`知识库已手动清理：删除 ${removed} 条，剩余 ${store.topics.length} 条`);
  return { ok: true, removed, left: store.topics.length };
}

// ───────────────────────────── 生命周期 / 扩展点 ─────────────────────────────

export function setup(api) {
  if (typeof api?.config === 'function') cfg = api.config;
  if (typeof api?.log === 'function') log = api.log;
  if (typeof api?.warn === 'function') warn = api.warn;
  log(`热梗事件收集已就绪（${BUILD_TAG}）｜来源：${activeSources(settings()).map((k) => SOURCE_LABEL[k]).join('、') || '无'}`);
}

export function activate() {
  const s = settings();
  stopTimer();
  startTimer();
  if (!s.enabled) {
    log('自动收集当前是关闭状态：知识库只读，可以用 hot_brief 查已有内容');
    return;
  }
  if (s.catchUpOnStart) {
    const store = loadStore();
    const { due, why } = shouldRunNow(s, store);
    if (due) {
      // 延迟 8 秒再抓：别和启动抢 IO（与 conversation-memory 的巩固任务同一约定）
      setTimeout(() => {
        log(`启动时补抓（${why}）`);
        collect({ reason: 'startup' }).catch((e) => warn(`启动补抓失败：${e?.message ?? e}`));
      }, 8000).unref?.();
    } else {
      log(`启动检查：${why}`);
    }
  }
}

export function deactivate() {
  stopTimer();
  log('定时器已停止（禁用/重载时会调用，不会留下幽灵定时器）');
}

/** 同步返回；能力是否真的可用不依赖网络（抓不到就只是没有新内容）。 */
export function available() {
  return true;
}

/** 软依赖接口：同名技能 hot-trends 通过 api.capability('knowledge.hot-trends') 取用。 */
export const providers = {
  'knowledge.hot-trends': (args = {}) => {
    const action = str(args.action, 'query').toLowerCase();
    if (action === 'brief') return brief(args);
    if (action === 'status') return status();
    if (action === 'collect') return collect({ reason: 'manual', force: true });
    if (action === 'clear') return clear({ keepToday: args.keepToday === true });
    return query(args);
  }
};

/**
 * 钩子：群里问起"最近什么梗/热搜"时，先把知识库里最新的一小把热点递过去。
 *
 * 这是本插件省 token 的主要机制 —— 命中一次就从"现场联网搜"变成"读本地一行"。
 * 只在**消息里出现触发词**时注入，不是每轮都塞：每轮都塞等于每轮多付一次 token，
 * 而且会把聊天变成播报。
 */
export const hooks = {
  /**
   * 记账：把这些梗标成「在这个会话说过了」（2026-11-03 修热梗重复）。
   *
   * §372 起不再在这里缓存 ctx.sender —— 插件已不发任何群消息，
   * 缓存发送通道只会变成"下次又想直发"的入口。
   */
  async 'after-response'(ctx = {}) {
    // ── 记账：把这些梗标成「在这个会话说过了」（2026-11-03 修热梗重复）──
    // 为什么挂在 after-response：这时候 session.sent 才是最终的（含分批发送、
    // 含重试后的修正），拿它判"到底说出去了什么"最准。
    // 判据在 markSpoken 里按标题实词命中，不是逐字比对 —— 模型不会照抄榜单标题。
    try {
      const key = String(ctx.chatKey || '');
      const sent = Array.isArray(ctx.session?.sent) ? ctx.session.sent : [];
      if (!key || !sent.length) return;
      const body = sent
        .map((x) => String(typeof x === 'string' ? x : (x?.text ?? '')))
        .join('\n');
      const hit = markSpoken(key, body);
      if (hit.length) log(`「说过」记账 ${hit.length} 条：${hit.slice(0, 3).join('／')}（${key}，冷却 ${settings().usedCooldownHours}h）`);
    } catch { /* 记账失败不影响对话 */ }
  },

  async 'before-llm-messages'(ctx = {}) {
    try {
      const s = settings();
      if (!s.injectBrief || !s.enabled) return;
      const messages = ctx.messages;
      if (!Array.isArray(messages) || !messages.length) return;

/*
 * 每轮都要注意：`before-llm-messages` 拿到的最后一条 user 消息**整段都是**
 * userPrompt —— 人设（roleText）、工具说明、聊天记录全在里面。
 *
 * ⚠️ 2026-11-03 踩过的坑：直接 `text.includes('热梗')` 扫整段，命中的是**人设里**
 * 「上B站、贴吧、微博、热梗找点有意思的东西」这句 —— 于是**每一轮**（含每一次主动开口）
 * 都判定成"群友在问梗"，每轮都递一批小抄。模型每轮拿到新梗，就从梗库里挑一条讲，
 * 换着角度讲同一件事（鲸鱼吧 → 清除计划 → 赛博鱼塘 → B站鹰角），主人听到的就是重复。
 *
 * 正确口径：只该看**群友真正说的话**。优先用 `ctx.triggerEntries`（本轮触发的那批消息）；
 * 拿不到时才退回扫提示词，且只扫【已读信息】之后那段（人设在那之前）。
 */
      let text = '';
      const triggers = Array.isArray(ctx.triggerEntries) ? ctx.triggerEntries : [];
      if (triggers.length) {
        text = triggers.map((e) => String(e?.text ?? '')).join('\n');
      } else {
        // 退路：只取【已读信息】之后的正文（人设/工具说明在其之前，不该参与命中判定）
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (!m || m.role !== 'user') continue;
          const raw = typeof m.content === 'string'
            ? m.content
            : (Array.isArray(m.content) ? m.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join(' ') : '');
          const at = raw.indexOf('【已读信息】');
          text = at >= 0 ? raw.slice(at) : raw;
          break;
        }
      }
      if (!text) return;
      // 主动开话题的轮次没有"群友说的话"，这时候不该递小抄：
      // 它要的是"自己想个新话题"，不是"照着梗库播报一条"。
      // 实测这就是重复的主要来源 —— 主动轮每轮都递，模型每轮挑一条讲。
      if (!triggers.length && ctx.proactive === true) return;
      const words = s.triggerWords.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
      if (!words.length) return;
      const hit = words.filter((w) => text.includes(w));
      if (!hit.length) return;

      // 带上 chatKey：这一条是修「热梗重复」的关键 —— 递小抄前先排除
      // 「在这个会话已经说过/递过」的条目，否则 score 最高的那条永远排第一，
      // 每轮都把它递上去，模型也就每轮都说同一个梗（实测 13 轮）。
      const res = brief({
        limit: s.hookCount,
        maxChars: s.maxInjectChars,
        descChars: s.briefDescChars,
        chatKey: String(ctx.chatKey || '')
      });
      if (!res.text) {
        // 全被冷却挡掉时要说出来，别静默：不然线上无法区分
        // "库里没梗" 和 "都讲过了" 这两种完全不同的情况。
        if (res.usedOut > 0) log(`小抄没递：${res.usedOut} 条都已在冷却（${ctx.chatKey}）`);
        return;
      }

      appendToTail(messages, res.text);
      // ⚠️ 日志要记**标题**不只记条数（§200 的教训：只记"递了 5 条"，
      // 事后无法回答"它为什么又说大肥鱼"）。留 3 条够取证，再多就是刷日志。
      const titles = res.text.match(/· ([^｜\n]{1,20})/g)?.map((x) => x.replace(/^· /, '')) || [];
      log(`命中触发词「${hit.slice(0, 2).join('、')}」，已递小抄 ${res.count} 条：${titles.slice(0, 3).join('／')}（本地读，未联网${res.usedOut ? `，跳过 ${res.usedOut} 条已用` : ''}）`);
    } catch (error) {
      warn(`递小抄失败（不影响正常回话）：${error?.message ?? error}`);
    }
  }
};

/**
 * 把片段追加到**最后一条 user 消息末尾**。
 *
 * 为什么不插进 system 提示词中间：prompt.js 的注释写得很明确 —— 系统提示的
 * 缓存前缀通常占 token 大头，中间插入动态内容会让后面所有核心规则的字节位置
 * 偏移，缓存前缀直接归零。动态内容一律殿后。
 * （core 在 0.4 之后提供了 prompt.appendDynamicTail，但本机这份 src/prompt.js
 *   里没有它 —— 静态 import 一个不存在的具名导出不会报错，调用时才抛
 *   "is not a function"，所以这里直接自己实现，不依赖那个函数是否存在。）
 */
function appendToTail(messages, text) {
  const block = `\n\n${String(text).trim()}`;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') { m.content += block; return true; }
    if (Array.isArray(m.content)) { m.content.push({ type: 'text', text: block }); return true; }
  }
  messages.push({ role: 'user', content: block.trim() });
  return true;
}

/** 测试/排障用导出。 */
export const __internals = {
  state, settings, loadStore, saveStore, STORE_FILE,
  parseBaidu, parseTieba, parseBilibili, dedupeKey, flatten, bjParts, pruneTopics, mergeTopics
};
