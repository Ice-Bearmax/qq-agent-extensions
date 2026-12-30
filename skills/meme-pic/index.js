// 现成梗图（meme-pic）—— 按主题取一张**现成的**网络梗图发出去
//
// ── 这个技能解决的是什么 ──────────────────────────────────────────────────
//   whale-memes 那套只覆盖"AI 娘化表情包"（梗鲸图库）；
//   smart-image 是"给话题配一张相关图"，考的是贴题，不管"像不像梗图"。
//   但群里真正要的是第三样东西：**网上已经在传的那种成图**——深潜梗、对比梗、
//   一黑底白字文案梗、沙雕图。这类图不是画出来的，是搜出来的。
//   所以这里只做一件事：把「主题」变成「一张能发的现成梗图」。
//
// ── 为什么不能直接用 smart-image ─────────────────────────────────────────
//   实测（2026-11-10，本机）两者的差距全在"筛"上，不在"搜"上：
//     · 「打工人 梗图」→ 好图有（"工作第四年：你的领导 vs 你"干干净净），
//       但混着大量 SEO 搬运页，图上被打着「快看 @某某」「快传号·鑫姐教育」水印；
//       其中 f1-seo.v3mh.com 那类，**URL 路径里直接写着 watermark-watermark.seo**。
//     · 「一本正经胡说八道」这种抽象短语 → 整页都是公众号封面/模板图，
//       一张梗图都没有（搜到的全是"标题大字报"）。
//   所以本技能的价值 = 关键词整形 + 三层过滤（水印/封面/小图），搜索本身仍用公开图源。
//
// ── 三层过滤（都能被自检逐条断言）────────────────────────────────────────
//   1. 关键词层：补「梗图/表情包/搞笑图片」后缀；抽象短语退化成"具体场景"再搜。
//   2. 候选层：URL 含 watermark / 命中自媒体分发域名 → 降权或剔除；
//      标题含"封面/模板/素材/教程" → 剔除（这是文章配图的特征，不是梗图）。
//   3. 下载层：不信任搜索给的标称尺寸（百度很会骗人），下载后用文件头量真实宽高，
//      太小的扔掉，返回 HTML 错误页的（魔数不对）也扔掉。
//
// ── 照 src/skills 的规矩 ─────────────────────────────────────────────────
//   · 工具必须在 setup(api) 期间注册，写到别处等于静默失效；
//   · promptSections 必须模块顶层 export（api 上没有注册提示词的方法）；
//   · 状态与临时文件一律落 DATA_DIR/meme-pic/，绝不能用 process.cwd() 当锚点。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';
import { getSkillConfig } from '../../src/skills/config.js';

const SKILL_ID = 'meme-pic';

/** 与 skill.json 的 settings 保持一致（留一份兜底，防加载顺序问题）。 */
const DEFAULTS = {
  enabled: true,
  proactive: false,
  count: 1,
  maxCount: 3,
  minShortSide: 420,
  avoidWatermark: true,
  dedupe: true,
  maxPerHour: 8,
  // 优先用 ChineseBQB（表情包博物馆）的开放索引：5887 张人工分类的成品表情包，
  // 无水印、无 SEO 搬运页。索引 3.3MB，本地缓存 7 天；搜不到再回落到搜索引擎。
  sourceBqb: true
};

const DIR = path.join(DATA_DIR, SKILL_ID);
const STATE_FILE = path.join(DIR, 'state.json');
const TMP_DIR = path.join(DIR, 'tmp');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** 单次调用的下载预算：够试几张，又不会把一轮对话拖死。 */
const MAX_DOWNLOADS = 5;
const DOWNLOAD_BUDGET_MS = 20000;
const MAX_BYTES = 12 * 1024 * 1024;
/** 下载后真实短边低于这个值就换下一张（搜索接口给的尺寸不可信）。 */
const HARD_MIN_SIDE = 260;
/** 临时图保留时长：够她事后被问"刚才发的什么图"时还能看。 */
const TMP_MAX_AGE_MS = 48 * 3600 * 1000;

// ── ChineseBQB（表情包博物馆）开放数据源 ─────────────────────────────────
// 来源：https://github.com/zhaoolee/ChineseBQB（16.6k★）
// README 明确写了「表情包图片和标注数据完全开源」，并提供了两个稳定的静态索引：
//   catalog/index.json  分类目录（115 类，73KB）
//   catalog/search.json 完整图片索引（5887 张，3.3MB，带宽高/字节/分类）
// 用它替代"搜索引擎 + 水印/封面过滤"的第一道：人工分类过的成品表情包，
// 既不会搜到公众号封面，也不会有搬运站水印；搜不到再回落到原链路。
const BQB_BASE = 'https://zhaoolee.com/ChineseBQB/';
const BQB_INDEX_URL = `${BQB_BASE}catalog/search.json`;
const BQB_CACHE = path.join(DIR, 'bqb-index.json');
const BQB_TTL_MS = 7 * 24 * 3600 * 1000;

let log = () => {};
let warn = () => {};
/** 由 loader 注入的 fetch（skill.json 声明了 web_fetch 才有）。 */
let httpFetch = null;

// ═════════════════════════════════════════════ 配置
function cfg() {
  try {
    return { ...DEFAULTS, ...(getSkillConfig(SKILL_ID, DEFAULTS) || {}) };
  } catch {
    return { ...DEFAULTS };
  }
}
const isOn = () => cfg().enabled !== false;
const num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.round(num(n, lo))));

// ═════════════════════════════════════════════ 关键词整形（纯函数）
/** 「梗图」这个词的各种说法 —— 用户/模型都可能带进主题里，先剥掉再重组，避免搜到「梗图 梗图」。 */
const SUFFIX_WORDS = ['梗图', '表情包', '表情', '图片', '图片素材', '沙雕图', '搞笑图', 'gif', '动图', '图'];

/**
 * 剥掉主题里的"图"类后缀，拿到真正要搜的**内容词**。
 * 「打工人的梗图」→「打工人」；「猫meme」→「猫meme」；「梗图」→「」（交给兜底）。
 *
 * 前缀只按**明确的祈使短语**剥（「给我」「来张」「找一张」…），
 * 不用"字符白名单"硬啃 —— 那样会把「找工作」啃成「作」。
 */
const PREFIX_WORDS = [
  '请帮我', '请给我', '帮我', '给我', '帮忙', '麻烦', '替我', '我要',
  '来一张', '来张', '来个', '来点', '来', '找一张', '找张', '找',
  '发一张', '发张', '发', '要一张', '要张', '要', '整一张', '整张', '整',
  '拿一张', '拿张', '拿', '给张', '给个'
];

export function coreOf(topic) {
  let s = String(topic ?? '').trim();
  if (!s) return '';
  s = s.replace(/[，,。！!？?]+$/g, '').trim();
  // 逐次剥前缀：一次只剥一个，剥不动就停（「给我来张 X」剥两层）
  for (let guard = 0; guard < 4; guard += 1) {
    const hit = PREFIX_WORDS.find((w) => s.startsWith(w) && s.length > w.length);
    if (!hit) break;
    s = s.slice(hit.length).trim();
  }
  // 量词残留（「一张 领导画饼」这类）
  s = s.replace(/^[一两二三几]{0,2}[张个条份种]\s*/, '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const w of SUFFIX_WORDS) {
      // 用 >= ：让「梗图」自己也能被剥空（否则会剩下一个「梗」）
      if (s.length >= w.length && s.toLowerCase().endsWith(w)) {
        const next = s.slice(0, -w.length).replace(/[的\s]+$/, '').trim();
        if (next !== s) { s = next; changed = true; }
      }
    }
  }
  return s.trim();
}

/**
 * 抽象短语判定：这类词去搜只会得到一堆公众号封面（实测「一本正经胡说八道」全军覆没）。
 * 判据不求语义精确，只要能被"具体线索 / 抽象标记 / 长度"三选一判掉即可 ——
 * 判粗一点不碍事：误判成抽象，只是多搜一条通用梗图词，比整页封面强得多。
 */
const CONCRETE_HINTS = /(打工人|上班|上學|上学|学生|加班|老板|领导|甲方|同事|期末|考研|考公|减肥|健身|熬夜|失眠|起床|早八|开会|摸鱼|躺平|内卷|工资|发薪|脱发|单身|恋爱|分手|相亲|结婚|催婚|过年|放假|开学|食堂|外卖|地铁|公交|猫|狗|鱼|鸭|鸡|猪|鼠|熊|兔|狐|蛙|哥|姐|爷|妈|爸|老师|医生|程序|猿|码农|设计师|会计|销售|客服|外卖员|大学生|高中生|初中生|室友|舍友|闺蜜|兄弟|群主|群友|机器人|AI)/i;
const ABSTRACT_MARKERS = /(一本正经|胡说八道|意义|哲学|本质|人性|人生|时代|文明|孤独|自由|爱情|幸福|真理|道理|逻辑|辩证|存在|虚无|抽象|经典|灵魂|审美|境界|格局|内涵)/;

export function isAbstractTopic(core) {
  const s = String(core ?? '').trim();
  if (!s) return true;
  if (CONCRETE_HINTS.test(s)) return false;   // 有具体线索 → 一定是具体的
  if (ABSTRACT_MARKERS.test(s)) return true;  // 「人生的意义」这种 5 字短语靠标记兜住
  return s.length >= 6;                       // 剩下按长度：长且无线索 → 当抽象的
}

/**
 * 生成搜索词变体。顺序即优先级：前面的先搜、先被采用。
 * 抽象短语不会原样去搜（那样只会搜到封面图），而是退到「沙雕图/搞笑梗图」这种通用梗图词。
 */
export function buildQueries(topic) {
  const core = coreOf(topic);
  const out = [];
  const push = (q) => {
    const t = String(q ?? '').trim();
    if (t && !out.includes(t)) out.push(t);
  };
  if (!core) {
    push('沙雕图 表情包');
    push('搞笑梗图');
    return out;
  }
  if (isAbstractTopic(core)) {
    // 抽象短语 → 借它的"语气"去搜通用梗图，不原样搜
    push('沙雕图 表情包');
    push('搞笑梗图');
    return out;
  }
  push(`${core} 梗图`);
  push(`${core} 表情包`);
  push(`${core} 搞笑图片`);
  return out;
}

// ═════════════════════════════════════════════ 候选打分（纯函数）
/**
 * URL 层面的判决。
 *  · 含 watermark / seo 转码特征 → 直接扔（v3mh 那类搬运站的图，图上水印擦不掉）
 *  · 自媒体分发站 → 降权（实测这些页的图常被打上"快传号·某某教育"角标）
 */
const DROP_URL_PATTERNS = [
  /watermark/i,
  /[?&]watermark=/i,
  /seo[-_.]?watermark/i
];
const LOW_TRUST_HOSTS = [
  'v3mh.com', 'ws.126.net', 'dingyue.ws.126.net', 'mp.sohu.com', 'baijiahao.baidu.com',
  'pstatp.com', 'toutiaoimg.com', 'bcebos.com', 'go2yd.com', '818rmb.com',
  'woyaogexing.com', 'duitang.com', 'xuehuaimg.com', 'qlogo.cn'
];
/** 图中社区：梗图产出地，同等条件下优先。故意收得很窄 —— B站(封面)、知乎、豆瓣多是配图不是梗图。 */
const GOOD_HOSTS = ['360kuai.com', 'sinaimg.cn', 'hupu.com'];

export function urlVerdict(url, { avoidWatermark = true } = {}) {
  const u = String(url ?? '');
  if (!/^https?:\/\//i.test(u)) return { drop: true, reason: '非 http 链接', bonus: 0 };
  if (avoidWatermark && DROP_URL_PATTERNS.some((re) => re.test(u))) {
    return { drop: true, reason: 'URL 带水印转码特征', bonus: 0 };
  }
  let host = '';
  try { host = new URL(u).hostname.toLowerCase(); } catch { /* 已在上面判过协议 */ }
  if (!host) return { drop: true, reason: '域名解析失败', bonus: 0 };
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
    return { drop: true, reason: '内网地址', bonus: 0 };
  }
  if (LOW_TRUST_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    return { drop: false, reason: '自媒体分发站', bonus: avoidWatermark ? -6 : -2 };
  }
  if (GOOD_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    return { drop: false, reason: '图中社区', bonus: 4 };
  }
  return { drop: false, reason: '', bonus: 0 };
}

/** 标题层的判决：文章封面/模板/教程是"配图"不是"梗图"，实测会成片命中。 */
const DROP_TITLE = /(封面|模板|素材|教程|下载|海报|PPT|课件|字体|排版|公众号|排版设计|banner|矢量|PSD|图标|ai生成|生成器)/i;
const GOOD_TITLE = /(梗图|表情包|沙雕|搞笑|段子|笑死|我本人|真实写照|现状|日常|破防|无语|离谱)/;
/**
 * 视频/文章的标题特征：这类图**多半是封面**（实测「打工人摸鱼」排第一的
 * 是一张 4775×2984 的 B 站视频封面）。不直接扔（偶尔也有好看的），只降权。
 */
const ARTICLE_LIKE_TITLE = /(为什么|为何|如何|揭秘|盘点|测评|排行|攻略|解析|指南|日记|专访|演讲|发布会|第[一二三四五六七八九十\d]+[集期]|EP\d|Vlog|vlog|图文|合集)/;

export function titleVerdict(title) {
  const t = String(title ?? '');
  if (!t) return { drop: false, bonus: 0 };
  if (DROP_TITLE.test(t)) return { drop: true, reason: '标题是文章配图特征', bonus: 0 };
  if (GOOD_TITLE.test(t)) return { drop: false, bonus: 8 };
  if (ARTICLE_LIKE_TITLE.test(t)) return { drop: false, bonus: -6 };
  return { drop: false, bonus: 0 };
}

/**
 * 综合打分。**相关性优先于清晰度** —— 这一条是被实测纠正过来的：
 * 一开始把尺寸权重给到 +14，结果「打工人摸鱼」排第一的是一张 4775×2984 的
 * B 站视频封面（又大又清楚，但不是梗图）。梗图恰恰多半是被转发压缩过的，
 * 所以尺寸只留一点微调，另加"超大图降权"。
 */
export function scoreCandidate(c, opts = {}) {
  const minSide = num(opts.minShortSide, DEFAULTS.minShortSide);
  const w = num(c?.w, 0);
  const h = num(c?.h, 0);
  const shortSide = Math.min(w || 0, h || 0);
  // 尺寸未标的（百度中档常见）不当淘汰理由，只是不给分
  if (shortSide && shortSide < minSide) {
    return { ok: false, reason: `短边 ${shortSide} < ${minSide}` };
  }
  const uv = urlVerdict(c.url, opts);
  if (uv.drop) return { ok: false, reason: uv.reason };
  const tv = titleVerdict(c.title);
  if (tv.drop) return { ok: false, reason: tv.reason };

  const tier = num(c.tier, 2);
  let score = 100 - tier * 20;              // 层优先：原图直链 > 搜索CDN > 缩略图
  score += shortSide ? Math.min(shortSide / 300, 8) : 0;
  if (shortSide > 2600) score -= 5;         // 超大图 = 壁纸/原图/封面，不是梗图
  score += uv.bonus + tv.bonus;
  return { ok: true, score, shortSide, tier };
}

/**
 * 过滤 + 排序。返回 [{...candidate, score}]。
 * 同分时随机打散：否则每次都是同一张，群里会重复。
 */
export function rankCandidates(list, opts = {}) {
  const seen = new Set();
  const keep = [];
  for (const c of list || []) {
    if (!c?.url) continue;
    const key = String(c.url).split('#')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    const s = scoreCandidate(c, opts);
    if (!s.ok) continue;
    keep.push({ ...c, score: s.score, _short: s.shortSide });
  }
  keep.sort((a, b) => (b.score - a.score) || (Math.random() - 0.5));
  return keep;
}

// ═════════════════════════════════════════════ ChineseBQB 索引（纯函数打分 + 缓存加载）
const BQB_GENERAL_TERMS = ['斗图', '沙雕', '搞笑', '无语', '日常'];

/**
 * 把 ChineseBQB 的 search.json 条目打分排序成候选。纯函数，自检直接喂 fixture。
 *
 * 索引里没有人工描述，只有 categoryTitle / folder / name / label —— 所以只按
 * 分类名与文件名匹配。匹配不到就不给；宁可回落搜索引擎，也不乱发无关图。
 */
export function rankBqbItems(items, topic, opts = {}) {
  const minSide = num(opts.minShortSide, DEFAULTS.minShortSide);
  const core = coreOf(topic);
  const general = !core || isAbstractTopic(core);
  const terms = general
    ? BQB_GENERAL_TERMS
    : [...new Set([core, ...core.split(/\s+/)])].filter((t) => t.length >= 1);

  const out = [];
  for (const it of items || []) {
    if (!it?.src) continue;
    const w = num(it.width, 0);
    const h = num(it.height, 0);
    const short = Math.min(w, h);
    if (short && short < minSide) continue;          // 尺寸明确的才卡下限
    if (num(it.bytes, 0) > MAX_BYTES) continue;

    const title = String(it.categoryTitle || '').toLowerCase();
    const hay = [it.categoryTitle, it.folder, it.label, it.name]
      .filter(Boolean).join(' ').toLowerCase();
    let relevance = 0;
    for (const raw of terms) {
      const t = String(raw || '').toLowerCase();
      if (!t) continue;
      if (title === t) relevance = Math.max(relevance, 60);
      else if (title.includes(t)) relevance = Math.max(relevance, 45);
      else if (hay.includes(t)) relevance = Math.max(relevance, 20);
    }
    if (!relevance) continue;

    out.push({
      url: BQB_BASE + String(it.src).replace(/^\/+/, ''),
      w, h,
      bytes: num(it.bytes, 0),
      title: it.categoryTitle || it.label || '',
      source: '表情包博物馆',
      tier: 0,
      animated: it.animated === true,
      // 同分随机抖动：否则永远先发同一个分类的第一张
      score: relevance + (it.animated ? 1 : 0) + Math.min(short / 400, 6) + Math.random() * 2
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

let bqbMemory = null;
let bqbLoading = null;

function readBqbFile() {
  try {
    const arr = JSON.parse(fs.readFileSync(BQB_CACHE, 'utf8'));
    return Array.isArray(arr) && arr.length ? arr : null;
  } catch { return null; }
}

function bqbFileFresh() {
  try { return Date.now() - fs.statSync(BQB_CACHE).mtimeMs < BQB_TTL_MS; } catch { return false; }
}

/**
 * 后台刷新索引（不阻塞本次发图）。
 * 为什么不在请求链路里同步等：索引 3.3MB / gzip 575KB，实测 6~16s ——
 * 第一轮回复为了等它而多拖十几秒不值得。冷启动这一轮先走搜索引擎，
 * 索引在后台落盘，下一轮就能用人工分类的图库。
 */
function warmBqb() {
  if (bqbLoading) return bqbLoading;
  bqbLoading = (async () => {
    try {
      const resp = await httpFetch(BQB_INDEX_URL, {
        method: 'GET',
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: abortAfter(60000)
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const arr = await resp.json();
      if (!Array.isArray(arr) || !arr.length) throw new Error('索引格式异常');
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(BQB_CACHE, JSON.stringify(arr));
      bqbMemory = arr;
      log(`表情包博物馆索引已更新：${arr.length} 张`);
      return arr;
    } catch (error) {
      warn(`表情包博物馆索引刷新失败${bqbMemory ? `，继续用 ${bqbMemory.length} 张旧索引` : ''}：${error?.message ?? error}`);
      return null;
    } finally {
      bqbLoading = null;
    }
  })();
  return bqbLoading;
}

/** 当前可用索引：内存 → 本地文件（过期也先用，后台再刷新）。 */
function currentBqb() {
  if (bqbMemory) return bqbMemory;
  const file = readBqbFile();
  if (file) bqbMemory = file;
  return bqbMemory;
}

async function searchBqb(topic, opts) {
  if (cfg().sourceBqb === false) return [];
  const index = currentBqb();
  if (!index) {
    warmBqb().catch(() => {});        // 冷启动：后台准备，这一轮交给搜索引擎
    return [];
  }
  if (!bqbFileFresh()) warmBqb().catch(() => {});   // 过期先用旧的，后台更新
  return rankBqbItems(index, topic, opts).slice(0, 40);
}

/** 预热入口（setup 时调用；自检也可主动调用）。 */
export function warmBqbIndex() {
  return warmBqb();
}

// ═════════════════════════════════════════════ 图片实名校验（纯函数）
/** 只认文件头，不认 Content-Type —— 图床出错时会返回 HTML 而不是空 body。 */
export function sniffImage(buf) {
  if (!buf || buf.length < 16) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF'
    && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return '';
}

/**
 * 从文件头量真实宽高（只支持 jpeg/png/gif）。
 * 为什么必须量：百度返回的标称尺寸经常和真图差一个量级，只有落盘那一刻才知道多大。
 */
export function imageSize(buf) {
  const kind = sniffImage(buf);
  try {
    if (kind === 'png') {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (kind === 'gif') {
      return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    }
    if (kind === 'jpeg') {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const marker = buf[i + 1];
        // 填充字节与无长度段
        if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) return null;
        // SOF0..SOF15（排除 C4 DHT / C8 JPG / CC DAC）
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch { /* 截断文件 */ }
  return null;
}

// ═════════════════════════════════════════════ 图源（公开搜索接口）
function abortAfter(ms) {
  try { return AbortSignal.timeout(ms); } catch { return undefined; }
}

const RANDOM_STARTS = [0, 30, 60, 90];
const pickStart = () => RANDOM_STARTS[Math.floor(Math.random() * RANDOM_STARTS.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 图源冷却：360 在被连续请求后会直接回一张「360图片_访问异常出错」HTML。
 * 一旦撞上就整轮跳过它，并冷却一段时间 —— 继续打只会把冷却拖得更长。
 * （2026-11-10 实测：一轮 6 个并发请求就能触发，改成 2 并发 + 间隔后正常。）
 */
let qihooCooldownUntil = 0;
const COOLDOWN_MS = 3 * 60 * 1000;

function parseMaybeJsonp(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  if (s.startsWith('<')) throw new Error('图源限流（返回 HTML 而非 JSON）');
  try { return JSON.parse(s); } catch { /* 继续尝试剥壳 */ }
  const l = s.indexOf('{');
  const r = s.lastIndexOf('}');
  if (l >= 0 && r > l) {
    try { return JSON.parse(s.slice(l, r + 1)); } catch { /* 放弃 */ }
  }
  return null;
}

const parseSize = (text) => {
  const m = String(text || '').match(/([\d.]+)\s*(KB|MB|B)/i);
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = m[2].toUpperCase();
  return Math.round(n * (unit === 'MB' ? 1048576 : unit === 'KB' ? 1024 : 1));
};

/** 360 图搜：一次给几十上百条，带原图直链与尺寸，实测是本机最稳的中文图源。 */
async function searchQihoo(keyword) {
  if (Date.now() < qihooCooldownUntil) throw new Error('图源冷却中');
  const url = 'https://image.so.com/j'
    + `?q=${encodeURIComponent(keyword)}&pn=${pickStart()}&rn=60&src=srp`;
  const resp = await httpFetch(url, {
    method: 'GET',
    headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: abortAfter(8000)
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  let data = null;
  try {
    data = parseMaybeJsonp(await resp.text());
  } catch (e) {
    qihooCooldownUntil = Date.now() + COOLDOWN_MS;   // 撞上限流，整轮别再打它
    throw e;
  }
  const list = Array.isArray(data?.list) ? data.list : [];
  const out = [];
  for (const it of list) {
    if (!it) continue;
    const title = String(it.title || it.litetitle || '').slice(0, 80);
    if (it.img) {
      out.push({
        url: it.img, w: Number(it.width) || 0, h: Number(it.height) || 0,
        bytes: parseSize(it.imgsize), title, source: '360图搜', tier: 0
      });
    }
  }
  return out;
}

/** 百度图搜：必须带 Referer，否则返回 200 + 空 data（看着像"没搜到"）。 */
async function searchBaidu(keyword) {
  const url = 'https://image.baidu.com/search/acjson'
    + `?tn=resultjson_com&ipn=rj&word=${encodeURIComponent(keyword)}&pn=${pickStart()}&rn=30`;
  const resp = await httpFetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': UA,
      Referer: 'https://image.baidu.com/search/index',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    },
    signal: abortAfter(8000)
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json().catch(() => null);
  const items = Array.isArray(data?.data) ? data.data : [];
  const out = [];
  for (const it of items) {
    if (!it) continue;
    const title = String(it.fromPageTitleEnc || it.title || '').slice(0, 80);
    const rep = Array.isArray(it.replaceUrl) ? it.replaceUrl[0] : null;
    const original = rep?.ObjURL || rep?.ObjUrl || '';
    if (original) {
      out.push({ url: original, w: Number(it.width) || 0, h: Number(it.height) || 0, bytes: 0, title, source: '百度原图', tier: 0 });
    }
    const mid = it.middleURL || it.thumbURL || '';
    if (mid) {
      out.push({ url: mid, w: 0, h: 0, bytes: 0, title, source: '百度图', tier: 1 });
    }
  }
  return out;
}

/**
 * 必应缩略图兜底：`tse2.mm.bing.net/th?q=` 每次**直接返回一张真图**，
 * 不依赖列表接口，所以图源被限流时它还在。代价是没有标题、只有一张，
 * 只能当"总得有一张"的保险，不能当主力。
 */
function bingFallback(keyword, want = 2) {
  const sizes = [[1600, 1200], [1280, 960], [1920, 1080]];
  const n = Math.max(1, Math.min(3, want));
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const [w, h] = sizes[Math.floor(Math.random() * sizes.length)];
    const q = i === 0 ? keyword : `${keyword} 表情包`;
    out.push({
      url: 'https://tse2.mm.bing.net/th'
        + `?q=${encodeURIComponent(q)}&w=${w}&h=${h}&c=7&rs=1&p=0&dpr=1&pid=1.7&mkt=zh-CN&adlt=off`,
      w, h, bytes: 0, title: q, source: '必应', tier: 1
    });
  }
  return out;
}

/**
 * 按主题收集候选。
 *
 * 请求节奏是**保守设计**，不是随便写的：360 被连续打会直接回「访问异常出错」HTML
 * （2026-11-10 实测：一轮 6 个并发请求就打出来了）。所以这里
 *   · 每个查询词只并发 2 个请求（360 + 百度），查询词之间留 200~450ms；
 *   · 够用了就提前收手，不把 3 个变体全打一遍；
 *   · 360 一旦限流就整轮跳过它（见 searchQihoo 的冷却）。
 * 慢一点无所谓 —— 这是发一张图的链路，不是压测。
 */
async function collect(topic, opts) {
  const queries = buildQueries(topic).slice(0, 3);
  const errors = [];
  let raw = [];

  // ── 第一道：ChineseBQB 人工分类图库（P0，2026-11-17）──
  // 命中 ≥4 张就够发了，直接返回 —— 不打搜索引擎，既快又不含水印/封面。
  try {
    const bqb = await searchBqb(topic, opts);
    if (bqb.length) {
      raw = raw.concat(bqb);
      const curated = rankCandidates(raw, opts);
      if (curated.length >= 4) {
        return { candidates: curated, queries: ['表情包博物馆'], errors, rawCount: raw.length, source: 'bqb' };
      }
    }
  } catch (error) {
    errors.push(`表情包博物馆: ${error?.message ?? error}`);
  }

  const enough = () => rankCandidates(raw, opts).length >= 6;

  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i];
    if (i > 0 && enough()) break;
    const [a, b] = await Promise.allSettled([searchQihoo(q), searchBaidu(q)]);
    if (a.status === 'fulfilled') raw = raw.concat(a.value);
    else errors.push(`360「${q}」: ${a.reason?.message ?? a.reason}`);
    if (b.status === 'fulfilled') raw = raw.concat(b.value);
    else errors.push(`百度「${q}」: ${b.reason?.message ?? b.reason}`);
    if (i < queries.length - 1 && !enough()) {
      await sleep(200 + Math.floor(Math.random() * 250));
    }
  }

  let candidates = rankCandidates(raw, opts);
  if (candidates.length < 3) {
    const seed = coreOf(topic) || '沙雕图';
    const extra = bingFallback(seed, 2);
    raw = raw.concat(extra);
    candidates = rankCandidates(raw, opts);
    if (extra.length) errors.push(`搜索源不足，已加 ${extra.length} 张必应兜底`);
  }
  return { candidates, queries, errors, rawCount: raw.length };
}

// ═════════════════════════════════════════════ 状态（去重 + 配额）
function stateRead() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { chats: raw?.chats && typeof raw.chats === 'object' ? raw.chats : {} };
  } catch {
    return { chats: {} };
  }
}

function stateWrite(state) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
  } catch (e) {
    warn(`写状态失败：${e?.message ?? e}`);
  }
}

const chatState = (state, chatKey) => {
  const key = String(chatKey || 'unknown');
  if (!state.chats[key] || typeof state.chats[key] !== 'object') {
    state.chats[key] = { sent: [], hour: '', hourCount: 0 };
  }
  const c = state.chats[key];
  if (!Array.isArray(c.sent)) c.sent = [];
  return c;
};

const hourKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}-${d.getHours()}`;
};

function quotaOf(state, chatKey) {
  const c = chatState(state, chatKey);
  const max = clamp(cfg().maxPerHour, 1, 60);
  const sameHour = c.hour === hourKey();
  return { left: Math.max(0, max - (sameHour ? num(c.hourCount, 0) : 0)), max };
}

/** 用 URL 短哈希记"发过什么"，比存整条 URL 省地方也够区分。 */
function hashOf(url) {
  let h = 0;
  const s = String(url);
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function recordSent(chatKey, item) {
  const state = stateRead();
  const c = chatState(state, chatKey);
  const hk = hourKey();
  if (c.hour !== hk) { c.hour = hk; c.hourCount = 0; }
  c.hourCount = num(c.hourCount, 0) + 1;
  c.sent.push(hashOf(item.url));
  c.sent = c.sent.slice(-120);
  stateWrite(state);
}

// ═════════════════════════════════════════════ 下载与发送
async function downloadOne(url) {
  const resp = await httpFetch(url, {
    method: 'GET',
    headers: { 'User-Agent': UA, Referer: url, Accept: 'image/*,*/*;q=0.8' },
    signal: abortAfter(9000)
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (!buf.length) throw new Error('空响应');
  if (buf.length > MAX_BYTES) throw new Error(`过大 ${(buf.length / 1048576).toFixed(1)}MB`);
  const kind = sniffImage(buf);
  if (!kind) throw new Error('不是图片（多半是错误页）');
  const size = imageSize(buf);
  if (size && Math.min(size.w, size.h) < HARD_MIN_SIDE) {
    throw new Error(`实际太小 ${size.w}x${size.h}`);
  }
  return { buf, kind, size, bytes: buf.length };
}

function pruneTmp() {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(TMP_DIR)) {
      const p = path.join(TMP_DIR, f);
      try {
        if (now - fs.statSync(p).mtimeMs > TMP_MAX_AGE_MS) fs.unlinkSync(p);
      } catch { /* 单个失败无所谓 */ }
    }
  } catch { /* 目录还不存在 */ }
}

async function doSendMemePic(ctx, args) {
  if (!isOn()) return { content: '错误：现成梗图技能已关闭。', isError: true };
  if (!httpFetch) return { content: '错误：没有网络权限（skill.json 的 permissions 缺 web_fetch），发不了图。', isError: true };

  const conf = cfg();
  const topic = String(args?.topic ?? args?.keyword ?? '').trim();
  const quota = quotaOf(stateRead(), ctx.chatKey);
  if (quota.left <= 0) {
    return { content: `本会话这一小时已经发了 ${quota.max} 张，先不发了。只回一句"图先攒着，晚点再发"。` };
  }
  const want = Math.min(clamp(args?.count ?? conf.count, 1, clamp(conf.maxCount, 1, 3)), quota.left);

  const { candidates, queries, errors } = await collect(topic, {
    minShortSide: num(conf.minShortSide, DEFAULTS.minShortSide),
    avoidWatermark: conf.avoidWatermark !== false
  });

  if (!candidates.length) {
    const detail = errors.slice(0, 2).join('；');
    return {
      content: `这一轮没找到能用的现成梗图（试过：${queries.join(' / ')}${detail ? `；${detail}` : ''}）。`
        + '只回一句"这会儿翻不到合适的图"，不要编图、不要改用文字假装发过图。',
      isError: true
    };
  }

  // 去重：本会话发过的排到后面（而不是删掉 —— 全网就这几张时也得能发出去）
  const st = stateRead();
  const sentHashes = new Set(conf.dedupe === false ? [] : chatState(st, ctx.chatKey).sent);
  const fresh = candidates.filter((c) => !sentHashes.has(hashOf(c.url)));
  const pickPool = (fresh.length ? fresh : candidates).slice(0, MAX_DOWNLOADS);

  pruneTmp();
  fs.mkdirSync(TMP_DIR, { recursive: true });

  const sent = [];
  const failures = [];
  const deadline = Date.now() + DOWNLOAD_BUDGET_MS;
  for (const c of pickPool) {
    if (sent.length >= want || Date.now() > deadline) break;
    try {
      const got = await downloadOne(c.url);
      const ext = got.kind === 'jpeg' ? 'jpg' : got.kind;
      const file = path.join(TMP_DIR, `meme-${Date.now()}-${hashOf(c.url)}.${ext}`);
      await fsp.writeFile(file, got.buf);
      const sendArg = { file };
      // 小图额外带 base64 备份：协议端读不到本地路径时 sendImage 会自动回退（同 text-to-image）
      if (got.bytes <= 6 * 1024 * 1024) {
        sendArg.dataUrl = `data:image/${ext};base64,${got.buf.toString('base64')}`;
      }
      await ctx.sender.sendImage(ctx.chatKey, sendArg, {
        // 出口闸门（§372）：梗图是模型调工具要发的。
        origin: 'model',
        note: '现成梗图',
        content: `${c.title || topic || '梗图'}${c.source ? `（${c.source}）` : ''}`
      });
      recordSent(ctx.chatKey, c);
      sent.push({ ...c, realSize: got.size, bytes: got.bytes, file });
    } catch (e) {
      failures.push(`${String(c.title || c.url).slice(0, 24)}: ${e?.message ?? e}`);
    }
  }

  if (!sent.length) {
    return {
      content: `候选有 ${candidates.length} 条，但下载全失败了（${failures.slice(0, 2).join('；')}）。只回一句"图发不出来，稍后再试"。`,
      isError: true
    };
  }

  const lines = [`已发出 ${sent.length} 张现成梗图（主题「${topic || '随机'}」，试过 ${queries.join(' / ')}）：`];
  for (const s of sent) {
    const dim = s.realSize ? `${s.realSize.w}x${s.realSize.h}` : `${s.w}x${s.h}`;
    lines.push(`  - ${s.title || '（无标题）'}｜${dim}｜${s.source}`);
  }
  lines.push(`本会话这一小时还剩 ${Math.max(0, quota.left - sent.length)} 张额度。`);
  lines.push('接下来：不要在回复里描述或解释图里写了什么；顺着梗说一句就行，别硬解释。');
  return { content: lines.join('\n') };
}

// ═════════════════════════════════════════════ 提示词
export function promptSections() {
  try {
    if (!isOn()) return [];
    const conf = cfg();
    // 2026-11-11（§270）瘦身：整段改从动态通道出来但内容是写死规则 →
    // 显式 dynamic:false，这样它才能进说明降级链（skill.json 的静态段是空数组，
    // 只走 promptSections 的技能没有这个口子就永远无法降级）。
    // 分工那句压成一行 —— whale-memes / smart-image 各自说明里本来就有自己的边界。
    // 原 792 字 → 摘要 ~120 字 + 尾巴 18 字；topic 怎么填的细则全文 find_tools 取回。
    const lines = [
      '【现成梗图】要"网上已经在传的成图"（深潜梗/对比梗/黑底白字/沙雕图）→ meme-pic__send_meme_pic 按主题搜来直接发；DeepSeek娘那类表情包→whale-memes，给话题配图→smart-image。',
      '硬约束：topic 填**具体场景或身份**（打工人摸鱼、期末周），别填抽象口号；一次最多'
      + ` ${clamp(conf.maxCount, 1, 3)} 张、同一会话每小时 ${clamp(conf.maxPerHour, 1, 60)} 张封顶；`
      + '对方认真问事、话题正紧别硬凑；图发完别描述图里写了什么；翻不到就照实说，不要编。'
    ];
    return [{
      id: `${SKILL_ID}-usage`,
      title: '现成梗图',
      priority: 46,
      dynamic: false,
      content: lines.join('\n')
    }];
  } catch (e) {
    warn(`生成提示失败：${e?.message ?? e}`);
    return [];
  }
}

// ═════════════════════════════════════════════ 入口
export function setup(api) {
  log = api?.log || (() => {});
  warn = api?.warn || (() => {});
  httpFetch = typeof api?.fetch === 'function' ? api.fetch : null;

  const conf = cfg();
  log(`现成梗图已加载：默认 ${clamp(conf.count, 1, 3)} 张/次、短边 ≥ ${num(conf.minShortSide, 420)}px、`
    + `每会话 ${clamp(conf.maxPerHour, 1, 60)} 张/小时；状态放在 data/${SKILL_ID}/`);
  if (!httpFetch) {
    warn('没有声明 web_fetch 权限，搜不到图 —— 请检查 skill.json 的 permissions。');
  } else if (cfg().sourceBqb !== false) {
    // 预热图库索引（3.3MB / gzip 575KB，实测 6~16s）：不阻塞启动，
    // 等第一张梗图请求进来时大概率已经落盘。
    warmBqb().catch(() => {});
  }

  api.registerTool({
    id: 'send_meme_pic',
    name: '发现成梗图',
    description:
      '按主题从网上搜一张**现成的**梗图发到当前会话（不是 AI 画的：深潜梗、对比梗、黑底白字文案梗、沙雕图）。'
      + '群友要「梗图/表情包/沙雕图」，或你想用一张网图把话说完时用。'
      + 'topic 要**具体场景或身份**（打工人摸鱼、早八起床、期末周、领导画饼），越具体越准；'
      + '填抽象成语/口号会搜出一堆公众号封面，等于白调。'
      + '要 DeepSeek娘/AI 娘化那种角色表情包改用 whale-memes__send_meme。没合适的就别调。',
    category: 'media',
    icon: '🖼️',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description: '搜什么，必须具体场景/身份，如「打工人摸鱼」「早八起床」「领导画饼」。别填抽象成语。'
        },
        count: {
          type: 'number',
          description: '发几张，1~3。'
        },
        why: {
          type: 'string',
          description: '可选，一句话说明为什么发这张（只记日志）。'
        }
      },
      required: ['topic']
    },
    async execute(ctx, args) {
      return doSendMemePic(ctx, args);
    }
  });
}

/** 自检/可用性：只要能拿到网络就能工作，不需要任何 Key。 */
export function available() {
  return typeof globalThis.fetch === 'function';
}

/** 给自检用的内部入口（收集链路要真联网才能验，纯函数验不到） */
export const internals = {
  collect,
  searchQihoo,
  searchBaidu,
  bingFallback,
  parseMaybeJsonp,
  resetCooldown: () => { qihooCooldownUntil = 0; }
};
