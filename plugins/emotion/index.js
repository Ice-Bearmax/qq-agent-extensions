/**
 * 情感系统（emotion）—— 确定性型插件 v1.0.0（P0：纯规则版）
 *
 * 设计文档：仓库根目录 `情感系统-方案-20261023.md`
 *
 * ── 它解决什么 ──
 * 项目里已有「关系」（affinity：0~1000 分、五档称号）和「怒气」（poke-rage：被拍烦了会骂），
 * 但**没有"此刻心情"这个慢变量**：昨天被人夸完、今天被骂两句，语气一模一样；
 * 除了怒气，情绪从不进提示词，模型不知道自己"今天过得怎么样"。
 *
 * 本插件补的就是这一层：
 *   L1 心境 mood      0~100，基线 70，半衰期 180 分钟 —— 会起伏，也会自己回稳
 *   L2 情绪 emotions  七维（开心/烦躁/心疼/得意/倦怠/好奇/低落），半衰期 90 分钟
 *   L3 关系           不新建，留给 affinity（本插件不读、不写它）
 *
 * ── P0 只做规则通道（零 token）──
 * 只吃**结构性信号**（谁在说话、被拍了几下、几点、有没有人接话），
 * 不做关键词情绪硬猜 —— 参考项目自己就否掉了这条路，关键词只该做模型通道熔断时的兜底，
 * 而 P0 压根不跑模型。模型判定（after-response + 闸门 + 熔断）是 P1。
 *
 * ── 注入怎么走 ──
 * provider `prompt.runtime-note` 同步返回一段文本，由内核 src/prompt.js 在
 * 【未读信息】**之后**、【当前时间】**之前** 渲染进**用户消息**。
 *   · 不进系统提示：这段每轮都在变，系统提示放动态段等于每轮重付，还会让字节布局抖动
 *     拉低前缀缓存命中率（prompt.js:260 那条注释记的就是这个教训）。
 *   · 不走锚点前缀：锚点是【记忆】+【已读信息】，插在它们前面会让 provider 从 token 0 全 miss。
 *
 * ── 遵守的硬约束（skill-reference.md §14）──
 *  - 钩子里不发消息、不发网络请求、不重试（只做本地读档 + 计算 + 落盘）
 *  - 发消息只走 ctx.sender 的队列；本插件根本不发消息
 *  - available() 同步返回，绝不返回 Promise
 *  - 配置在执行时用 settings() 读，不在 setup 时快照
 *  - deactivate / dispose 清掉定时器与缓存
 *  - 任何异常一律放行：情绪层坏掉绝不能让回复发不出去
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { settleOutcome, ensureOutcomeMeta } from './lib/outcome.js';

// ───────────────────────────── 常量 ─────────────────────────────

const DAY = 86400000;
const TIMELINE_KEEP = 120;          // 比参考项目（40）长：这里是多群共用一份心情
const NOTE_TTL_MS = 30 * 60 * 1000; // 注入快照的有效期，防"拿上一轮的旧心情当现在"
const BUSY_WINDOW_MS = 60 * 60 * 1000;
const BUSY_MIN_ROUNDS = 20;         // 一小时内被触发多少轮算"长时段高频"
const POKE_WINDOW_MS = 10 * 60 * 1000;
const SPAM_WINDOW_MS = 60 * 1000;
const SPAM_MIN_MSGS = 5;

/**
 * 主动开口的联动参数（2026-10-24）
 *
 * 心情影响"想不想开口"，但只做**乘数**，不做否决：
 * 系数夹在 0.4~1.6 —— 心情再好也不可能把门槛放大 3 倍（会变刷屏），
 * 心情再差也留着 4 成概率（夹到 0 就成了"心情低 → 永不开 → 群里更冷 → 更孤"的死锁）。
 */
const GATE_MIN_FACTOR = 0.4;
const GATE_MAX_FACTOR = 1.6;

/**
 * 自己说完话多久没人接，算"那句话落空了"。
 *
 * 2026-11-03 起这条只被 `proactive.weight`（挑群加权）用；真正的落空结算
 * 走 `lib/outcome.js`，其阈值由设置 `ignoreMin`（默认 20 分钟）决定。
 * 两处刻意同口径：挑群时说"上次没人接"，结算时也得是同一段时间。
 */
const QUIET_SELF_MS = 20 * 60 * 1000;

/** 单轮变化上限：防止一轮里多条规则叠加把数值打穿（也防止模型/规则抖动） */
const CAP_MOOD = 4;
const CAP_EMO_UP = 12;
const CAP_EMO_DOWN = 6;

/**
 * 回应质量白名单（2026-11-03，P1 灰度，默认关）。
 * 极小、极克制：只有明确致谢/夸奖的词才算，且必须紧跟在自己发言之后。
 * ⚠️ 刻意不写「好」「可以」这类中性别词 —— 它们在日常对话里出现频率太高，
 *    会把"任何回话"都判成夸奖（正是项目否掉的那条路）。
 */
const PRAISE_RE = /(谢谢|谢了|感谢|多谢|厉害|真准|靠谱|牛啊|牛批|太强了|有道理|说得好|学到了)/;
/** 追问：必须是问句（问号/吗/呢）**且 @了我** —— 光有问号可能是问别人。 */
const ASK_RE = /[？?]|吗[。！!]?$|呢[。！!]?$/;

/**
 * 「新东西」的冷却窗口（2026-11-04）。
 * 群里发图极频繁（2026-11-04 实测：942 条消息里 157 条带图，16.7%），
 * 不冷却会把好奇顶满。30 分钟与 `noteCooldownMin` 同量级，也接近 curious 半衰期的 1/3。
 */
const NOVELTY_WINDOW_MS = 30 * 60 * 1000;
/**
 * 「新面孔」每天最多记几次。
 * 首次上线 / 换存档时 `meta.knownUsers` 是空的，不设上限会把当天出现的所有人
 * 一次性算成"新人"，好奇直接冲到 30+。3 次/天足够表达"群里来了生人"。
 */
const NEWFACE_DAILY_MAX = 3;
/** `meta.knownUsers` 的容量上限（只增不删的底账，防无限增长） */
const KNOWN_USERS_MAX = 500;

export const EMOTION_KEYS = ['happy', 'annoyed', 'tender', 'proud', 'tired', 'curious', 'down'];

export const EMOTION_LABEL = {
  happy: '开心', annoyed: '烦躁', tender: '心疼',
  proud: '得意', tired: '倦怠', curious: '好奇', down: '低落'
};

/** 每根情绪在高/中档的说法（低档不显示，免得"有一点点开心"这种废话占 token） */
const EMOTION_WORD = {
  happy: { high: '挺开心的', mid: '心情不错' },
  annoyed: { high: '烦得厉害', mid: '有点烦' },
  tender: { high: '心里软得厉害', mid: '有点心疼' },
  proud: { high: '挺得意', mid: '有点小得意' },
  tired: { high: '困得不行', mid: '有点倦' },
  curious: { high: '挺好奇', mid: '有点好奇' },
  down: { high: '提不起劲', mid: '有点低落' }
};

/**
 * 行为暗示：情绪不能只影响"自称"，还得真影响"怎么说"。
 * 每条都克制 —— 只调语气与篇幅，绝不改"该不该回答"（那是 contextTier 的活）。
 */
const BEHAVIOR_HINT = {
  happy: '说话可以松一点，愿意接梗就接，不用端着。',
  annoyed: '句子短一点，别开玩笑，先把话说完。',
  tender: '语气软一点，少玩梗，多问一句。',
  proud: '别太谦虚，也不用自夸过头。',
  tired: '少绕弯子，能一句说完就一句。',
  curious: '想问就追一句，别憋着。',
  down: '话少一点，不用硬撑热闹。'
};

/**
 * 「轻档情绪」的语气指令（2026-11-14，方案 A）。
 *
 * 和 `BEHAVIOR_HINT` 是一对，区别只有一处：
 *   · BEHAVIOR_HINT —— 情绪过主导门槛（≥20）时用，**前面会带上情绪名**（"有点烦。"）
 *   · TONE_HINT     —— 情绪在轻档（8~20）时用，**不报情绪名**，只给语气取向
 *
 * 为什么要有轻档（而不是把门槛从 20 调下来）：真实存档重放 26.6 小时里，
 * 8~20 这段占了 9.1 小时（34%），这段时间系统一个字都不说；今天 03~11 整整
 * 9 小时沉默里，8~20 就占了 5.3 小时。但"降门槛"会把"差一点"也说成有情绪，
 * 是硬演。正确做法是学 Kaiacord / aura：**情绪只影响怎么说，不影响说什么**——
 * 不过线就不自称，只把语气调过去。
 *
 * 措辞刻意比 BEHAVIOR_HINT 更短、更轻（轻档是弱信号，不能比强信号还用力），
 * 且**一个情绪标签词都不出现**（不说"烦/累/低落"），避免变成变相的报情绪。
 */
const TONE_HINT = {
  happy: '聊起来松一点。',
  annoyed: '句子短一点，别开玩笑。',
  tender: '语气软一点。',
  proud: '不用太谦虚。',
  tired: '话说短一点。',
  curious: '想问就追一句。',
  down: '不用硬撑热闹。'
};

export const DEFAULTS = {
  enabled: false,            // 与 poke-rage 一致：先关着上线，确认分布后再开
  baseline: 70,              // 没情绪时回落到多少
  floor: 20,                 // 最低能掉到多少（2026-11-03：0 → 20，见下）
  moodHalfLifeMin: 180,      // 心境半衰期
  emotionHalfLifeMin: 90,    // 情绪半衰期
  injectMode: 'full',        // off / moodOnly / full
  changeThreshold: 6,        // 心情变化多少才值得换一句新话
  noteCooldownMin: 45,       // 两次换话最小间隔
  groups: '',                // 生效群白名单，空 = 全部
  ownerUids: '',             // 主人 QQ 号（留空 = 这条规则不生效），见 resolveOwnerSpeaking
  proactiveInfluence: 1,     // 心情对「主动开话题」的影响程度，0 = 完全不影响（回到旧行为）
  pokePain: 1,               // 「被拍」的疼度倍数，0 = 完全不疼（见 computeRuleDelta 的 poke 段）
  // ── 结果侧（2026-11-03 新增，见 lib/outcome.js 与《心情系统-重设计方案-20261103.md》）──
  outcomeEnabled: true,      // 结果侧结算总开关（关掉 = 回到仅输入侧，即旧行为）
  ignoreMin: 20,             // 自己发言后多久没人理算「落空」（分钟）
  ignoreRepeatBoost: 2,      // 连续落空几次后 down 权重加倍
  ignoredAffinityPenalty: 1, // 落空时扣「刚才在场那个人」多少关系分（0 = 不扣，主人/陌生人自动跳过）
  praiseEnabled: false,      // 被道谢/被肯定（默认关，先只记账观察）
  askEnabled: false,         // 被追问（默认关，先只记账观察）
  // 好奇的另外两个入口（2026-11-04，P1 剩余项）。默认**开**：
  // 这不是灰度实验，是修「curious 只有衰减没有增长」的死维 —— 关掉它就回到永远 0。
  noveltyEnabled: true,      // 新图片/视频/文件/链接 + 从没见过的 senderId
  behaviorGated: true,       // 心情影响「单轮条数上限」（tired/down 高时收紧为 1 条）
  verbose: false
};

/**
 * QQ 号合法形态：5~15 位纯数字（QQ 号从 10000 起发）。
 * 与 owner-identity 同口径 —— 名字、群名片、`#消息id`、`self` 都进不来。
 */
const QQ_NUMBER = /^\d{5,15}$/;

// ───────────────────────────── 模块级状态 ─────────────────────────────

let api = null;
let cfg = () => ({});
let log = () => {};
let warn = () => {};

let state = null;       // 见 newState()
let loaded = false;
let dirty = false;
let flushTimer = null;
let stateFile = '';

/** 本轮算好的注入文本，按会话暂存给 provider 同步读（provider 不能 await）。 */
const notes = new Map();

/** 外部推力（emotion.nudge）的冷却表：来源 → 上次推动时间。进程重启即清空。 */
const nudgeSeen = new Map();

// ───────────────────────────── 小工具 ─────────────────────────────

/**
 * 数值夹取。
 * ⚠️ 项目坑：`Number(0) || 默认值` 会把用户填的 0 吃成默认值（0 是 falsy）。
 * 所以凡是"0 是合法值"的项，一律走 numOr()，不用 `||`。
 */
export function clamp(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

export function numOr(raw, fallback, lo = -Infinity, hi = Infinity) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, v));
}

function zeros() {
  const out = {};
  for (const k of EMOTION_KEYS) out[k] = 0;
  return out;
}

/** recent 里最后一条自己发言的下标（没有则 -1）。回应质量判定要用它定位窗口起点。 */
export function findLastSelfIndex(recent) {
  for (let i = (recent?.length || 0) - 1; i >= 0; i -= 1) {
    if (recent[i]?.self) return i;
  }
  return -1;
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function dayKey(ts) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** 当前读配置（不缓存，执行时现读）。 */
function settings() {
  const raw = (typeof cfg === 'function' ? cfg() : null) || {};
  const s = { ...DEFAULTS, ...raw };
  s.enabled = s.enabled === true;   // 只有显式 true 才算开（配置回写是字符串时也不误开）
  s.baseline = numOr(s.baseline, DEFAULTS.baseline, 0, 100);
  s.floor = numOr(s.floor, DEFAULTS.floor, 0, 100);
  if (s.floor > s.baseline) s.floor = s.baseline;  // 下限高于基线会让心境永远掉不下来
  s.moodHalfLifeMin = numOr(s.moodHalfLifeMin, DEFAULTS.moodHalfLifeMin, 10, 10080);
  s.emotionHalfLifeMin = numOr(s.emotionHalfLifeMin, DEFAULTS.emotionHalfLifeMin, 5, 10080);
  s.changeThreshold = numOr(s.changeThreshold, DEFAULTS.changeThreshold, 1, 100);
  s.noteCooldownMin = numOr(s.noteCooldownMin, DEFAULTS.noteCooldownMin, 0, 10080);
  s.injectMode = ['off', 'moodOnly', 'full'].includes(String(s.injectMode))
    ? String(s.injectMode) : DEFAULTS.injectMode;
  s.groups = String(s.groups ?? '').trim();
  s.ownerUids = normalizeOwnerUids(s.ownerUids).join(',');
  s.proactiveInfluence = numOr(s.proactiveInfluence, DEFAULTS.proactiveInfluence, 0, 1);
  s.pokePain = numOr(s.pokePain, DEFAULTS.pokePain, 0, 3);
  // ── 结果侧 ──
  s.outcomeEnabled = s.outcomeEnabled !== false;   // 只有显式 false 才算关
  s.ignoreMin = numOr(s.ignoreMin, DEFAULTS.ignoreMin, 1, 1440);
  s.ignoreRepeatBoost = numOr(s.ignoreRepeatBoost, DEFAULTS.ignoreRepeatBoost, 1, 10);
  s.ignoredAffinityPenalty = numOr(s.ignoredAffinityPenalty, DEFAULTS.ignoredAffinityPenalty, 0, 10);
  s.praiseEnabled = s.praiseEnabled === true;
  s.askEnabled = s.askEnabled === true;
  s.noveltyEnabled = s.noveltyEnabled !== false;   // 只有显式 false 才算关
  s.behaviorGated = s.behaviorGated !== false;
  s.verbose = s.verbose === true;
  return s;
}

/**
 * 归一化主人号码：只留合法 QQ 号，去重，保持录入顺序。
 * 顺序稳定是为了让"注入文本"的字节布局别抖动（虽然这段不进缓存前缀，但一致性能省排查）。
 */
export function normalizeOwnerUids(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，;；、\s]+/);
  const out = [];
  for (const item of list) {
    const id = String(item ?? '').trim();
    if (QQ_NUMBER.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 这批消息里"是不是主人在跟机器人说话" —— 用自己的号码名单判定（纯函数）。
 *
 * 口径刻意与 owner-identity 的默认 scope=caller 对齐，避免装了那个插件之后行为抖一下：
 *   私聊：对方就是主人 → 算（私聊里他说的每句话本来都是对机器人说的）
 *   群聊：主人 **@你** 才算 → 主人在旁边闲聊时心情不该涨（那会变成"主人一说话就兴奋"）
 *
 * ⚠️ 群里"引用你"判不出来：存档里的 reply 只有 `{sender, text}`（展示用的名字），
 *    没有 senderId，拿不到"被引用的是谁"。硬猜会把"引用别人的话"算成点名，
 *    所以这里只认 atMe（内核入站时按 @ 段的 QQ 号算好的，可靠）。
 */
export function isOwnerSpeakingByUids({ triggerEntries = [], kind = 'group', ownerUids = [] } = {}) {
  const ids = normalizeOwnerUids(ownerUids);
  if (!ids.length) return false;
  for (const m of (Array.isArray(triggerEntries) ? triggerEntries : [])) {
    if (!m || m.self) continue;                       // 机器人自己发的永远不算
    if (!ids.includes(String(m.senderId ?? '').trim())) continue;
    if (kind === 'private') return true;
    if (m.atMe === true) return true;
  }
  return false;
}

/**
 * 这一轮"主人在说话"由谁判定。
 *
 * 为什么要有两条来源（2026-10-24）：
 *   `message.owner-check` 是**软依赖**，提供者是 owner-identity。那个插件被卸载后
 *   能力悄悄消失，本插件原本直接读 `r?.ownerMode` → 恒为 false，
 *   "主人在说话"这条规则就这么**静默失效**了将近一个月（不报错、日志里也看不出来）。
 *   现在的口径：
 *     ① 能力在场 → 以它为准（它有自己的 scope/人设配置，也拿得到 selfId，比这里准）
 *     ② 能力不在 → 退回本插件设置里的 `ownerUids`（自己就能判，不再看别人脸色）
 *     ③ 两个都没有 → 这条规则不生效，其它规则照常（绝不因此报错或拦注入）
 *
 * @returns {{ speaking:boolean, source:'capability'|'setting'|'off' }}
 */
function resolveOwnerSpeaking(ctx, s, kind) {
  const triggerEntries = Array.isArray(ctx?.triggerEntries) ? ctx.triggerEntries : [];
  try {
    const r = typeof api?.capability === 'function'
      ? api.capability('message.owner-check', { triggerEntries, kind })
      : undefined;
    // 只有"真的返回了对象"才算能力在场：provider 缺席时约定返回 undefined
    if (r && typeof r === 'object') return { speaking: Boolean(r.ownerMode), source: 'capability' };
  } catch { /* 能力坏了就退回自己的名单，绝不让它影响心情计算 */ }
  const ids = normalizeOwnerUids(s?.ownerUids);
  if (!ids.length) return { speaking: false, source: 'off' };
  return { speaking: isOwnerSpeakingByUids({ triggerEntries, kind, ownerUids: ids }), source: 'setting' };
}

/**
 * 这条规则此刻靠什么判定（面板与查询工具用：纯读配置 + 能力清单）。
 * 之所以要显式告诉人：软依赖失效的坏处就是**看不出来**。
 */
export function ownerRuleInfo(s = DEFAULTS) {
  const ids = normalizeOwnerUids(s?.ownerUids);
  let byCapability = false;
  try {
    byCapability = typeof api?.hasCapability === 'function' ? api.hasCapability('message.owner-check') : false;
  } catch { byCapability = false; }
  const source = byCapability ? 'capability' : (ids.length ? 'setting' : 'off');
  return { source, ids: ids.length };
}

/** 白名单：只有群聊受 groups 约束；私聊一律放行（那是主/好友直接对话）。 */
export function allowChat(s, chatKey) {
  const key = String(chatKey || '');
  if (!key) return false;
  if (key.startsWith('private:')) return true;
  const list = String(s?.groups ?? '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
  if (!list.length) return true;
  const id = key.replace(/^group:/, '');
  return list.includes(id) || list.includes(key);
}

// ───────────────────────────── 状态 ─────────────────────────────

export function newState(now = Date.now()) {
  return {
    version: 1,
    mood: 70,
    updatedAt: now,
    emotions: zeros(),
    lastNote: { text: '', ts: 0, moodAt: 70, emoAt: zeros(), reason: '', level: '' },
    timeline: [],
    meta: { day: dayKey(now), triggers: [], ruleSeen: {}, selfId: '', knownUsers: {}, newfaceDay: '', newfaceCount: 0 }
  };
}

/** 把磁盘上的任意 JSON 收成合法状态（存档损坏/字段缺失时不能让插件崩）。 */
export function normalizeState(raw, now = Date.now()) {
  const st = newState(now);
  if (!raw || typeof raw !== 'object') return st;
  st.mood = clamp(numOr(raw.mood, 70), 0, 100);
  st.updatedAt = numOr(raw.updatedAt, now, 0, Number.MAX_SAFE_INTEGER) || now;
  const emo = raw.emotions && typeof raw.emotions === 'object' ? raw.emotions : {};
  for (const k of EMOTION_KEYS) st.emotions[k] = clamp(numOr(emo[k], 0), 0, 100);
  if (raw.lastNote && typeof raw.lastNote === 'object') {
    st.lastNote = {
      text: String(raw.lastNote.text ?? ''),
      ts: numOr(raw.lastNote.ts, 0),
      moodAt: clamp(numOr(raw.lastNote.moodAt, st.mood), 0, 100),
      emoAt: { ...zeros(), ...(raw.lastNote.emoAt && typeof raw.lastNote.emoAt === 'object' ? raw.lastNote.emoAt : {}) },
      reason: String(raw.lastNote.reason ?? ''),
      // ⚠️ level 必须**显式保留**（2026-11-14，与 outcome/knownUsers 同一个坑）：
      //    这个函数是"重建 lastNote"，只列它认识的字段。漏掉 level 的后果是
      //    每次重启读盘都把档位清空 → `shouldRenewNote` 的档位判据全线失效
      //    （写盘一次、重启一次丢一次）。老存档没这个字段 → 空串，判据按"无法判断"处理。
      level: ['dominant', 'tone', 'mood'].includes(String(raw.lastNote.level))
        ? String(raw.lastNote.level) : ''
    };
  }
  st.timeline = Array.isArray(raw.timeline)
    ? raw.timeline.filter((x) => x && typeof x === 'object').slice(-TIMELINE_KEEP)
    : [];
  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  st.meta = {
    day: String(meta.day || dayKey(now)),
    triggers: Array.isArray(meta.triggers) ? meta.triggers.filter((x) => Number.isFinite(Number(x))).slice(-400) : [],
    ruleSeen: (meta.ruleSeen && typeof meta.ruleSeen === 'object') ? meta.ruleSeen : {},
    selfId: String(meta.selfId || '')
  };
  // ⚠️ 结果侧账本必须**显式保留**（2026-11-03）。
  //    这个函数是"重建 meta"，只列它认识的字段 —— 漏掉 outcome 的后果不是"少个字段"，
  //    而是每次重启读盘都把「已结算」账本清空 → 同一条自我发言被**重复结算**（心情被反复扣）。
  //    实跑端到端时才暴露出来（单测直接构造 state 不走这条路，看不出来）。
  if (meta.outcome && typeof meta.outcome === 'object') {
    const seen = (meta.outcome.seen && typeof meta.outcome.seen === 'object') ? meta.outcome.seen : {};
    st.meta.outcome = {
      seen,
      consecutive: numOr(meta.outcome.consecutive, 0, 0, 9999),
      lastAt: numOr(meta.outcome.lastAt, 0),
      last: String(meta.outcome.last || '')
    };
  }
  // ⚠️ 新面孔底账同样**必须显式保留**（2026-11-04，同 outcome 的坑）：
  //    漏掉 knownUsers → 每次重启所有人变回"没见过" → 每启动一次就把好奇顶一轮。
  //    只收合法 QQ 号，避免脏数据（昵称、'self'）占额度。
  if (meta.knownUsers && typeof meta.knownUsers === 'object') {
    const known = {};
    for (const [k, v] of Object.entries(meta.knownUsers)) {
      if (/^\d{5,15}$/.test(String(k))) known[k] = numOr(v, 0);
    }
    st.meta.knownUsers = known;
  }
  if (meta.newfaceDay) st.meta.newfaceDay = String(meta.newfaceDay);
  if (meta.newfaceCount !== undefined) st.meta.newfaceCount = numOr(meta.newfaceCount, 0, 0, 9999);
  return st;
}

function dataFilePath() {
  if (stateFile) return stateFile;
  // 与 affinity.json 同目录：真实数据目录由 QQ_AGENT_DATA_DIR 决定
  // （打包版 = 安装根 data/；不设就会落到 cwd，脚本里读会读到别处 —— 项目坑 2）
  const dir = process.env.QQ_AGENT_DATA_DIR || path.resolve(process.cwd(), 'data');
  stateFile = path.join(dir, 'emotion.json');
  return stateFile;
}

async function ensureLoaded() {
  if (loaded) return state;
  loaded = true;
  try {
    const raw = await fs.readFile(dataFilePath(), 'utf8');
    state = normalizeState(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    state = newState();
  }
  return state;
}

function markDirty() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush().catch(() => {});
  }, 2000);
  if (typeof flushTimer?.unref === 'function') flushTimer.unref();
}

async function flush() {
  if (!dirty || !state) return;
  dirty = false;
  const file = dataFilePath();
  const tmp = `${file}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await fs.rename(tmp, file);   // 原子替换：半截 JSON 会让下次启动直接回落默认值
  } catch (error) {
    dirty = true;
    warn('心情状态写盘失败：%s', error?.message ?? error);
  }
}

// ───────────────────────────── 衰减（惰性）─────────────────────────────

/**
 * 把状态按"距上次更新过了多久"向基线/0 回落到 now。
 *
 * 为什么惰性算而不跑定时器：机器人可能重启、休眠、关机，定时器会漏跑；
 * 惰性算只依赖 (now - updatedAt)，任何时候读都是对的（poke-rage 的 tick 也是这个路子）。
 *
 * 半衰期语义：过 1 个半衰期，偏离量剩一半。
 * @returns {{ dtMin:number, dMood:number }}
 */
export function decayTo(st, now, s) {
  const last = Number(st?.updatedAt) || now;
  const dtMin = Math.max(0, (now - last) / 60000);
  if (dtMin <= 0) return { dtMin: 0, dMood: 0 };

  const before = Number(st.mood);
  const kMood = Math.pow(0.5, dtMin / Math.max(1, s.moodHalfLifeMin));
  st.mood = clamp(s.baseline + (before - s.baseline) * kMood, s.floor, 100);

  const kEmo = Math.pow(0.5, dtMin / Math.max(1, s.emotionHalfLifeMin));
  for (const k of EMOTION_KEYS) {
    const v = Number(st.emotions?.[k]) || 0;
    const next = v * kEmo;
    st.emotions[k] = next < 0.05 ? 0 : clamp(next, 0, 100);
  }
  st.updatedAt = now;
  return { dtMin, dMood: st.mood - before };
}

// ───────────────────────────── 规则通道 ─────────────────────────────

/**
 * 数「被拍我」：只认 isPoke 且时间在窗口内的。
 *
 * 口径**逐字照抄** poke-rage：拍一拍事件的文本形如 `[拍一拍] 某某 拍了拍我`，
 * 区分"拍我"和"拍别人"只能靠结尾那个"我"。两边口径必须一致，
 * 否则会出现"poke-rage 觉得被拍了 12 下、emotion 觉得只拍了 3 下"这种自相矛盾。
 */
export function isPokeMe(entry) {
  const text = typeof entry === 'string' ? entry : String(entry?.text ?? '');
  return /^\[拍一拍\].*拍了拍\s*我\s*$/.test(text.trim());
}

/**
 * 计算这一轮的规则增量（纯函数，不碰磁盘、不改入参）。
 *
 * @param {object} p
 * @param {Array} p.triggerEntries 本轮触发批
 * @param {string} p.kind 'group' | 'private'
 * @param {Array} p.recent store.recent 拿到的消息（时间正序）
 * @param {boolean} p.ownerSpeaking 这一轮主人在说话（能力 message.owner-check 优先，其次本插件 ownerUids，见 resolveOwnerSpeaking）
 * @param {object} p.meta 状态的 meta（只读，用于去重指纹）
 * @param {number} p.now
 * @param {object} p.s 已归一化的配置
 * @returns {{ dMood:number, dEmo:object, reasons:Array<{code:string,text:string,fp:string}>, clamped:boolean }}
 */
export function computeRuleDelta({ triggerEntries = [], kind = 'group', recent = [], ownerSpeaking = false, meta = {}, now = Date.now(), s = DEFAULTS } = {}) {
  const seen = (meta && meta.ruleSeen) || {};
  const dEmo = zeros();
  const reasons = [];
  let dMood = 0;

  const bump = (code, text, fp, dm, de) => {
    const key = String(fp || '');
    if (key && seen[key]) return;     // 同一件事只记一次
    if (reasons.some((r) => r.code === code)) return;  // 同一类事一轮只记一次
    reasons.push({ code, text, fp: key });
    dMood += Number(dm) || 0;
    for (const k of Object.keys(de || {})) {
      if (dEmo[k] === undefined) continue;
      dEmo[k] += Number(de[k]) || 0;
    }
  };

  const entries = (Array.isArray(triggerEntries) ? triggerEntries : []).filter((m) => m && !m.self);

  // 1) 被点名：@我 / 私聊
  // ⚠️ 不判"引用了我"：存档里的 reply 只有 `{sender, text}`（展示用名字），没有 senderId，
  //    拿不到"被引用的是谁"；用文本硬猜会把"引用别人的话"也算成点名（出过抢话事故）。
  //    只认 atMe —— 它是内核入站时按 @ 段里的 QQ 号算出来的，可靠。
  const atMe = entries.some((m) => m.atMe === true) || kind === 'private';
  if (atMe) {
    // fp 留空：这类信号本来就是"每轮最多一次"，不需要跨轮去重。
    // 给一个每轮都不同的 fp 只会把 ruleSeen 撑爆（400 条上限会被高频群顶掉）。
    bump('at', kind === 'private' ? '有人私聊找你' : '有人在群里点了你的名', '',
      2, { happy: 4, proud: 2 });
  }

  // 2) 主人在说话（来源见 resolveOwnerSpeaking：优先能力，其次本插件 ownerUids；
  //    两条都只认 QQ 号，绝不按昵称猜 —— 名字会撞、会改，还有全角空格昵称）
  if (ownerSpeaking) {
    bump('owner', '主人在跟你说话', '', 2, { happy: 3, tender: 3 });
  }

  // 3) 被拍：只数窗口内的「拍我」
  //
  // 2026-10-24 下调（用户：拍一拍的损失系数太高）。实测 24 小时里被拍 51 次，
  // 心境累计 -147（全部负向的 96%），烦躁被顶到 70 并持续注入"烦得厉害" ——
  // 一次拍 = 一次被点名 ×1.5 的代价，而拍恰恰是最高频的互动。
  //
  // 现在分两档，理由跟 poke-rage 一致：真正让人烦的是"连着戳"，
  // 单拍一下更像打个招呼，疼一下就该过去。
  //   · 单拍/两拍：平静扣分（-1 心境、烦躁 +n），并**每 10 分钟只记一次账**
  //     —— "隔一会儿戳一下"这种钝刀子不会每一下都留下伤口；
  //   · 连拍（窗口内 ≥3 下）：按原来的一档算（-3 心境、烦躁 +2n），且不受上面的
  //     冷却限制 —— 真被围拍时该烦就得烦。
  // `pokePain`（0~3）是总倍数，填 0 = 被拍完全不疼（排查"是不是被拍搞丧的"用）。
  const pokes = [];
  for (const m of (Array.isArray(recent) ? recent : [])) {
    if (!m || m.self || !m.isPoke) continue;
    const ts = Number(m.ts);
    if (!Number.isFinite(ts) || ts < now - POKE_WINDOW_MS || ts > now) continue;
    if (!isPokeMe(m)) continue;
    if (seen[`poke:${m.id}`]) continue;
    pokes.push(m);
  }
  if (pokes.length) {
    const n = pokes.length;
    const pain = clamp(numOr(s?.pokePain, DEFAULTS.pokePain, 0, 3), 0, 3);
    const heavy = n >= 3;
    // 幅度不在这里 min：单轮封顶统一由下面的"单轮封顶"负责，
    // 这样 clamped 标记只有一处来源（排查时不用猜是哪层截的）。
    const dMood = (heavy ? -3 : -1) * pain;
    const dAnnoyed = (heavy ? 2 * n : n) * pain;
    // 冷却键按 10 分钟桶、不分群：一份心情是所有群共用的，9 个群同时被拍
    // 不该变成 9 次记账（与 settleQuietSelf 同一个理由）。
    const bucket = Math.floor(now / POKE_WINDOW_MS);
    bump('poke', heavy ? `被连着拍了 ${n} 下` : '被拍了一下',
      heavy ? (pokes.map((m) => `poke:${m.id}`).join('|') || `poke:${now}`) : `pokeS:${bucket}`,
      dMood, { annoyed: dAnnoyed });
  }

  // 4) 刷屏：同一人 60 秒内 ≥5 条
  const byUser = new Map();
  for (const m of (Array.isArray(recent) ? recent : [])) {
    if (!m || m.self || m.isPoke) continue;
    const ts = Number(m.ts);
    if (!Number.isFinite(ts) || ts > now || ts < now - SPAM_WINDOW_MS) continue;
    const id = String(m.senderId || m.senderName || '');
    if (!id) continue;
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id).push(ts);
  }
  for (const [userId, arr] of byUser) {
    if (arr.length < SPAM_MIN_MSGS) continue;
    const bucket = Math.floor(now / SPAM_WINDOW_MS);
    bump('spam', '有人在刷屏', `spam:${userId}:${bucket}`, -1, { annoyed: 3 });
    break;   // 一轮只记一次刷屏
  }

  // 5) 冷场（cold）—— 2026-11-03 移除
  //
  // 旧判据是「自己上一次说完话，隔 ≥25 分钟才有人接 → tired +4 / curious −3」。
  // 它有两个致命问题（详见《心情系统-重设计方案-20261103.md》§1）：
  //   ① 要等 recent 里出现"自己发言的**下一条**真人消息"才结算，而主动开口恰好
  //      发生在**没人说话**的时段 —— 那一刻 recent 末尾就是自己，永远凑不出"下一条"，
  //      这条规则在主动场景下**从不触发**（只靠 settleQuietSelf 那条补丁兜底）。
  //   ② 没有 `down`，只有 `tired`："心累"和"失落"是两种感受，主人要的是后者。
  // 现在整件事交给结果侧（`lib/outcome.js`）：自己说完话之后窗口内有人接 → answered/
  // warm，没人接够久 → ignored（down + tired）。判据统一、三态齐全，此处不再重复记账。

  // 5.5) 回应质量（2026-11-03，P1 灰度项，**默认关**）
  //
  // 结果侧不能只有负向。这两条给"被接住"一个正反馈，但**刻意做得极窄**：
  //   · 必须紧跟在**自己的发言之后**（同窗口、盯着我），不做全局关键词扫描；
  //   · 白名单极小，且默认 `praiseEnabled/askEnabled=false`，先只记账观察分布。
  // 项目曾否掉"关键词情绪硬猜"这条路，所以口径宁窄不宽 —— 宁可漏，不可误判。
  if (s?.praiseEnabled || s?.askEnabled) {
    const selfIdx = findLastSelfIndex(recent);
    if (selfIdx >= 0) {
      const after = [];
      for (let i = selfIdx + 1; i < (recent?.length || 0); i += 1) {
        const m = recent[i];
        if (!m || m.self) continue;
        after.push(m);
        if (after.length >= 2) break;   // 只看紧跟的 2 条，再远就不是在说我
      }
      for (const m of after) {
        const text = String(m.text || '').trim();
        if (!text) continue;
        const fpBase = `qm:${m.id ?? m.mid ?? `${m.ts}`}`;
        if (s.praiseEnabled && PRAISE_RE.test(text) && !seen[fpBase]) {
          bump('praise', '刚才那句被夸了', fpBase, 1, { happy: 4, proud: 3 });
        }
        if (s.askEnabled && ASK_RE.test(text) && m.atMe === true && !seen[fpBase]) {
          bump('ask', '刚才那句被追问了', fpBase, 0, { curious: 6, happy: 2 });
        }
      }
    }
  }

  // 6) 深夜 02:00–06:00（每小时只记一次，否则高频群会把它堆满）
  const hour = new Date(now).getHours();
  if (hour >= 2 && hour < 6) {
    bump('night', '这会儿是深夜', `night:${dayKey(now)}:${hour}`, -1, { tired: 5 });
  }

  // 7) 长时段高频：一小时内被触发 ≥20 轮（每 30 分钟最多记一次）
  const trig = (Array.isArray(meta?.triggers) ? meta.triggers : []).map(Number).filter((x) => Number.isFinite(x) && x >= now - BUSY_WINDOW_MS);
  if (trig.length >= BUSY_MIN_ROUNDS) {
    bump('busy', '这一小时里一直被叫', `busy:${Math.floor(now / (30 * 60 * 1000))}`, -1, { tired: 6 });
  }

  // 8) 好奇的两个入口（2026-11-04，P1 剩余项）
  //
  // 背景：七维里 curious 是唯一「只有衰减、没有增长」的维 ——
  //   · 唯一的加分规则是 5.5 的「被追问」，而它默认关、界面上也没有开关；
  //   · 另一条是 see-screen 偷看完成后的 nudgeExternal，要开「即兴偷看」才跑。
  // 实测 2026-11-03 18:33 ~ 11-04 14:00 的 120 条 timeline 里，curious 增量 **0 次**。
  //
  // 口径跟 5.5 一样克制：**只认客观字段，不做关键词猜情绪**。
  //   · 新东西 —— 触发消息带图/视频/文件/链接（表情包 kind=face 不算，斗图不该算好奇）
  //   · 新面孔 —— 从没见过的 senderId 第一次说话（底账在 meta.knownUsers，见 processRound）
  if (s?.noveltyEnabled !== false) {
    const fresh = entries.find((m) => {
      const kinds = (m.media || []).map((x) => String(x?.kind || ''));
      if (kinds.some((k) => k === 'image' || k === 'video' || k === 'file' || k === 'record')) return true;
      return /https?:\/\//.test(String(m.text || ''));
    });
    if (fresh) {
      const bucket = Math.floor(now / NOVELTY_WINDOW_MS);
      bump('novelty', '看到点新东西', `novelty:${bucket}`, 0, { curious: 3 });
    }

    const known = (meta && meta.knownUsers && typeof meta.knownUsers === 'object') ? meta.knownUsers : {};
    const faces = [];
    for (const m of entries) {
      const id = String(m.senderId || '');
      if (!id || m.self || known[id]) continue;
      if (!faces.includes(id)) faces.push(id);
    }
    const today = dayKey(now);
    const used = meta?.newfaceDay === today ? (Number(meta.newfaceCount) || 0) : 0;
    if (faces.length && used < NEWFACE_DAILY_MAX) {
      // fp 留空：同轮由 bump 的 code 去重；跨轮由 meta.knownUsers 去重（下一轮就认识了）。
      // 给它一个"每人一次"的 fp 反而会把 ruleSeen 撑爆（同规则 1 的理由）。
      bump('newface', '群里来了个没见过的人', '', 0, { curious: 4 });
    }
  }

  // ── 单轮封顶 ──
  let clamped = false;
  if (Math.abs(dMood) > CAP_MOOD) { dMood = clamp(dMood, -CAP_MOOD, CAP_MOOD); clamped = true; }
  for (const k of EMOTION_KEYS) {
    const cap = dEmo[k] >= 0 ? CAP_EMO_UP : CAP_EMO_DOWN;
    if (Math.abs(dEmo[k]) > cap) { dEmo[k] = clamp(dEmo[k], -cap, cap); clamped = true; }
  }

  return { dMood, dEmo, reasons, clamped };
}

/** 把增量落到状态上，返回"真正变了多少"。 */
export function applyDelta(st, delta, s, now = Date.now()) {
  const beforeMood = Number(st.mood);
  const wantMood = beforeMood + (Number(delta?.dMood) || 0);
  st.mood = clamp(wantMood, s.floor, 100);
  const before = zeros();
  for (const k of EMOTION_KEYS) {
    before[k] = Number(st.emotions[k]) || 0;
    st.emotions[k] = clamp(before[k] + (Number(delta?.dEmo?.[k]) || 0), 0, 100);
  }
  st.updatedAt = now;
  const dEmo = {};
  for (const k of EMOTION_KEYS) dEmo[k] = round1(st.emotions[k] - before[k]);
  return { dMood: round1(st.mood - beforeMood), dEmo };
}

// ───────────────────────────── 文案 ─────────────────────────────

export function moodWord(value) {
  const v = Number(value) || 0;
  if (v >= 80) return '心情挺不错';
  if (v >= 62) return '心情不错';
  if (v >= 45) return '心情一般';
  if (v >= 25) return '有点低落';
  return '心里不太舒服';
}

/**
 * 「主导情绪」的门槛：某根情绪值 ≥ 它，才算"它此刻的主要感受"，才值得写进注入文案。
 *
 * 为什么抽成具名常量（2026-11-14）：这个 20 原来只是 `dominantEmotion()` 的默认参数，
 * 面板那边看不到、只能把 20 硬写在提示语里（`13-emotion.js` 第 143 行）——
 * 两处各写一份，改一处必然漂。现在后端随快照下发，面板照同一个数画阈值线。
 *
 * ⚠️ 别为了"让情绪出现得更频繁"去调小它。20 是"不硬演"的守门线：
 *    七根都要先过各自的门槛才有资格当主导，调小就等于把"平稳期"也说成有情绪。
 *    真要改，先看面板上这条线画在哪、再决定 —— 这就是它必须可见的原因。
 */
export const DOMINANT_MIN = 20;

/**
 * 「轻档」的门槛：某根情绪 ≥ 它（但 < DOMINANT_MIN），只给一句**不带情绪名**的
 * 语气指令，不自称"我有点 X"。取 8 是拿真实存档算出来的：
 *   8~20 这段覆盖 9.1 小时（26.6 小时样本的 34%），取 6 只多 1 小时、取 12 少 4 小时。
 * 与 `shouldRenewNote` 里"某根情绪变化 ≥8 才值得换话"用的是同一个尺度 ——
 * 8 以下的变化连换话都不值当，自然也不值当单独说一句。
 */
export const TONE_MIN = 8;

/** 找最显著的一根情绪（值最大且 ≥ 阈值）。 */
export function dominantEmotion(emotions, min = DOMINANT_MIN) {
  let best = null;
  let bestV = -1;
  for (const k of EMOTION_KEYS) {
    const raw = Number(emotions?.[k]) || 0;
    // 与面板显示同一精度（0.1）再比门槛，而不是拿原始值比、把四舍五入的值发下去。
    // 反例（2026-11-14 实测）：happy = 19.96 → 面板显示 20、小条正好顶到虚线，
    // 若按原始值判就是"没过线"，人眼看到的 20 和系统的判定对不上。
    // 轻档（toneEmotion）用同一精度，两边才不会在 19.96 处留下"谁都不认"的空洞。
    const v = Math.round(raw * 10) / 10;
    if (v < min) continue;
    if (v > bestV) { bestV = v; best = { key: k, value: raw }; }
  }
  return best;
}

/**
 * 找「轻档」那一根：值最大且落在 [TONE_MIN, DOMINANT_MIN) 区间内。
 *
 * 上限（< DOMINANT_MIN）很关键 —— 过线的那根由 `dominantEmotion` 负责（会说情绪名），
 * 这里只挑"还没过线、但已经不轻"的那根，避免同一根被两个档位同时认领。
 * 精度对齐 `dominantEmotion`：先用 0.1 精度判、再返回原值，保证面板上
 * 四舍五入显示成 20 的那根，不会在"轻档"里被判为未过线（反之亦然）。
 *
 * @returns {{key:string, value:number}|null}
 */
export function toneEmotion(emotions) {
  let best = null;
  for (const k of EMOTION_KEYS) {
    const raw = Number(emotions?.[k]) || 0;
    const v = Math.round(raw * 10) / 10;   // 与面板显示同一精度
    if (v < TONE_MIN || v >= DOMINANT_MIN) continue;
    if (!best || v > best.value) best = { key: k, value: raw };
  }
  return best;
}

/**
 * 当前该说哪一档：`'dominant'`（说情绪名+行为暗示）/ `'tone'`（只说语气）/ `'mood'`（只说心境）。
 *
 * 三处共用同一个判据（生成文案 / 快照下发 / 换话判断），避免三份口径各算各的：
 * 一旦各写一份，"档位变了但话没换"或"面板说轻档、文案说过线"就会悄悄出现。
 */
export function noteLevel(st, s) {
  if (s?.injectMode === 'moodOnly' || s?.injectMode === 'off') return 'mood';
  if (dominantEmotion(st?.emotions)) return 'dominant';
  if (toneEmotion(st?.emotions)) return 'tone';
  return 'mood';
}

/**
 * 生成注入文本。返回 null = 这轮不该说话（关掉 / 紧急轮让位）。
 *
 * 四档（前三档对应"情绪强度递减"）：
 *   full + 主导 —— 一句人话（"有点烦——被拍了一下"）+ 一句行为暗示
 *   full + 轻档 —— 只有一句**不带情绪名**的语气指令（8~20 才有，2026-11-14 方案 A）
 *   moodOnly    —— 一句"心情不错（78/100）"，最省
 *   无          —— 只说心境（"心情不错（68/100）"），不再写死"平稳"
 *
 * 紧急轮（severity=urgent）返回 null：有人在报故障，机器人不能带着
 * "我今天有点丧"去办事。这是双头仲裁里的一条，另一条是 P1 的怒气让位。
 */
export function buildNoteText(st, s, { severity = '', reason = '' } = {}) {
  if (s.injectMode === 'off') return null;
  if (String(severity) === 'urgent') return null;

  const mood = Math.round(Number(st.mood) || 0);
  const gateLine = behaviorGateLine(st, s);

  if (s.injectMode === 'moodOnly') {
    return `【此刻心情】${moodWord(mood)}（${mood}/100）。${gateLine}`;
  }

  const dom = dominantEmotion(st.emotions);
  // 没有哪根过主导门槛：只说心境，**别再写死"平稳"**（2026-11-14）。
  //
  // 原来这里恒发「心情平稳（68/100）」，而 moodWord 对同一个 68 说的是"心情不错"
  // （moodOnly 档走的就是 moodWord）。同一个数两种说法，用户看到的正是这个矛盾：
  // 68/100 明明落在"不错"档（62~80），却被告知"平稳"。
  // 「平稳」原本不在 moodWord 的任何一档里，等于这个词只在这一个分支凭空出现。
  // 现在统一交给 moodWord 定调 —— 数字是什么档，话就是什么档，一路只有一套口径。
  //
  // 2026-11-14 方案 A：这里再往下分一层 —— 没主导但**有轻档**时，把语气调过去。
  // 依据是 GitHub 六家的同一做法（aura/Kaiacord/KOS/OpenOrbit/alya-v3/emotional-memory）：
  // 情绪只影响 EXPRESSION 不影响内容；aura 原文「low mood → express this subtly,
  // **not directly**」，Kaiacord 注入的是"a bit down, tired but still engaged"
  // 这种不带数值的自然描述。所以轻档**只给语气、不给情绪名**，也不报数字。
  if (!dom) {
    const tone = toneEmotion(st.emotions);
    const toneLine = tone ? TONE_HINT[tone.key] : '';
    const tail = [toneLine, gateLine].filter(Boolean).join('');
    return `【此刻心情】${moodWord(mood)}（${mood}/100）。${tail ? `\n　${tail}` : ''}`;
  }

  // 与面板显示同一精度（0.1）再判高/中档：59.96 面板显示 60，若按原始值判
  // 就会说"有点开心"，而用户看到的是 60（本该"挺开心"）。与主导门槛同一处理。
  const shown = Math.round(dom.value * 10) / 10;
  const word = shown >= 60 ? EMOTION_WORD[dom.key].high : EMOTION_WORD[dom.key].mid;
  const why = String(reason || st.lastNote?.reason || '').trim();
  const head = why ? `${word}——${why}。` : `${word}。`;
  const hint = BEHAVIOR_HINT[dom.key] || '';
  const tail = [hint, gateLine].filter(Boolean).join('');
  return `【此刻心情】${head}${tail ? `\n　${tail}` : ''}`;
}

/**
 * 行为闸门（2026-11-03，兑现《拟人化差距分析》D6）：倦怠/低落明显时，
 * 在提示词层把"最多 2 条"收紧为"最多 1 条"。
 *
 * 只改注入的引导语，**不动发送逻辑**（send_message 想发几条还是几条），
 * 所以零风险：模型不遵守也只是回到原样，不会卡住发送。
 *
 * ⚠️ 效力说明（诚实记账）：系统提示里有一条固定的"普通对话默认 1 条、最多 2 条"
 *    （`src/prompt.js` toolProtocol，系统消息位）。本闸门走 `prompt.runtime-note`
 *    注入在**用户消息**靠后位置（recency 高、贴近）。
 *    措辞刻意写成 **1 条 ⊂ 2 条** 的"更严格的临时限制"（用「这轮」限定），
 *    不与系统规则构成矛盾 —— 模型遵循更严格的约束即可。
 *    若日后实测发现模型仍常发 2 条，再考虑把条数上限提升到系统提示层
 *    （需 orchestrator 侧把心情状态传进 collectSkillSections，改动更大）。
 *
 * ⚠️ 抽成独立函数是为了让 `shouldRenewNote` 也能看见它 —— 否则会出现
 *    "闸门文案生成了、却因为沿用上一句而永远发不出去"（见 shouldRenewNote 的注释）。
 * @returns {string} 带闸门时返回那句话，否则空串
 */
export function behaviorGateLine(st, s) {
  if (!s?.behaviorGated) return '';
  const gated = (Number(st?.emotions?.tired) || 0) >= 40 || (Number(st?.emotions?.down) || 0) >= 40;
  return gated ? GATE_LINE : '';
}
/** 闸门那句话。抽成常量：`behaviorGateLine` 生成它、`shouldRenewNote` 用 `GATE_MARK` 认它。 */
const GATE_LINE = '（这会儿没什么力气，这轮最多说 1 条就好）';
/** 判"上一句里有没有闸门"用的标记（GATE_LINE 的稳定子串）。 */
const GATE_MARK = '最多说 1 条';

/**
 * 要不要换一句新话。
 *
 * 参考项目的核心心得：同一句话每轮重复会变成背景音，把它的口气定死。
 * 所以只在"真的变了"（心情 ≥ 阈值 / 某根情绪 ≥ 8）或"隔了够久"（冷却到了）时才换；
 * 其余轮次沿用上一句（每轮用户消息是新的，但话不再翻新）。
 *
 * ⚠️ **闸门状态变化必须也是一条换话理由**（2026-11-03 补）：
 *   行为闸门（"最多说 1 条"）是嵌在这句话里的。第二、三条判据都是"数量差"——
 *   tired 从 39 涨到 41（差 2）不满足 ≥8，mood 没动、时间也没到 45 分钟，
 *   于是**沿用上一句（里面没有闸门）** → 闸门文案虽被生成、却永远发不出去。
 *   所以单独比对"当前该不该带闸门"，与"上一句里有没有闸门"，不一致就换。
 *   （这是实跑才发现的：单测里直接调 buildNoteText 看得到闸门，走 processRound 就没了。）
 */
export function shouldRenewNote(st, s, now = Date.now()) {
  const last = st.lastNote || {};
  if (!String(last.text || '').trim()) return true;
  if (Math.abs((Number(st.mood) || 0) - (Number(last.moodAt) || 0)) >= s.changeThreshold) return true;
  for (const k of EMOTION_KEYS) {
    if (Math.abs((Number(st.emotions?.[k]) || 0) - (Number(last.emoAt?.[k]) || 0)) >= 8) return true;
  }
  // 闸门开关状态与上一句不一致 → 必须换（否则闸门进不去 / 出不来）
  const wantGate = Boolean(behaviorGateLine(st, s));
  const hadGate = String(last.text || '').includes(GATE_MARK);
  if (wantGate !== hadGate) return true;
  // 档位变化也必须是换话理由（2026-11-14 方案 A，与上面闸门是同一类漏洞）：
  //   轻档（"聊起来松一点"）→ 主导档（"说话可以松一点"）之间文本会变，
  //   但 19 → 21 只差 2，够不到"某根变化 ≥8"，mood 也没动、冷却也没到 →
  //   会沿用上一句的**轻档文案**，主导档的新文案永远发不出去。
  //   记录档位比"猜文本"稳：不依赖具体措辞，改文案也不会失效。
  //   老存档没有 level 字段（升级前落的），那时无法判断，不强制换 —— 交给
  //   原有的三条判据在 45 分钟内收口，避免升级瞬间所有实例一起换话。
  if (last.level && noteLevel(st, s) !== String(last.level)) return true;
  const lastTs = Number(last.ts) || 0;
  if (now - lastTs >= s.noteCooldownMin * 60000) return true;
  return false;
}

// ───────────────────────── 主动开话题的联动（2026-10-24）─────────────────────────

/**
 * 心情 → 「要不要主动开口」的门槛系数（1 = 不影响）。
 *
 * 以前这条链路是断的：内核的 `threshold` 是个常量，心情 20 和心情 95 掷的是同一道门槛。
 * 现在用乘数把它接上 —— 乘数而不是绝对值，是为了让主人设的 `probability` 始终是唯一基准：
 * 心情只让它上下浮动，出问题把基准调回去就止血。
 *
 * 三项来源：
 *   · 心境：离基线越远影响越大（满幅 ±0.6）
 *   · 情绪：好奇推着开口，倦怠/烦躁/低落压着不开口（满幅 ±0.6 左右）
 *   · 低落（2026-11-03 新增）：`down` 单独再压一档 —— 它是"我做的事没结果"累积成的，
 *     比单纯的心境低更该表现成"不想再说"。但**仍不为 0**（下界 0.4 守住"不形成死锁"）。
 *
 * `proactiveInfluence`（0~1）是总权重，0 = 完全回到旧行为。
 * @returns {number} 0.4 ~ 1.6
 */
export function moodFactor(st, s) {
  const mood = Number(st?.mood) || 0;
  const base = numOr(s?.baseline, DEFAULTS.baseline, 0, 100);
  const e = st?.emotions || {};
  const n = (k) => Number(e[k]) || 0;
  const moodTerm = 0.6 * (mood - base) / 50;
  const emoTerm = 0.15 * (n('curious') - n('tired') - n('annoyed') - n('down')) / 50;
  // down 额外压项：0~100 映射到 0 ~ -0.25（满幅时再压 25%）
  const downTerm = -0.25 * (n('down') / 100);
  const raw = clamp(1 + moodTerm + emoTerm + downTerm, GATE_MIN_FACTOR, GATE_MAX_FACTOR);
  const influence = clamp(numOr(s?.proactiveInfluence, DEFAULTS.proactiveInfluence, 0, 1), 0, 1);
  return Math.round((1 + (raw - 1) * influence) * 100) / 100;
}

/** 衰减到此刻的副本（不动真实状态）—— provider 是同步的，不能等写盘。 */
function decayedCopy(st, s, now) {
  const copy = normalizeState(structuredClone(st), now);
  decayTo(copy, now, s);
  return copy;
}

/**
 * 结算「自己说完话之后的结局」—— 结果侧的唯一入口（2026-11-03 重写）。
 *
 * 历史：这个函数原名 `settleQuietSelf`，只判"自己说完话一直没人接"（落空），
 * 且是 `cold` 规则的兜底补丁。现在扩成**三态**（落空/被接/接得热），
 * 全部逻辑在 `lib/outcome.js`，这里只做接线：读数、传 apply/penalize、写盘标记。
 *
 * 为什么还留这个函数名：`proactive.gate` 的返回契约里有 `settled` 字段、
 * 自检与决策日志都吃它；改名会牵一发动全身。对外语义不变，只是内容更丰富。
 *
 * @returns {{chatKey:string, idleMs:number, dMood:number, text:string, outcome?:string}|null}
 */
export function settleQuietSelf(st, s, store, now = Date.now()) {
  if (s?.outcomeEnabled === false) return null;   // 只有显式 false 才算关（缺字段=按默认开）
  if (!st || !store || typeof store.listChats !== 'function') return null;
  // 先衰减再扣：否则扣的是"上次更新时"的旧值，隔了几小时会扣错位置
  // （原 settleQuietSelf 就是这么做的，重写时不能丢）
  decayTo(st, now, s);
  const r = settleOutcome(st, {
    store,
    now,
    s,
    apply: applyDelta,
    penalize: penalizeAffinity
  });
  if (!r || !r.text) return null;   // stale / passive / 还在等 → 没情绪变化，不上报
  markDirty();
  return { chatKey: r.chatKey, idleMs: now - r.ts, dMood: r.dMood, text: r.text, outcome: r.outcome };
}

/**
 * 落空时扣「刚才在场那个人」一点关系分（主人/陌生人在 affinity 侧自动跳过）。
 *
 * 走能力而不是直接改 affinity.json：affinity 在内存里维护 db 并定时 flush，
 * 外部写盘会被下一次 flush 覆盖（"分扣了，一会儿又涨回去"）。能力不在就当没扣。
 * 任何异常一律吞掉 —— 关系分扣不动绝不能让心情计算崩。
 */
function penalizeAffinity(chatKey, userId, delta, reason) {
  try {
    if (typeof api?.capability !== 'function') return;
    api.capability('affinity.penalize', { chatKey, userId, delta, reason });
  } catch { /* 关系分是软依赖，扣不动就算了 */ }
}

/**
 * 主动唤醒时，按此刻的主导情绪给一句**动机**，而不是一句鼓励。
 *
 * 跟 BEHAVIOR_HINT 的分工：那个管"怎么说"（语气、篇幅），这个管"为什么现在想说"。
 * 以前内核给的是一句写死的话，把任务定义成「抛个话题或安静结束」，跟心情无关 ——
 * 心情注进去了也影响不了这个决定。
 */
export function proactiveIntentText(st, dom) {
  const key = String(dom?.key || '');
  const v = Number(dom?.value) || 0;
  if (key === 'curious' && v >= 30) {
    return '群里安静了一阵子。你有点好奇他们刚才聊的那件事后来怎么样了，可以顺着问一句；不想问就安静待着。';
  }
  if ((key === 'tender' || key === 'down') && v >= 30) {
    return '群里安静了一阵子。刚才说话的那几个人你还有点惦记，想关心一句也行；不想说就安静待着。';
  }
  if ((key === 'happy' || key === 'proud') && v >= 30) {
    return '群里安静了一阵子。你现在心情不错，起个轻松的话头、或者接个梗都行；不想说也可以。';
  }
  if (key === 'tired' && v >= 35) {
    return '群里安静了一阵子。你有点倦，这会儿不太想开口 —— 不说完全没问题；真要说就一句短的。';
  }
  if (key === 'annoyed' && v >= 35) {
    return '群里安静了一阵子。你还带着点烦躁，不太想主动搭话；不开口也行。';
  }
  // ⚠️ 这句必须与 src/orchestrator.js 的 DEFAULT_PROACTIVE_INTENT 逐字一致：
  //    两处说法不同的话，"心情平静时"和"插件没装时"行为会悄悄分叉。
  return '群里已经安静了一会儿。你可以主动抛一个自然的话题（像随口说的，不要像播报），也可以判断没必要说话就安静结束。';
}

/**
 * 心情低落时「主动找人说话」的那句动机（2026-10-24）。
 *
 * 与上面那句的分工：那句是"群里冷场了，要不要起个话题"，这句是"我现在想找个人说两句"。
 * 共用一个 provider（`proactive.intent`），靠 `cause` 区分 —— 这样内核不需要认识
 * "倾诉"这个词，插件关掉时它自然回到默认那句。
 *
 * ⚠️ **这里只给一句动机，不给话术**（2026-10-24 用户要求：功能靠机制实现，不硬写进提示词）。
 * 曾经写过"别说『在吗』""两三句，说完就停""别问他问题来讨关心" —— 那些是把行为
 * 硬编码在提示词里：模型照着演，遇到不适用的场景（比如对方正等着他说话）反而更假。
 * 现在：
 *   · 说什么、说多少、要不要说 —— 模型自己判断（它已经能看到这一刻的心情与记忆）；
 *   · 跟谁说 —— 会话本身就是那个人的私聊，不必再点名；
 *   · "什么时候允许开口"全在代码里（心情落差、频控、好友与熟人范围，见 proactive-vent.js）。
 *
 * 参数保留只为兼容调用方：人名不再出现在提示词里，避免"被指定的倾诉对象"这种机械感。
 */
export function ventIntentText() {
  // 与 src/orchestrator.js 的 VENT_INTENT_DEFAULT 逐字一致
  return '你想找个人说说话。';
}

// ───────────────────────────── 一轮处理 ─────────────────────────────

/**
 * 一轮的全部计算（纯逻辑，便于自检穷举）。
 * 返回落盘所需的一切，但不自己写盘 —— 写盘由调用方决定。
 */
export function processRound({ st, s, triggerEntries = [], kind = 'group', recent = [], ownerSpeaking = false, now = Date.now() }) {
  decayTo(st, now, s);

  const meta = st.meta || (st.meta = { day: dayKey(now), triggers: [], ruleSeen: {}, selfId: '', knownUsers: {}, newfaceDay: '', newfaceCount: 0 });
  // 跨天清理：指纹只留当天 + 需要跨轮的（poke/cold 依赖消息 id，天然不会重复）
  // pokeS 是「10 分钟一桶」的被拍冷却键，桶号随时间单调递增，跨天必失效，留着只会占额度。
  if (meta.day !== dayKey(now)) {
    meta.day = dayKey(now);
    for (const key of Object.keys(meta.ruleSeen || {})) {
      if (/^(night|busy|spam|pokeS):/.test(key)) delete meta.ruleSeen[key];
    }
  }

  const delta = computeRuleDelta({ triggerEntries, kind, recent, ownerSpeaking, meta, now, s });
  const actual = applyDelta(st, delta, s, now);

  // 指纹落库（只留最近 400 个，防无限增长）
  for (const r of delta.reasons) {
    if (!r.fp) continue;
    for (const fp of String(r.fp).split('|')) {
      if (fp) meta.ruleSeen[fp] = now;
    }
  }
  const fps = Object.entries(meta.ruleSeen || {});
  if (fps.length > 400) {
    fps.sort((a, b) => Number(b[1]) - Number(a[1]));
    meta.ruleSeen = Object.fromEntries(fps.slice(0, 200));
  }

  // 新面孔底账（2026-11-04）：本轮出现的真人 senderId 记为"认识"。
  // ⚠️ 必须被 normalizeState 显式保留 —— 那个函数是"重建 meta"，漏一行就是
  //    每次重启全员变回新面孔（§214 的坑，同 meta.outcome）。
  const known = (meta.knownUsers && typeof meta.knownUsers === 'object')
    ? meta.knownUsers : (meta.knownUsers = {});
  for (const m of triggerEntries) {
    const id = String(m?.senderId || '');
    if (id && !m.self) known[id] = now;
  }
  const knownKeys = Object.keys(known);
  if (knownKeys.length > KNOWN_USERS_MAX) {
    knownKeys.sort((a, b) => Number(known[b] || 0) - Number(known[a] || 0));
    meta.knownUsers = Object.fromEntries(
      knownKeys.slice(0, Math.floor(KNOWN_USERS_MAX / 2)).map((k) => [k, known[k]])
    );
  }
  // 新面孔日计数（上限见 computeRuleDelta 的 8.2）
  if (delta.reasons.some((r) => r.code === 'newface')) {
    const today = dayKey(now);
    if (meta.newfaceDay !== today) { meta.newfaceDay = today; meta.newfaceCount = 0; }
    meta.newfaceCount = (Number(meta.newfaceCount) || 0) + 1;
  }

  // 触发时间记进滑动窗口（用于"长时段高频"）
  meta.triggers = (Array.isArray(meta.triggers) ? meta.triggers : [])
    .map(Number).filter((x) => Number.isFinite(x) && x >= now - BUSY_WINDOW_MS);
  meta.triggers.push(now);

  // 时间线：只记真有过波动的
  const changed = Math.abs(actual.dMood) >= 0.5 || EMOTION_KEYS.some((k) => Math.abs(actual.dEmo[k]) >= 1);
  let entry = null;
  if (changed) {
    entry = {
      ts: now,
      src: 'rule',
      mood: round1(st.mood),
      dMood: actual.dMood,
      dEmo: Object.fromEntries(Object.entries(actual.dEmo).filter(([, v]) => Math.abs(v) >= 1)),
      reason: delta.reasons.map((r) => r.text).join('；'),
      clamped: Boolean(delta.clamped)
    };
    st.timeline.push(entry);
    if (st.timeline.length > TIMELINE_KEEP) st.timeline = st.timeline.slice(-TIMELINE_KEEP);
  }

  // 注入文本：该换才换，不换就沿用上一句
  let note = null;
  if (s.injectMode !== 'off') {
    const reason = changed ? delta.reasons.map((r) => r.text).join('；') : (st.lastNote?.reason || '');
    if (shouldRenewNote(st, s, now)) {
      const text = buildNoteText(st, s, { reason });
      if (text) {
        // 换话时连元数据一起刷新。文本可能与上一句一样（心情平稳期），
        // 那也没关系 —— "一次变化只说一次"约束的是**文本别翻新**，不是不许更新时间戳。
        st.lastNote = {
          text,
          ts: now,
          moodAt: round1(st.mood),
          emoAt: Object.fromEntries(EMOTION_KEYS.map((k) => [k, round1(st.emotions[k])])),
          reason,
          level: noteLevel(st, s)   // 记档位：下次据此判"该不该换一句话"（见 shouldRenewNote）
        };
        note = { text, at: now };
      }
    } else if (String(st.lastNote?.text || '').trim()) {
      note = { text: st.lastNote.text, at: now };   // 沿用上一句（不翻新）
    }
  }

  return { delta, actual, changed, entry, note, reasons: delta.reasons };
}

/**
 * 外部注入桥：让看屏技能（see-screen）把"偷看到主人在做什么"喂进情绪系统。
 *
 * 抬高指定情绪维度（默认 curious 好奇）+ 记一笔 lastNote.reason（"为什么好奇"的由头）。
 * buildNoteText() 生成注入文本时会带上这个 reason，于是鲸鲸下句话就是
 * "有点好奇——看到主人在写代码" 这种有来由的好奇，而不是凭空好奇。
 *
 * 安全约束（与内部 applyDelta/processRound 完全一致，绝不另立一套）：
 *   · 情绪插件没启用 → 直接 no-op，不读不写、不花 token；
 *   · 先 decayTo(now) 惰性衰减到当前时刻再叠加，避免"跨半衰期堆叠"导致数值虚高；
 *   · 通过 markDirty() 走统一的 2s 防抖 + 原子落盘，不自己写文件；
 *   · 全程 try/catch，任何异常都当没发生（看屏偷看失败绝不能影响情绪系统）。
 *
 * @param {{emotion?:string, amount?:number, reason?:string, moodDelta?:number, now?:number}} p
 * @returns {{ok:boolean, emotion?:string, value?:number, reason?:string}|null} null = 没生效（未启用/维度非法/异常）
 */
export async function nudgeExternal({ emotion = 'curious', amount = 6, reason = '', moodDelta = 0, now = Date.now() } = {}) {
  try {
    const s = settings();
    if (!s || !s.enabled) return null;
    if (!EMOTION_KEYS.includes(emotion)) return null;
    await ensureLoaded();
    if (!state) return null;

    // 先衰减到当前时刻，再叠加（与 processRound 的 衰减→应用 顺序一致）
    decayTo(state, now, s);
    const delta = { dMood: Number(moodDelta) || 0, dEmo: { [emotion]: Number(amount) || 0 } };
    applyDelta(state, delta, s, now);

    // 记"为什么好奇"的由头（截断到 200 字，避免占位过长）
    const why = String(reason || '').trim().slice(0, 200);
    if (why) {
      state.lastNote = {
        ...(state.lastNote || {}),
        reason: why,
        ts: now,
        moodAt: round1(Number(state.mood) || 0),
        emoAt: Object.fromEntries(EMOTION_KEYS.map((k) => [k, round1(Number(state.emotions?.[k]) || 0)])),
      };
    }
    markDirty();
    return { ok: true, emotion, value: round1(Number(state.emotions?.[emotion]) || 0), reason: why };
  } catch (error) {
    try { warn('[emotion] 外部注入失败（已忽略）：%s', error?.message ?? error); } catch { /* 连日志都打不出就算了 */ }
    return null;
  }
}

/**
 * 只读快照：给看屏技能判断"现在该不该偷看"。不修改任何状态、不落盘。
 *
 * 两个判据正好对应主人的要求：
 *   · curious —— 好奇情绪很高时，去偷看一眼满足好奇（喂回 curious 形成闭环）；
 *   · lastTriggerTs —— "长时间没人理她"的近似：情绪触发时间戳里最大的那个，
 *     距现在越久说明越久没人跟鲸鲸互动，此时偷看最不打扰。
 *
 * @returns {{enabled:boolean, mood?:number, emotions?:object, curious?:number, dominant?:{key:string,value:number}|null, lastTriggerTs?:number}}
 */
export function peekSnapshot() {
  try {
    const s = settings();
    if (!s || !s.enabled || !state) return { enabled: false };
    const triggers = Array.isArray(state.meta?.triggers)
      ? state.meta.triggers.map(Number).filter((x) => Number.isFinite(x))
      : [];
    const lastTriggerTs = triggers.length ? Math.max(...triggers) : 0;
    const dom = dominantEmotion(state.emotions);
    return {
      enabled: true,
      mood: round1(Number(state.mood) || 0),
      emotions: { ...state.emotions },
      curious: round1(Number(state.emotions?.curious) || 0),
      dominant: dom ? { key: dom.key, value: round1(dom.value) } : null,
      lastTriggerTs,
    };
  } catch {
    return { enabled: false };
  }
}

// ───────────────────────────── 生命周期 ─────────────────────────────

export function setup(skillApi) {
  api = skillApi;
  cfg = typeof skillApi?.config === 'function' ? skillApi.config : () => ({});
  log = typeof skillApi?.log === 'function' ? skillApi.log : () => {};
  warn = typeof skillApi?.warn === 'function' ? skillApi.warn : () => {};

  // ── 工具：心情查询 ──
  // 只在"有人问心情"时被调用，不进每轮提示词。
  skillApi.registerTool({
    id: 'check',
    name: '心情查询',
    description:
      '查询机器人此刻的心情（0~100 的心境值、七根情绪强度、最近一次情绪变化的原因和时间）。'
      + '当有人问「你现在心情怎么样」「你开心吗」「你怎么了」「今天过得如何」时使用。'
      + '数据由系统随聊天自动累积，你无法凭空知道，必须调用本工具。',
    category: 'query',
    icon: '🌊',
    parameters: { type: 'object', properties: {} },
    async execute() {
      try {
        const s = settings();
        await ensureLoaded();
        const st = state || newState();
        const now = Date.now();
        // 查询时先按当前时间回落到"此刻"，否则报出去的是上一轮结束时的旧值
        const snapshot = normalizeState(structuredClone(st), now);
        decayTo(snapshot, now, s);
        const mood = Math.round(snapshot.mood);
        const emo = EMOTION_KEYS
          .map((k) => ({ k, v: round1(snapshot.emotions[k]) }))
          .filter((x) => x.v >= 2)
          .sort((a, b) => b.v - a.v)
          .map((x) => `${EMOTION_LABEL[x.k]} ${Math.round(x.v)}`);

        const lines = [`此刻心境：${mood}/100（${moodWord(mood)}）`];
        if (emo.length) lines.push(`情绪：${emo.join('、')}`);
        else lines.push('情绪：都散了，挺平静');
        const last = snapshot.lastNote?.reason;
        const lastTs = Number(snapshot.timeline.at(-1)?.ts || snapshot.lastNote?.ts || 0);
        if (last) lines.push(`最近一次波动：${last}（${fmtAgo(now, lastTs)}）`);
        lines.push(`今天已经波动 ${snapshot.timeline.filter((x) => dayKey(Number(x.ts) || 0) === dayKey(now)).length} 次`);
        // 主人判定来源：这条规则靠"看不见的软依赖"，失效时不报错，只能靠这里说清楚
        const owner = ownerRuleInfo(s);
        lines.push(owner.source === 'capability'
          ? '主人判定：由「主人识别」插件提供'
          : owner.source === 'setting'
            ? `主人判定：按设置的 ${owner.ids} 个主人号码（私聊，或群里 @ 你）`
            : '主人判定：没配主人号码，这条规则不生效（其它规则照常）');
        return { content: lines.join('\n') };
      } catch (error) {
        return { content: `查心情时出错了：${error?.message ?? error}`, isError: true };
      }
    }
  });

  // ⚠️ 这里不打 settings().enabled 的值：setup 发生在配置注入之前（loader 先 setup
  //    再合并 Skill 配置），打出来容易让人以为"配置没生效"。启用状态在钩子里现读。
  log('情感系统已装载（P0 规则版：只吃结构信号，不跑模型）');
}

export function available() {
  return { ok: true };
}

export async function activate() {
  await ensureLoaded();
  // 结果侧状态在旧存档里不存在，activate 时补一次，
  // 免得第一次结算才发现 meta.outcome 缺失（虽然 settleOutcome 会自补，但这里更早）
  try { ensureOutcomeMeta(state); } catch { /* 补不出来也不影响心情 */ }
}

export async function deactivate() {
  notes.clear();
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  await flush();
}

export function dispose() {
  notes.clear();
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  api = null;
  loaded = false;
  state = null;
  stateFile = '';
}

// ───────────────────────────── 钩子 ─────────────────────────────

export const hooks = {
  /**
   * 组装提示词之前：算这一轮的心情，把注入文本暂存给 provider 同步读。
   *
   * 为什么不在 provider 里直接算：provider 必须同步返回（内核是同步渲染），
   * 而这里要读 store、读存档、算衰减 —— 异步的都放钩子，provider 只负责交出一句话。
   */
  async 'before-context'(ctx = {}) {
    try {
      const s = settings();
      const chatKey = String(ctx.chatKey || '');
      notes.delete(chatKey);   // 先清：异常时不会拿上一轮的旧心情当现在

      if (!s.enabled) return;
      if (!chatKey || !allowChat(s, chatKey)) return;

      const now = Date.now();
      await ensureLoaded();
      const st = state;

      const kind = String(ctx.kind || (chatKey.startsWith('private:') ? 'private' : 'group'));
      const recent = typeof ctx.store?.recent === 'function' ? ctx.store.recent(chatKey, { limit: 200 }) : [];

      // 主人是否在说话：优先问 owner-identity 的能力，能力不在就用本插件自己的 ownerUids
      // （以前只读能力，插件被卸载后这条规则静默失效了 —— 见 resolveOwnerSpeaking 注释）
      const owner = resolveOwnerSpeaking(ctx, s, kind);
      const ownerSpeaking = owner.speaking;

      const out = processRound({
        st, s, triggerEntries: ctx.triggerEntries || [], kind, recent, ownerSpeaking, now
      });

      if (out.note?.text) notes.set(chatKey, out.note);
      if (out.changed || out.note) markDirty();

      if (s.verbose) {
        if (out.changed) {
          log('[%s] 心情 %s（%+d）· %s · 主人口径=%s', chatKey, round1(st.mood), Math.round(out.actual.dMood),
            out.reasons.map((r) => r.text).join('；') || '无明显原因', owner.source);
        } else {
          log('[%s] 心情 %s（本轮无变化）', chatKey, round1(st.mood));
        }
      }
    } catch (error) {
      // 任何异常都放行：宁可没有心情，也不能让回复发不出去
      warn('心情计算失败（已放行）：%s', error?.message ?? error);
    }
  }
};

// ───────────────────────────── 注入通道 ─────────────────────────────

/**
 * 对外声明：本轮想在用户消息里说一句话。
 *
 * 内核在 buildUserPrompt 里同步调用，位置固定在【未读信息】之后、【当前时间】之前。
 * context 里除 skillContext 外，prompt.js 会额外塞一个 `severity`（这一轮的性质），
 * 供"紧急轮让位"使用 —— 插件自己算不到 severity（它是内核在钩子之后才判的）。
 */
export const providers = {
  'prompt.runtime-note'(context = {}) {
    try {
      const s = settings();
      if (!s.enabled) return null;
      if (String(context.severity || '') === 'urgent') return null;

      const chatKey = String(context.chatKey || '');
      const hit = notes.get(chatKey);
      if (!hit || !String(hit.text || '').trim()) return null;
      if (Date.now() - Number(hit.at || 0) > NOTE_TTL_MS) return null;

      return { id: 'emotion-note', title: '', content: hit.text, priority: 45 };
    } catch {
      return null;   // 注入失败就当没有心情，绝不影响整轮
    }
  },

  /**
   * 主动开话题的**门槛系数**（内核每次检查调一次）。
   *
   * 会把「上次那句话没人接」顺手结算掉 —— 内核每十几分钟检查一次，
   * 这个调用点天然就是节拍器，不必再为它单开一个定时器。
   * 关掉插件时内核拿不到提供者，系数退回 1，行为与从前完全一致。
   */
  /**
   * 情绪推力（2026-11-23）：外部信号（如"碰到她喜欢/讨厌的东西"）给情绪一点推动。
   *
   * 边界（主人定的）：**只影响语气与篇幅，不改「该不该回话」** —— 所以这里只动
   * mood/emotions，不碰任何发言门槛。同理不加"当场炸毛"的发消息能力。
   *
   * 三重保险，防止外部信号把情绪推爆：
   *   · 单次幅度夹在 ±5；
   *   · 同一来源 30 分钟冷却（一轮群聊里反复提「猫」不该把好奇顶满）；
   *   · 先按衰减算到"此刻"再叠加，避免拿几小时前的旧值当基线。
   */
  'emotion.nudge': (args = {}) => {
    try {
      const s = settings();
      if (!s.enabled) return { ok: false, reason: 'disabled' };
      if (!state) return { ok: false, reason: 'not-loaded' };
      const key = String(args.key || '');
      if (!EMOTION_KEYS.includes(key)) return { ok: false, reason: 'bad-key' };
      const delta = Math.max(-5, Math.min(5, Number(args.delta) || 0));
      if (!delta) return { ok: false, reason: 'no-op' };
      const now = Date.now();
      const src = String(args.reason || key);
      const last = Number(nudgeSeen.get(src) || 0);
      if (now - last < 30 * 60000) return { ok: false, reason: 'cooldown' };
      nudgeSeen.set(src, now);
      decayTo(state, now, s);            // 先把情绪算到"此刻"，再叠加
      // 心情方向跟着情绪正负走：烦躁/倦怠/低落是负向的，不能让"越烦心情越好"。
      // （2026-11-23 自检抓到：annoyed+3 一度被算成 dMood +2，看起来像受虐狂。）
      const NEGATIVE = { annoyed: 1, down: 1, tired: 1 };
      const mag = Math.abs(delta);
      const dMood = NEGATIVE[key]
        ? -Math.min(3, Math.max(1, Math.round(mag / 2)))
        : Math.min(2, Math.max(1, Math.round(mag / 2)));
      const applied = applyDelta(state, { dMood, dEmo: { [key]: delta } }, s, now);
      markDirty();
      return { ok: true, key, ...applied };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  },

  'proactive.gate'(context = {}) {
    try {
      const s = settings();
      if (!s.enabled) return null;
      if (!state) return null;      // 还没 activate（ensureLoaded 之后才有状态）

      const now = Date.now();
      // preview=true 只算不算 ——— 设置页轮询「当前门槛」时用。
      // 结算是有副作用的（扣心情 + 写指纹），不能每 60 秒被看一眼就扣一次。
      const settled = context?.preview ? null : settleQuietSelf(state, s, context?.store, now);
      const snap = decayedCopy(state, s, now);
      if (settled) markDirty();

      return {
        mood: round1(snap.mood),
        word: moodWord(snap.mood),
        factor: moodFactor(snap, s),
        settled,
        // 系数怎么来的，写进决策记录 —— 否则"门槛 0.13"看着像随手改的
        // 这一段属于业务判定依据（orchestrator 的 moodBasis 会原样写进主动开口
        // 决策审计/日志），不是页面渲染：留在后端，前端不重算、也不翻译。
        basis: `心情 ${Math.round(snap.mood)}／基线 ${Math.round(s.baseline)}`
      };
    } catch (error) {
      // 拿不到心情就当没影响：宁可主动开口按旧规则跑，也不能让它整个停摆
      warn('主动开口取心情失败（按无影响处理）：%s', error?.message ?? error);
      return null;
    }
  },

  /**
   * 心情低落时「想找人说话」的动机（2026-10-24，独立通道）。
   *
   * 与 `proactive.gate` 的分工：那个回答"要不要在群里开口"（心情差 → 系数小 → 少开口），
   * 这个回答"是不是想找个人单独说两句"。两件事方向相反，所以**不能合并成一个数** ——
   * 把低落端的系数抬高，会连带让它在冷群里硬起话题，那比沉默更难看。
   *
   * 只读心境与基线的落差，不看七维情绪：`down` 高但心境还稳（刚被夸完又有点累）
   * 不该触发私聊。频控（多久一次、每天几次）与找谁都在内核，这里只回答"想不想"。
   */
  'proactive.vent'(context = {}) {
    try {
      const s = settings();
      if (!s.enabled) return null;
      if (!state) return null;
      const influence = clamp(numOr(s.proactiveInfluence, DEFAULTS.proactiveInfluence, 0, 1), 0, 1);
      const snap = decayedCopy(state, s, Date.now());
      const mood = round1(snap.mood);
      const baseline = Math.round(numOr(s.baseline, DEFAULTS.baseline, 0, 100));
      const gapNum = Number(context?.gap);
      const gap = Number.isFinite(gapNum) ? Math.max(5, gapNum) : 20;
      const diff = Math.round((baseline - mood) * 10) / 10;

      if (influence === 0) {
        return { want: false, why: 'influence-off', mood, baseline, diff, gap };
      }
      if (diff < gap) {
        return { want: false, why: 'mood-ok', mood, baseline, diff, gap };
      }
      return {
        want: true,
        why: 'low-mood',
        mood,
        baseline,
        diff,
        gap,
        // 落得越深越想说话；写进决策记录与提示词，让"为什么是他"有据可查
        urgency: Math.round(clamp(diff / 50, 0, 1) * 100) / 100,
        reason: `心境 ${mood}，比基线 ${baseline} 低 ${diff}`
      };
    } catch (error) {
      // 算不出来就当"不想找人"：这条路宁可不走，也不要因为情绪层坏掉而乱发私聊
      warn('取倾诉动机失败（按不想说处理）：%s', error?.message ?? error);
      return null;
    }
  },

  /**
   * 主动唤醒时给内核一句"为什么想说"。
   * 内核拿不到就用自己的默认句（关掉插件 = 原行为）。
   */
  'proactive.intent'(context = {}) {
    try {
      const s = settings();
      if (!s.enabled) return null;
      if (!state) return null;
      const snap = decayedCopy(state, s, Date.now());
      const dom = dominantEmotion(snap.emotions, 30);
      // 倾诉通道（2026-10-24）：同一份心情，换一种动机。内核对它一无所知，
      // 只负责把 cause 透传进来 —— 所以插件关掉时这条路自然消失。
      if (String(context?.cause || '') === 'vent') {
        return {
          text: ventIntentText(snap, context?.person),
          // 允许"什么都不说"：硬让它在低落时也必须发一条，只会得到尬聊
          allowSilence: true,
          mood: round1(snap.mood),
          dominant: dom?.key || '',
          cause: 'vent'
        };
      }
      return {
        text: proactiveIntentText(snap, dom),
        // 告诉内核"这次允许它什么都不说"，内核据此保留那句话里的退出口
        allowSilence: true,
        mood: round1(snap.mood),
        dominant: dom?.key || ''
      };
    } catch {
      return null;
    }
  },

  /**
   * 主动开话题挑群时，这个群"最近有没有让我开心"的权重。
   *
   * 只看一件结构信号：**我上次在这个群说完话，有没有人接**。
   *   · 有人接        → 1.15（这个群让我觉得自己说的话有人听）
   *   · 超过 20 分钟还没人接 → 0.85（和「落空结算」用的是同一个阈值 QUIET_SELF_MS）
   *   · 还没说满 20 分钟 / 没在这个群说过 → 中性 1
   *
   * 刻意不做的事：读全局心情。心情已经通过 `proactive.gate` 影响"要不要开口"了，
   * 再乘一遍会让同一个因素被计两次 —— 这里只回答**群与群之间的差别**。
   *
   * @param {{chatKey?:string, store?:object}} context
   * @returns {{weight:number, note:string}}
   */
  'proactive.weight'(context = {}) {
    try {
      const neutral = { weight: 1, note: '' };
      // 与另外两个能力同一口径：总开关关着就当没这个能力
      // （能力系统那边还会按插件启用状态过滤一次，这里是第二道）
      if (!settings()?.enabled) return neutral;
      const store = context?.store;
      const chatKey = String(context?.chatKey || '');
      if (!chatKey || !store || typeof store.lastSelfTs !== 'function') return neutral;
      const lastSelf = Number(store.lastSelfTs(chatKey)) || 0;
      if (!(lastSelf > 0)) return neutral;             // 没在这个群说过话 → 没依据
      let meta = {};
      try { meta = store.getChatMeta?.(chatKey) || {}; } catch { return neutral; }
      const replyAfter = (Number(meta.lastTs) || 0) - lastSelf;
      if (replyAfter > 60000) return { weight: 1.15, note: '上次说完有人接' };
      if (Date.now() - lastSelf > QUIET_SELF_MS) return { weight: 0.85, note: '上次说完没人接' };
      return neutral;                                   // 还在等，等落空结算那边判
    } catch {
      return { weight: 1, note: '' };
    }
  }
};

// ───────────────────────────── 设置页动作 ─────────────────────────────

function fmtAgo(now, ts) {
  if (!ts) return '还没有记录';
  const min = Math.max(0, Math.round((now - Number(ts)) / 60000));
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

/**
 * 给设置页「心情」面板用的结构化快照。
 *
 * 只读用途：mood / 七维情绪 / 时间线 / 注入文案与"这轮会不会被注入"。
 * 面板不复用 `emotion_check` 工具（那是给模型在聊天里问的，返回的是给人看的一段话），
 * 这里要的是能画成进度条的数字。
 */
function buildSnapshot(st, s, now, { willInject = false, nextText = '' } = {}) {
  const mood = round1(st.mood);
  const dom = dominantEmotion(st.emotions);
  const tone = dom ? null : toneEmotion(st.emotions);   // 主导优先，主导在时不再标轻档
  const today = dayKey(now);
  const timeline = (Array.isArray(st.timeline) ? st.timeline : [])
    .slice(-12)
    .reverse()   // 最新的在最上面
    .map((x) => ({
      ts: Number(x.ts) || 0,
      src: String(x.src || 'rule'),
      mood: round1(Number(x.mood) || 0),
      dMood: round1(Number(x.dMood) || 0),
      dEmo: (x.dEmo && typeof x.dEmo === 'object') ? x.dEmo : {},
      reason: String(x.reason || ''),
      clamped: Boolean(x.clamped)
    }));
  return {
    enabled: Boolean(s.enabled),
    injectMode: String(s.injectMode || 'full'),
    baseline: round1(s.baseline),
    floor: round1(s.floor),
    groups: String(s.groups || ''),
    // "主人在说话"靠什么判定：capability / setting / off。
    // 面板必须显示这个 —— 软依赖失效时行为会静默变少，不显示就永远查不出来。
    owner: ownerRuleInfo(s),
    verbose: Boolean(s.verbose),
    mood,
    moodWord: moodWord(mood),
    // 七维全给（含 0）：面板要画七根条，不能只画有值的
    emotions: EMOTION_KEYS.map((k) => ({ key: k, label: EMOTION_LABEL[k], value: round1(st.emotions[k]) })),
    dominant: dom ? { key: dom.key, label: EMOTION_LABEL[dom.key], value: round1(dom.value) } : null,
    // 主导门槛随快照下发（2026-11-14）：面板要在这条线上画一根参考线。
    // 不下发就只能在 UI 里硬写 20 —— 那是"两处常量"，改一处必漂。
    dominantMin: DOMINANT_MIN,
    // 轻档门槛（2026-11-14 方案 A）：8~20 只给语气、不报情绪名。面板画第二根线。
    toneMin: TONE_MIN,
    // 轻档那根（值最大且 8~20）——面板用它把这一根标成"只调语气"
    tone: tone ? { key: tone.key, label: EMOTION_LABEL[tone.key], value: round1(tone.value) } : null,
    // 当前注入文本处于哪一档（面板要给用户一个"现在到底会不会说情绪"的直观答案）
    noteLevel: noteLevel(st, s),
    note: {
      text: String(st.lastNote?.text || ''),
      reason: String(st.lastNote?.reason || ''),
      ts: Number(st.lastNote?.ts) || 0,
      willInject: Boolean(willInject),
      // 此刻若触发换话，它会说的那一句（与 note.text「上次落的」区分开：
      // 平时靠冷却沿用上一句，两者不一定相同）
      nextText: String(nextText || '')
    },
    timeline,
    todayChanges: (Array.isArray(st.timeline) ? st.timeline : [])
      .filter((x) => dayKey(Number(x.ts) || 0) === today).length,
    lastChangeAt: Number((st.timeline || []).slice(-1)[0]?.ts || 0),
    // 结果侧状态（2026-11-03）：面板要能看出"说了没人理"这条通道开着、扣不扣关系分、
    // 现在连续落空几次 —— 否则心情为什么一直往下掉会看不出原因
    outcome: {
      enabled: s.outcomeEnabled !== false,
      ignoreMin: Math.round(numOr(s.ignoreMin, DEFAULTS.ignoreMin, 1, 1440)),
      penalty: round1(numOr(s.ignoredAffinityPenalty, DEFAULTS.ignoredAffinityPenalty, 0, 10)),
      consecutive: Math.round(Number(st.meta?.outcome?.consecutive) || 0),
      last: String(st.meta?.outcome?.last || '')
    },
    updatedAt: Number(st.updatedAt) || 0,
    now
  };
}

/**
 * 动作：预览「它此刻会听到的那句话」。
 * 只读，不改任何状态（设置页按钮，返回的 message 会显示在按钮旁边）。
 *
 * 除 message 外还返回 `state` 结构化快照 —— 设置页「心情」面板直接用它渲染，
 * 省一个专用接口（语义一致：都是「它此刻眼里的自己」）。
 */
export async function previewEmotion(settingsIn = {}) {
  try {
    const s = { ...settings(), ...(settingsIn || {}) };
    s.enabled = s.enabled === true;
    s.injectMode = ['off', 'moodOnly', 'full'].includes(String(s.injectMode)) ? String(s.injectMode) : 'full';
    await ensureLoaded();
    const now = Date.now();
    const st = normalizeState(structuredClone(state || newState()), now);
    decayTo(st, now, s);

    const text = buildNoteText(st, s, { reason: st.lastNote?.reason || '' });
    const mood = Math.round(st.mood);
    const dom = dominantEmotion(st.emotions);
    const head = `心境 ${mood}/100（${moodWord(mood)}）`
      + (dom ? ` · 最明显：${EMOTION_LABEL[dom.key]} ${Math.round(dom.value)}` : ' · 七根情绪都散了');

    // willInject 与下面的文案分支共用一套判断，避免面板显示"会注入"而文案是空
    const willInject = Boolean(s.enabled) && s.injectMode !== 'off' && Boolean(text);
    const snapshot = buildSnapshot(st, s, now, { willInject, nextText: text || '' });

    if (s.injectMode === 'off') return { message: `${head}。当前"怎么告诉它"设为关闭，这一句不会被注入。`, state: snapshot };
    if (!s.enabled) return { message: `${head}。插件总开关是关闭的，这一句不会被注入。`, state: snapshot };
    if (!text) return { message: `${head}。这一轮按规则不让位注入（如紧急轮），暂时不会说。`, state: snapshot };
    return { message: `${head}\n它这一轮会听到：\n${text}`, state: snapshot };
  } catch (error) {
    return { message: `预览失败：${error?.message ?? error}` };
  }
}

/**
 * 动作：重置到基线（清空七根情绪与时间线）。
 * 有破坏性，但只影响情绪存档，不动配置。
 */
export async function resetEmotion() {
  try {
    await ensureLoaded();
    const s = settings();
    const now = Date.now();
    state = newState(now);
    state.mood = s.baseline;
    notes.clear();
    markDirty();
    await flush();
    // 一并回快照：面板点完重置能立刻看到归零，不用再等一次刷新
    return {
      message: `已重置：心境回到基线 ${s.baseline}/100，七根情绪清零，时间线已清空。`,
      state: buildSnapshot(state, s, now, { willInject: false, nextText: '' })
    };
  } catch (error) {
    return { message: `重置失败：${error?.message ?? error}` };
  }
}

/** 自检入口：纯函数与常量，不碰磁盘、不碰网络。 */
export const internals = {
  DEFAULTS, EMOTION_KEYS, EMOTION_LABEL,
  clamp, numOr, allowChat, normalizeState, newState,
  decayTo, computeRuleDelta, applyDelta, isPokeMe,
  normalizeOwnerUids, isOwnerSpeakingByUids, ownerRuleInfo,
  moodWord, dominantEmotion, DOMINANT_MIN, buildNoteText, shouldRenewNote, processRound,
  toneEmotion, TONE_MIN,
  behaviorGateLine,
  moodFactor, settleQuietSelf, proactiveIntentText,
  GATE_MIN_FACTOR, GATE_MAX_FACTOR, QUIET_SELF_MS,
  ensureOutcomeMeta
};