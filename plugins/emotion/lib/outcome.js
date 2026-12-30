/**
 * 心情「结果侧」结算 —— 我做了事，结果怎样
 *
 * 设计文档：仓库根目录 `心情系统-重设计方案-20261103.md`
 *
 * ── 它解决什么 ──
 * `plugins/emotion/index.js` 现有 7 条规则**全部是"输入侧"**：别人 @我、主人说话、
 * 被拍、刷屏……本质是"外界对我做了什么，我就开心/烦躁一点"。**没有一条在问
 * "我说的话有没有人要听"**。所以它永远只会"被戳一下就高兴"，从不会因为
 * "说了没人理"而失落 —— `down`（低落）这根情绪从上线起触发 0 次。
 *
 * 本模块补上另一半：给机器人自己每一次**主动开口**记一个待结算的账，
 * 过一段时间回看"有没有人接 / 接得热不热"，据此结算情绪。
 *
 * ── 三类结局（对自己最后一次发言之后的那段窗口）──
 *   落空 ignored    超过 ignoreMs 无任何真人发言      down / tired / curious− / 心境−
 *   被接 answered   窗口内有人说话                    happy / proud / 心境+
 *   接得热 warm     窗口内 ≥2 人或 ≥3 条，且有人 @我  happy / proud / tender / 心境++
 *
 * ── 为什么要区分 ignored 与 cold ──
 * 旧 `cold` 是"有人接了、但接得太晚"（tired，心累）；`ignored` 是"压根没人接"
 * （down，失落）。两种感受不同，对应主人原话"没人理会沮丧"。
 *
 * ── 已知坑（沿用时必须守住）──
 *   · 每次结算都要写指纹去重，一条发言只结一次（否则心情被反复扣）
 *   · `ignored` 只进 down+tired，**绝不进 annoyed** —— 把"没人理"归因成"被讨厌"
 *     会变成记仇/阴阳怪气
 *   · 多群同时落空只结算**一条**（一份心情全局共享，不能一个群扣一遍）
 *   · 被动回复（紧跟在别人话后面）**不结算 outcome** —— 对话自然结束不是"落空"，
 *     只有主动起头没人接才该失落
 *   · 结算后即销账；过老的账（> maxAgeMs）直接销账、不产生情绪，免得旧账占住队列
 *
 * ── 依赖注入 ──
 * 本模块是纯逻辑 + 状态操作，**不 import index.js**（避免循环依赖）：
 *   · 落盘/衰减由调用方做完（index.js 在结算前会先 decayTo）
 *   · 数值落状态用调用方传入的 `apply(st, delta, s, now)`（= index.js 的 applyDelta）
 *   · 扣关系分用调用方传入的 `penalize(chatKey, userId, delta, reason)`
 * 这样它能在自检里独立跑，也能反向构造"修复前版本"复现旧缺陷。
 */

// ───────────────────────────── 常量 ─────────────────────────────

/** 结局名。 */
export const OUTCOME_IGNORED = 'ignored';
export const OUTCOME_ANSWERED = 'answered';
export const OUTCOME_WARM = 'warm';

/** 自己说完话多久没人理，算"那句落空了"（分钟 → 由设置 ignoreMin 覆盖）。 */
export const IGNORE_MS_DEFAULT = 20 * 60 * 1000;

/**
 * 正向结算的最短观察窗：发言后至少过这么久才判 answered/warm，
 * 免得"刚说完 30 秒、群里正好有人聊别的"被误当成"有人接我"。
 */
export const ANSWER_MIN_MS = 3 * 60 * 1000;

/**
 * 多久之内"我前面有人说话"就算这条是**被动回复**（不算主动开口）。
 * 被动回复之后没人再接是对话自然收尾，不该记成"落空"。
 */
export const REPLY_WINDOW_MS = 120 * 1000;

/** 超过这么久还没结算的旧账直接销账，不产生情绪（防旧账占住"最老候选"队列）。 */
export const MAX_AGE_MS = 6 * 3600 * 1000;

/**
 * 时间线保留条数。
 *
 * ⚠️ 与 `index.js` 的 `TIMELINE_KEEP` **必须保持一致**（当前都是 120）。
 * 本模块不能 import index.js（会形成循环依赖：index 已 import 本模块），
 * 所以这个数只能各写一份 —— 改任何一处都要同步另一边。
 * 自检里有一条断言锁它（QQAgent-心情结果侧自检.mjs F 段）。
 */
export const TIMELINE_KEEP = 120;

/** 连续落空多少次后 down 权重加倍（由设置 ignoreRepeatBoost 覆盖）。 */
export const REPEAT_BOOST_DEFAULT = 2;

/**
 * 三类结局的情绪效果（基础值，不含连续落空加倍）。
 * 数值刻意克制：ignored 的 down +6 是"明显低落但不至于一天缓不过来"。
 */
export const OUTCOME_EFFECT = {
  [OUTCOME_IGNORED]: {
    dMood: -3,
    dEmo: { down: 6, tired: 3, curious: -3 },
    text: '刚才那句话没人接，心里有点空落落的'
  },
  [OUTCOME_ANSWERED]: {
    dMood: 2,
    dEmo: { happy: 4, proud: 2 },
    text: '刚才那句话有人接话了，心情好了一点'
  },
  [OUTCOME_WARM]: {
    dMood: 4,
    dEmo: { happy: 6, proud: 4, tender: 2 },
    text: '刚才那句话好几个人都接了，挺开心'
  }
};

const OUTCOME_SEEN_KEEP = 200;

// ───────────────────────────── 小工具 ─────────────────────────────

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clampNum(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

/**
 * 确保 `st.meta.outcome` 存在且字段齐全（旧存档没有这一段）。
 * 就地补，返回它。**单独挂在 meta.outcome 下、不混进 ruleSeen**：
 * ruleSeen 会被 index.js 每轮裁到 400 条，若把 outcome 指纹混进去，
 * 裁剪可能把"已结算"标记删掉 → 同一条发言被重复结算。
 */
export function ensureOutcomeMeta(st) {
  if (!st || typeof st !== 'object') return null;
  if (!st.meta || typeof st.meta !== 'object') st.meta = {};
  let o = st.meta.outcome;
  if (!o || typeof o !== 'object') o = st.meta.outcome = {};
  if (!o.seen || typeof o.seen !== 'object') o.seen = {};
  if (!Number.isFinite(Number(o.consecutive))) o.consecutive = 0;
  if (!Number.isFinite(Number(o.lastAt))) o.lastAt = 0;
  if (typeof o.last !== 'string') o.last = '';
  return o;
}

/** 指纹：一条自我发言只结算一次。 */
export function outcomeFp(chatKey, ts) {
  return `${String(chatKey)}:${num(ts)}`;
}

// ───────────────────────────── 判定（纯函数）─────────────────────────────

/**
 * 取 `selfTs` 之后（不含自己、不含撤回）的真人消息。
 * 边界用 `> selfTs`：与 selfTs 相同瞬间的消息不该算"接了我"。
 */
export function collectReplies(recent, selfTs) {
  const out = [];
  const base = num(selfTs);
  for (const m of (Array.isArray(recent) ? recent : [])) {
    if (!m || typeof m !== 'object') continue;
    if (m.self === true) continue;
    if (m.recalled === true) continue;          // 撤回的不算"有人接"
    const ts = Number(m.ts);
    if (!Number.isFinite(ts) || ts <= base) continue;
    out.push(m);
  }
  return out;
}

/**
 * 判断窗口内的响应强度 → 结局。
 *
 * warm 的判据：**≥2 人 或 ≥3 条**，**且**其中有人 @我。
 * 光人多不算"接得热" —— 可能是他们自己聊起来了，跟我那句没关系。
 *
 * ⚠️ 只认 `atMe`，**不靠引用名猜**：存档里 reply 只有 `{sender,text}`（展示用昵称），
 * 没有 senderId，那个昵称是机器人自己的群名片、还会改，拿它判"回的是不是我"
 * 必然误判（项目里"关键词/文本硬猜"被否过）。atMe 是内核按 @ 段的 QQ 号算的，可靠。
 */
export function judgeOutcome(replies = []) {
  const list = Array.isArray(replies) ? replies : [];
  const people = new Set();
  let atMe = false;
  for (const m of list) {
    const id = String(m?.senderId || m?.senderName || '');
    if (id) people.add(id);
    if (m?.atMe === true) atMe = true;
  }
  const count = list.length;
  const nPeople = people.size;
  if (!count) return { outcome: OUTCOME_IGNORED, replies: 0, people: 0, atMe: false };
  if ((nPeople >= 2 || count >= 3) && atMe) {
    return { outcome: OUTCOME_WARM, replies: count, people: nPeople, atMe };
  }
  return { outcome: OUTCOME_ANSWERED, replies: count, people: nPeople, atMe };
}

/**
 * 这条自我发言是不是"被动回复"（前面 2 分钟内有人说话 → 我在答别人的话）。
 * 被动回复之后没人再接是对话自然收尾，**不结算 outcome**。
 */
export function isPassiveReply(recent, selfTs, windowMs = REPLY_WINDOW_MS) {
  const base = num(selfTs);
  let prevHumanTs = 0;
  for (const m of (Array.isArray(recent) ? recent : [])) {
    if (!m || m.self === true || m.recalled === true) continue;
    const ts = Number(m.ts);
    if (!Number.isFinite(ts) || ts >= base) continue;
    if (ts > prevHumanTs) prevHumanTs = ts;
  }
  return prevHumanTs > 0 && base - prevHumanTs <= num(windowMs);
}

/**
 * 收集所有"未结算的自发言"候选（跨会话），返回 `{chatKey, ts, age}` 数组。
 *
 * 每个会话只取**最后一条**自发发言：一份心情全局共享，若把每条历史自发言都结算，
 * 一个群里说十句就记十笔账。
 */
export function pickCandidates(st, store, now, { answerMinMs = ANSWER_MIN_MS } = {}) {
  const out = [];
  if (!st || !store || typeof store.listChats !== 'function') return out;
  const o = ensureOutcomeMeta(st);
  let chats = [];
  try { chats = store.listChats() || []; } catch { return out; }
  for (const chatKey of chats) {
    let ts = 0;
    try { ts = Number(store.lastSelfTs?.(chatKey)) || 0; } catch { ts = 0; }
    if (!(ts > 0)) continue;
    if (o.seen[outcomeFp(chatKey, ts)]) continue;   // 已结算
    const age = num(now) - ts;
    if (age < num(answerMinMs)) continue;            // 还没到最短观察窗
    out.push({ chatKey, ts, age });
  }
  return out;
}

// ───────────────────────────── 结算 ─────────────────────────────

/**
 * 结算「我最近一次发言的结果」。一次节拍只结算**一条**。
 *
 * 为什么一次只结一条：一份心情由所有群共享。9 个群同时落空，若一次全结就是
 * 一遍扣 9 次；只结最近/最老的一条、其余留到下次节拍，总账一样、但不会一次打穿。
 * 取"最老"而不是"最新"，是为了不漏账 —— 最新的那条可能还没到落空时机，
 * 老的那条已经等够了，先把它结掉。
 *
 * @param {object} st   心情状态（调用方应已 decayTo 到 now）
 * @param {object} p
 * @param {object} p.store     ChatStore
 * @param {number} p.now
 * @param {object} p.s         已归一化配置（读 ignoreMin / ignoreRepeatBoost / ignoredAffinityPenalty）
 * @param {Function} p.apply   (st, delta, s, now) → { dMood, dEmo }
 * @param {Function} [p.penalize] (chatKey, userId, delta, reason) → void（扣关系分）
 * @returns {{chatKey:string, ts:number, outcome:string, dMood:number, dEmo:object,
 *            text:string, consecutive:number, replies:number, people:number,
 *            skipped?:string}|null}
 */
export function settleOutcome(st, { store, now = Date.now(), s = {}, apply, penalize } = {}) {
  if (!st || !store || typeof apply !== 'function') return null;
  const o = ensureOutcomeMeta(st);

  const ignoreMs = clampNum(num(s.ignoreMin, 20) * 60000, 60000, 24 * 3600 * 1000);
  const answerMinMs = ANSWER_MIN_MS;
  const repeatBoost = Math.max(1, Math.round(num(s.ignoreRepeatBoost, REPEAT_BOOST_DEFAULT)));

  const cands = pickCandidates(st, store, now, { answerMinMs });
  if (!cands.length) return null;

  // 最老优先
  cands.sort((a, b) => b.age - a.age);

  const markSeen = (c) => {
    o.seen[outcomeFp(c.chatKey, c.ts)] = now;
    const keys = Object.keys(o.seen);
    if (keys.length > OUTCOME_SEEN_KEEP) {
      keys.sort((a, b) => num(o.seen[b]) - num(o.seen[a]));
      o.seen = Object.fromEntries(keys.slice(0, OUTCOME_SEEN_KEEP / 2).map((k) => [k, o.seen[k]]));
    }
  };

  // 逐条看候选，找出**第一条真正该结算**的。
  //
  // 为什么要循环而不是"取最老那条、不成就算了"：
  // 老账（>6h）与被动回复都只是**销账**（不产生情绪），但历史积压时它们会一直
  // 占着"最老候选"的位置 —— 一次节拍处理一条，新账就永远排不上（饿死）。
  // 所以 stale / passive 在这一轮里连续清掉，直到遇到一条能产生结局的。
  // 但**真正带情绪的结局一次仍只结一条**（一份心情全局共享，不能一次扣 N 遍）。
  let chosen = null;
  for (const c of cands) {
    if (c.age > MAX_AGE_MS) { markSeen(c); continue; }         // 旧账：销账、无情绪
    let recent = [];
    try { recent = store.recent?.(c.chatKey, { limit: 200 }) || []; } catch { recent = []; }
    if (isPassiveReply(recent, c.ts)) { markSeen(c); continue; } // 被动回复：销账、无情绪
    const replies = collectReplies(recent, c.ts);
    const j = judgeOutcome(replies);
    // 落空要等够时间：还没到 ignoreMs 就是"还在等人接" —— **不销账**，留到下次
    if (j.outcome === OUTCOME_IGNORED && c.age < ignoreMs) continue;
    chosen = { c, recent, replies, j };
    break;
  }
  if (!chosen) return null;

  const { c: chosenC, recent, replies, j } = chosen;
  const markChosen = () => markSeen(chosenC);

  const eff = OUTCOME_EFFECT[j.outcome];
  const dEmo = { ...eff.dEmo };
  let consecutive = o.consecutive;

  if (j.outcome === OUTCOME_IGNORED) {
    consecutive = num(o.consecutive) + 1;
    // 连续落空 → 失落加倍（"说了几次都没人要听"比"这一次没人接"更丧）
    if (consecutive >= repeatBoost) dEmo.down = num(dEmo.down) * 2;
  } else {
    consecutive = 0;
  }

  const actual = apply(st, { dMood: eff.dMood, dEmo }, s, now);

  o.consecutive = consecutive;
  o.lastAt = now;
  o.last = j.outcome;
  markChosen();

  // 时间线：让"因为什么"可观测（面板要显示"结果侧"这一类）
  st.timeline = Array.isArray(st.timeline) ? st.timeline : [];
  st.timeline.push({
    ts: now,
    src: 'outcome',
    mood: round1(st.mood),
    dMood: actual?.dMood ?? eff.dMood,
    dEmo: Object.fromEntries(Object.entries(actual?.dEmo || dEmo).filter(([, v]) => Math.abs(num(v)) >= 1)),
    reason: eff.text,
    clamped: false
  });
  if (st.timeline.length > TIMELINE_KEEP) st.timeline = st.timeline.slice(-TIMELINE_KEEP);

  // 落空且开启时，扣"刚才在场那个人"一点关系分（主人/陌生人由 affinity 自己挡下）
  if (j.outcome === OUTCOME_IGNORED && typeof penalize === 'function') {
    const delta = clampNum(num(s.ignoredAffinityPenalty, 1), 0, 10);
    if (delta > 0) {
      const who = lastHumanBefore(recent, chosenC.ts);
      if (who) {
        try { penalize(chosenC.chatKey, who, delta, '说了没人理'); } catch { /* 关系分扣不动不该影响心情 */ }
      }
    }
  }

  return {
    chatKey: chosenC.chatKey,
    ts: chosenC.ts,
    outcome: j.outcome,
    dMood: actual?.dMood ?? eff.dMood,
    dEmo: actual?.dEmo || dEmo,
    text: eff.text,
    consecutive,
    replies: j.replies,
    people: j.people
  };
}

/** 取窗口前最后一条真人消息的发送者（落空时扣关系分的对象）。没有就返回 ''。 */
export function lastHumanBefore(recent, selfTs) {
  const base = num(selfTs);
  let best = null;
  for (const m of (Array.isArray(recent) ? recent : [])) {
    if (!m || m.self === true || m.recalled === true) continue;
    const ts = Number(m.ts);
    if (!Number.isFinite(ts) || ts >= base) continue;
    const id = String(m.senderId || '').trim();
    if (!id || id === 'self') continue;
    if (!best || ts > best.ts) best = { ts, userId: id };
  }
  return best ? best.userId : '';
}
