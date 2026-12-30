// 事件统计（event-stats）—— 按天把聊天存档数成「发生了多少次」。
//
// ── 解决什么问题 ──────────────────────────────────────────────────────
//   群友问「昨天被拍了多少次」「这周谁拍我最多」「昨天发了几张图」时，
//   记忆检索（memory-recall）只能拿回碎片，数不出条数，模型只能编一个数字。
//   这里直接读 data/messages 的原始存档，按天精确计数 —— 说得出 0 就答 0。
//
// ── 为什么在 skills/ 而不是 plugins/ ──────────────────────────────────
//   和 memory-recall 一样：「什么时候该数」得读懂人话，「数」本身是确定性的。
//   做成工具，模型按需调用，不占每轮上下文。
//
// ── 数据来源 ─────────────────────────────────────────────────────────
//   data/messages/{chatKey}.json，字段 ts(毫秒) / text / senderName / self / isPoke。
//   只读，不改写原始存档。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';

const DEFAULTS = { top: 6, sample: 3 };
const OUT_MAX = 1500;
const DAY_MS = 86400000;

let cfgFn = null;
let log = () => {};
let warn = () => {};

function cfg() {
  try {
    const c = cfgFn ? cfgFn() : null;
    return { ...DEFAULTS, ...(c && typeof c === 'object' ? c : {}) };
  } catch {
    return { ...DEFAULTS };
  }
}

function num(v, fallback, min, max) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function str(v, max = 60) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function clip(text) {
  const s = String(text ?? '');
  return s.length > OUT_MAX ? `${s.slice(0, OUT_MAX - 1)}…` : s;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dayKeyOf(ms) {
  const d = new Date(Number(ms));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function startOfDay(ms) {
  const d = new Date(Number(ms));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 周一为一周起点。 */
function startOfWeek(ms) {
  const d = new Date(startOfDay(ms));
  const wd = (d.getDay() + 6) % 7; // 周一=0
  return d.getTime() - wd * DAY_MS;
}

/**
 * 把模型给的时间说法解析成 [from, to]（毫秒，含两端）。
 * 支持：今天 / 昨天 / 前天 / 大前天 / 明天 / 最近N天 / 近N天 / 上周 / 本周 /
 *      YYYY-MM-DD / MM-DD / YYYY-MM-DD~YYYY-MM-DD
 * 认不出来返回 null，让上层报清楚的错，而不是默默数错。
 */
export function resolveRange(raw, now = Date.now()) {
  const today = startOfDay(now);
  const s = str(raw, 40);
  if (!s) return null;

  const rel = { 今天: 0, 昨天: 1, 前天: 2, 大前天: 3, 今日: 0, 昨日: 1, 明日: -1, 明天: -1 };
  if (Object.prototype.hasOwnProperty.call(rel, s)) {
    const d = today - rel[s] * DAY_MS;
    return { from: d, to: d + DAY_MS - 1, label: `${dayKeyOf(d)}（${s}）` };
  }

  if (s === '本周' || s === '这周') {
    const from = startOfWeek(now);
    return { from, to: from + 7 * DAY_MS - 1, label: '本周' };
  }
  if (s === '上周' || s === '上星期') {
    const to0 = startOfWeek(now);
    const from = to0 - 7 * DAY_MS;
    return { from, to: to0 - 1, label: '上周' };
  }

  // 最近 7 天 / 近7天 / 过去3天（含今天）
  const last = /^(?:最近|近|过去)\s*(\d+)\s*(?:天|日)$/.exec(s);
  if (last) {
    const n = Math.min(90, Math.max(1, Number(last[1])));
    const from = today - (n - 1) * DAY_MS;
    return { from, to: today + DAY_MS - 1, label: `最近 ${n} 天` };
  }

  // 区间：2026-10-01~2026-10-07
  const span = /^(\d{4}-\d{2}-\d{2})\s*[~到至]\s*(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (span) {
    const a = startOfDay(new Date(`${span[1]}T00:00:00`).getTime());
    const b = startOfDay(new Date(`${span[2]}T00:00:00`).getTime());
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return { from: Math.min(a, b), to: Math.max(a, b) + DAY_MS - 1, label: `${span[1]} ~ ${span[2]}` };
  }

  // 单日：YYYY-MM-DD 或 MM-DD（补今年；跨年时若比今天晚就减一年）
  let y;
  let mo;
  let d;
  const full = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  const short = /^(\d{1,2})-(\d{1,2})$/.exec(s);
  if (full) {
    y = Number(full[1]);
    mo = Number(full[2]);
    d = Number(full[3]);
  } else if (short) {
    const t = new Date(now);
    y = t.getFullYear();
    mo = Number(short[1]);
    d = Number(short[2]);
    const guess = startOfDay(new Date(y, mo - 1, d).getTime());
    if (guess > today + DAY_MS) y -= 1;
  } else {
    return null;
  }
  const from = startOfDay(new Date(y, mo - 1, d).getTime());
  if (Number.isNaN(from)) return null;
  const key = dayKeyOf(from);
  return { from, to: from + DAY_MS - 1, label: key };
}

// ───────────────────────────── 消息读取

const cache = new Map(); // file → { mtimeMs, size, msgs }

function msgFileOf(chatKey) {
  const name = String(chatKey || '').replace(':', '_');
  return path.join(DATA_DIR, 'messages', `${name}.json`);
}

function loadMsgs(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null; // 没有存档
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.msgs;
  let arr;
  try {
    arr = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    warn(`读存档失败 ${path.basename(file)}：${error?.message ?? error}`);
    return null;
  }
  const msgs = Array.isArray(arr) ? arr : (Array.isArray(arr?.messages) ? arr.messages : []);
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, msgs });
  return msgs;
}

function listChatKeys() {
  const dir = path.join(DATA_DIR, 'messages');
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return files
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, '').replace('_', ':'));
}

// ───────────────────────────── 发空间流水
//
// 「昨天发了几条空间」数不了消息存档 —— 说说发在 QQ 空间，群里只有一句
// 「发好了」。真正的记录在 qzone-post 技能写的流水里（data/qzone-posts.json，
// 结构 {version:1, posts:[{ts,chatKey,source,chars,images,text}]}）。
// 这里只读那份文件，不复制写入逻辑；字段口径以 skills/qzone-post/lib/post-log.js 为准。

/** 流水文件（与 qzone-post 保持一致）。 */
const POST_LOG_FILE = 'qzone-posts.json';

/**
 * 读发空间流水。
 * @returns {Array<object>|null} null = 文件不存在/读坏（≠ 一条都没发）
 */
function loadPostLog() {
  let raw;
  try {
    raw = fs.readFileSync(path.join(DATA_DIR, POST_LOG_FILE), 'utf8');
  } catch {
    return null;
  }
  try {
    const obj = JSON.parse(raw);
    const arr = Array.isArray(obj) ? obj : obj?.posts;
    if (!Array.isArray(arr)) return null;
    return arr.filter((p) => p && Number(p.ts) > 0);
  } catch {
    warn(`读发空间流水失败：${POST_LOG_FILE} 不是合法 JSON`);
    return null;
  }
}

/** 流水最早一条的时间（判断"这段日期到底有没有被记录"）。 */
function logStart(posts) {
  if (!Array.isArray(posts) || !posts.length) return 0;
  return posts.reduce((m, p) => Math.min(m, Number(p.ts) || Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
}

// ───────────────────────────── 事件识别

const KIND_RULES = [
  ['poke', (t) => t.startsWith('[拍一拍]') || t.includes('[拍一拍]')],
  ['forward', (t) => t.includes('[合并转发')],
  ['image', (t) => t.includes('[图片')],
  ['voice', (t) => t.includes('[语音')],
  ['video', (t) => t.includes('[视频')],
  ['sticker', (t) => t.includes('[表情')],
  ['file', (t) => t.includes('[文件')]
];

export function kindOf(msg) {
  if (msg?.isPoke === true) return 'poke';
  const t = String(msg?.text || '');
  for (const [k, test] of KIND_RULES) {
    if (test(t)) return k;
  }
  if (Array.isArray(msg?.media) && msg.media.length) return 'media';
  return 'text';
}

/** 拍一拍方向：toMe=我被拍 / fromMe=我拍别人 / self=拍自己 / other=群友互拍 */
export function pokeDir(msg) {
  const t = String(msg?.text || '').replace('[拍一拍]', '').trim();
  if (/拍了拍自己|拍了拍 自己/.test(t)) return 'self';
  if (msg?.self === true) return 'fromMe';
  if (/^你拍了拍/.test(t)) return 'fromMe';
  if (/拍了拍\s*我\s*$/.test(t)) return 'toMe';
  return 'other';
}

/** 拍一拍的被拍对象（去掉 QQ 号和「（来自 …）」尾巴）。 */
function pokeTarget(msg) {
  const t = String(msg?.text || '').replace('[拍一拍]', '').trim()
    .replace(/（来自 [^）]*）/g, '')
    .replace(/\(QQ:\d+\)/g, '')
    .trim();
  const m = /拍了拍\s*(.+)$/.exec(t);
  return m ? m[1].trim() : '';
}

const EVENT_LABEL = {
  poke: '拍一拍',
  image: '图片',
  voice: '语音',
  video: '视频',
  forward: '合并转发',
  sticker: '表情',
  file: '文件',
  media: '带媒体',
  text: '文字消息',
  message: '消息',
  qzone: '发空间'
};

/** 从自然语言里猜要数什么（模型没填 event 时兜底）。 */
export function guessEvent(query) {
  const q = String(query || '');
  if (/拍|戳/.test(q)) return 'poke';
  // 「发说说」里也有「说」字，必须排在 /说|聊/ 前面，否则会被数成消息
  if (/空间|说说/.test(q)) return 'qzone';
  if (/图|照片|截图/.test(q)) return 'image';
  if (/语音|发语音/.test(q)) return 'voice';
  if (/视频/.test(q)) return 'video';
  if (/转发/.test(q)) return 'forward';
  if (/表情|表情包/.test(q)) return 'sticker';
  if (/说|聊|消息|发言|话/.test(q)) return 'message';
  return 'message';
}

function guessDir(query) {
  const q = String(query || '');
  if (/被拍|拍我|拍了我|谁拍/.test(q)) return 'toMe';
  if (/我拍|拍了谁|我戳/.test(q)) return 'fromMe';
  return 'all';
}

// ───────────────────────────── 统计

function tallyOne(msgs, opt) {
  const byWho = new Map();
  const byHour = new Map();
  const byPair = new Map();
  const samples = [];
  let total = 0;

  for (const m of msgs) {
    const ts = Number(m?.ts) || Number(m?.time) || 0;
    if (!ts || ts < opt.from || ts > opt.to) continue;

    const kind = kindOf(m);
    if (opt.event === 'message') {
      // 「消息」= 一切进过群的条目，含拍一拍与媒体占位
    } else if (kind !== opt.event) {
      continue;
    }

    if (kind === 'poke' && opt.direction && opt.direction !== 'all') {
      if (pokeDir(m) !== opt.direction) continue;
    }

    total += 1;
    const who = m?.self === true ? '我' : str(m?.senderName, 20) || str(m?.senderId, 20) || '未知';
    byWho.set(who, (byWho.get(who) || 0) + 1);
    const h = new Date(ts).getHours();
    byHour.set(h, (byHour.get(h) || 0) + 1);
    if (kind === 'poke' && opt.direction === 'all') {
      const key = `${who} → ${pokeTarget(m) || '?'}`;
      byPair.set(key, (byPair.get(key) || 0) + 1);
    }
    if (samples.length < opt.sample) {
      const d = new Date(ts);
      samples.push({
        when: `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`,
        who,
        text: str(m?.text, 48)
      });
    }
  }

  return { total, byWho, byHour, byPair, samples };
}

function renderOne(label, opt, res, meta) {
  const kindLabel = EVENT_LABEL[opt.event] || opt.event;
  const dirLabel = opt.event === 'poke' && opt.direction === 'toMe' ? '·被拍'
    : opt.event === 'poke' && opt.direction === 'fromMe' ? '·我拍别人'
      : '';
  const head = `【统计】${label} ${opt.range.label}`;

  if (!meta.exists) {
    return `${head}\n${kindLabel}${dirLabel}：这个会话没有存档文件，查不到（不是 0，是没有数据）。`;
  }
  if (res.total === 0) {
    return `${head}\n${kindLabel}${dirLabel}：**0 次**。（存档覆盖这段日期，确实一次都没有 —— 可以照实说没有。）`;
  }

  const who = [...res.byWho.entries()].sort((a, b) => b[1] - a[1]);
  const whoLine = who.slice(0, opt.top).map(([k, v]) => `${k}×${v}`).join('、');
  const hour = [...res.byHour.entries()].sort((a, b) => a[0] - b[0]);
  const hourLine = hour.map(([h, v]) => `${h}点 ${v}`).join('、');
  const pair = [...res.byPair.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);

  const whoWord = opt.event === 'poke' ? '个人' : '人';
  const L = [`${head}`, `${kindLabel}${dirLabel}：**${res.total} 次**，涉及 ${who.length} ${whoWord}`];
  L.push(`· 按人：${whoLine}${who.length > opt.top ? ` …（共 ${who.length} ${whoWord}）` : ''}`);
  L.push(`· 时段：${hourLine}`);
  // 配对只在数拍一拍时才有意义；数「消息」时里面混着零星拍一拍，别拿来当结论
  if (opt.event === 'poke' && pair.length) {
    L.push(`· 配对：${pair.map(([k, v]) => `${k}×${v}`).join('、')}`);
  }
  if (res.samples.length) {
    L.push(`· 样例：${res.samples.map((s) => `${s.when} ${s.who}「${s.text}」`).join('；')}`);
  }
  L.push('（这是精确计数，可以直接说数字；不用再翻记忆碎片。）');
  return clip(L.join('\n'));
}

// ───────────────────────────── 工具

/** 2026-10-19 12:40 —— 流水起点这类"精确到分钟"的说法要用。 */
function timeKeyOf(ms) {
  const d = new Date(Number(ms));
  return `${dayKeyOf(ms)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 数「发空间」。
 *
 * 和数消息事件不是一回事：说说发在 QQ 空间，群里只留一句「发好了」，
 * 消息存档里数不出来。数据源是 qzone-post 写的 append-only 流水。
 */
function renderQzone(range, opt) {
  const posts = loadPostLog();
  const label = EVENT_LABEL.qzone;
  const head = `【统计】${label} ${range.label}`;

  if (posts === null) {
    return `${head}\n${label}：**查不到** —— 本机没有发说说的流水文件。`
      + '（可能是流水功能上线前发的，也可能是从没发过。别当成 0 说出去。）';
  }

  const first = logStart(posts);
  // 整段区间都在流水起点之前 → 一个字都没有，明确说查不到
  if (first && range.to < first) {
    return `${head}\n${label}：**查不到** —— 流水从 ${timeKeyOf(first)} 才开始记，`
      + `这个日期之前没有记录（不是 0）。`;
  }

  const hits = posts
    .filter((p) => {
      const ts = Number(p.ts) || 0;
      return ts >= range.from && ts <= range.to;
    })
    .sort((a, b) => a.ts - b.ts);

  // 部分覆盖：区间开头落在流水起点之前，只能说"这段之后是准的"
  const partial = first && range.from < first;

  if (!hits.length) {
    return `${head}\n${label}：**0 条**。`
      + (partial
        ? `（⚠️ 流水从 ${timeKeyOf(first)} 才开始记，这段日期之前查不到，所以不能断定是 0。）`
        : '（流水覆盖这段日期，确实一条都没发 —— 可以照实说没有。）');
  }

  const auto = hits.filter((p) => p.source === 'auto').length;
  const manual = hits.filter((p) => p.source === 'manual' || !p.source).length;
  const legacy = hits.length - auto - manual;   // 从空间回填的历史：分不清手动/自动
  const byHour = new Map();
  for (const p of hits) {
    const h = new Date(Number(p.ts)).getHours();
    byHour.set(h, (byHour.get(h) || 0) + 1);
  }
  const hourLine = [...byHour.entries()].sort((a, b) => a[0] - b[0])
    .map(([h, v]) => `${h}点 ${v}`).join('、');

  const srcBits = [
    manual ? `手动 ${manual}` : '',
    auto ? `自动 ${auto}` : '',
    legacy ? `历史 ${legacy}` : ''
  ].filter(Boolean).join(' · ');

  const L = [head];
  L.push(`${label}：**${hits.length} 条**（${srcBits}）`);
  L.push(`· 时段：${hourLine}`);

  const shown = opt.sample > 0 ? hits.slice(-opt.sample) : [];
  if (shown.length) {
    L.push(`· 明细：${shown.map((p) => {
      const d = new Date(Number(p.ts));
      const when = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      const srcTag = p.source === 'auto' ? '自动' : (p.source === 'backfill' ? '历史' : '手动');
      const tags = `${srcTag}·${Number(p.chars) || 0}字`
        + (Number(p.images) ? `·${Number(p.images)}图` : '');
      return `${when} ${tags}「${str(p.text, 40)}」`;
    }).join('；')}`);
  }

  const chats = [...new Set(hits.map((p) => String(p.chatKey || '')).filter(Boolean))];
  if (chats.length > 1) {
    const cnt = new Map();
    for (const p of hits) {
      const k = String(p.chatKey || '');
      if (k) cnt.set(k, (cnt.get(k) || 0) + 1);
    }
    L.push(`· 触发会话：${[...cnt.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join('、')}`);
  }

  L.push(partial
    ? `（⚠️ 流水从 ${timeKeyOf(first)} 才开始记，更早的可能还有没记上的。）`
    : '（这是完整流水，可以直接说数字；不用再翻记忆碎片。）');
  return clip(L.join('\n'));
}

function toolCount() {
  return {
    id: 'count',
    name: '按天统计：某天发生了多少次',
    description: '直接数聊天存档里的确切次数，按天统计。什么时候用：① 有人问「昨天被拍了多少次」「今天群里发了多少条」'
      + '「这周谁拍我最多」这类**要数字**的问题；② 想知道某个事件某天出现几次。'
      + '记忆检索（memory-recall）只能给碎片，数不出条数——问次数、排行、哪天最多时用这个，不要靠回忆猜。'
      + 'date 支持「今天/昨天/前天/最近7天/上周/本周/2026-10-18」；event **必填**：poke（拍一拍）/image/voice/video/'
      + 'forward/sticker/message/qzone（发 QQ 空间）；问「被拍」时 direction=toMe（不填会按问法自动判断）。'
      + '注意 qzone 数的不是群消息，是本机发说说的流水（全账号合计），能说出某天发了几条、手动还是自动。'
      + '返回精确数字 + 按人排行 + 时段分布，可以照实说。',
    category: 'memory',
    icon: '📊',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '日期。可用「昨天」「今天」「前天」「最近7天」「上周」「2026-10-18」。默认今天。' },
        dayFrom: { type: 'string', description: '起始日期 YYYY-MM-DD（要统计区间时用，配合 dayTo）。' },
        dayTo: { type: 'string', description: '结束日期 YYYY-MM-DD（含当天）。' },
        event: { type: 'string', enum: ['poke', 'image', 'voice', 'video', 'forward', 'sticker', 'message', 'qzone', 'auto'], description: '数什么。qzone = 发 QQ 空间的说说条数（「昨天发了几条空间」用这个）。默认 auto（按问法推断）。' },
        direction: { type: 'string', enum: ['toMe', 'fromMe', 'all', 'auto'], description: '拍一拍方向：toMe=我被拍、fromMe=我拍别人、all=全部（含群友互拍）。默认 auto。' },
        query: { type: 'string', description: '群友的原话（可选）。event/direction 没填时用它判断意图。' },
        chatKey: { type: 'string', description: '指定会话，如 group:416191610。默认当前会话。' },
        allChats: { type: 'boolean', description: 'true = 所有会话分别统计（「哪个群被拍最多」时用）。' },
        top: { type: 'number', description: '按人排行显示几个，默认 6。' }
      },
      required: ['event']
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string'
        ? (() => { try { return JSON.parse(args); } catch { return {}; } })()
        : (args || {});

      const s = cfg();
      const query = str(raw.query, 80);
      const now = Date.now();

      // 时间范围：区间优先，其次单日说法，最后默认今天
      let range = null;
      const fromRaw = str(raw.dayFrom, 10);
      const toRaw = str(raw.dayTo, 10);
      if (fromRaw || toRaw) {
        const a = resolveRange(fromRaw || toRaw, now);
        const b = resolveRange(toRaw || fromRaw, now);
        if (a && b) {
          range = {
            from: Math.min(a.from, b.from),
            to: Math.max(a.to, b.to),
            label: `${dayKeyOf(Math.min(a.from, b.from))} ~ ${dayKeyOf(Math.max(a.from, b.from))}`
          };
        }
      }
      if (!range) range = resolveRange(raw.date || '今天', now);
      if (!range) {
        return { content: `日期「${raw.date || ''}」没看懂。用「昨天」「今天」「最近7天」「2026-10-18」这类写法。` };
      }

      const eventRaw = str(raw.event, 20);
      const explicitEvent = ['poke', 'image', 'voice', 'video', 'forward', 'sticker', 'message', 'qzone'].includes(eventRaw);
      const event = explicitEvent ? eventRaw : guessEvent(query);
      // 没说数什么、也给不出原话时，默认「全部消息」会把「被拍了多少次」答成几百条。
      // 宁可多问一句，也不要给一个看着很像答案的错数字。
      if (!explicitEvent && !query) {
        return {
          content: '要数什么？（拍一拍 / 图片 / 语音 / 视频 / 合并转发 / 表情 / 全部消息）'
            + '另外告诉我日期，比如「昨天」。'
        };
      }

      const dirRaw = str(raw.direction, 10);
      let direction = ['toMe', 'fromMe', 'all'].includes(dirRaw) ? dirRaw : guessDir(query);
      if (event !== 'poke') direction = 'all';

      const opt = {
        from: range.from,
        to: range.to,
        range,
        event,
        direction: event === 'poke' ? direction : 'all',
        top: num(raw.top, s.top, 1, 20),
        sample: num(s.sample, 3, 0, 6)
      };

      // 发空间：数据源是 qzone-post 的流水（全账号），不是消息存档，
      // 所以不走下面的「按会话找 messages 文件」那条路。
      if (event === 'qzone') {
        return { content: renderQzone(range, { sample: opt.sample, top: opt.top }) };
      }

      const allChats = raw.allChats === true;
      const chatKey = str(raw.chatKey, 40) || str(ctx?.chatKey, 40) || '';

      const targets = allChats ? listChatKeys() : (chatKey ? [chatKey] : []);
      if (!targets.length) {
        return { content: '不知道是哪个会话，也没给 allChats，没法数。' };
      }

      const blocks = [];
      let sum = 0;
      for (const key of targets) {
        const file = msgFileOf(key);
        const msgs = loadMsgs(file);
        if (!msgs) {
          if (!allChats) blocks.push(renderOne(key, opt, { total: 0, byWho: new Map(), byHour: new Map(), byPair: new Map(), samples: [] }, { exists: false }));
          continue;
        }
        const res = tallyOne(msgs, opt);
        sum += res.total;
        if (allChats && res.total === 0) continue;
        blocks.push(renderOne(key, opt, res, { exists: true }));
      }

      if (allChats) {
        const head = `【统计】全部会话 ${range.label} · ${EVENT_LABEL[event] || event}`
          + `${event === 'poke' && direction === 'toMe' ? '·被拍' : ''}：合计 **${sum} 次**`;
        return { content: clip([head, ...blocks].join('\n\n')) };
      }

      return { content: clip(blocks.join('\n')) };
    }
  };
}

export function setup(api) {
  cfgFn = api?.config;
  log = api?.log ?? (() => {});
  warn = api?.warn ?? (() => {});
  api.registerTool(toolCount());
  log('事件统计已就绪：按天计数（拍一拍 / 图片 / 语音 / 消息…）');
}

export function available() {
  return true;
}
