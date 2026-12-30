// plugins/opportunity-scheduler/index.js —— 机会调度器（OpportunityScheduler）
//
// 让小鲸鱼「自己决定要不要找事做」。对照角色卡规格：
//   · 每个会话维护 lastOpportunityAt / nextAt / todayCount（持久化到 state.json）
//   · 调度间隔随机 base±jitter（浏览类 45~90 分钟，游戏类 110~180 分钟）
//   · 每次 nextAt 到点先掷骰子，命中概率 P（默认 0.55）
//   · 掷不中：不计入 todayCount，重排下一次（悄无声息，不像闹钟）
//   · 掷中：调 orchestrator.wake(chatKey,{proactive:true,cause:'opportunity'}) 发起一轮，
//           并写机会提示 pending，由 before-llm-messages hook 注入那段
//           「现在是 HH:mm…你可以…什么都不做也行」的提示词。
//
// 与 orchestrator 自带主动开话题循环（startProactiveLoop）的区别：
//   那条是「冷场了要不要开个话题」（频率受档位/概率/心情门控）；
//   这条是「她自己闲着也是闲着，想不想找点事做」（独立的、带选项不给命令的机会提示）。
//   两条互不替代；机会命中唤醒时若该会话有未读，orchestrator 会降级成普通触发（已有保护）。
//
// 为什么用递归 setTimeout 而不是 setInterval：间隔必须随机，setInterval 是固定周期，
// 固定周期 + 固定整点会让"主动"显得像闹钟。这里每次排的 nextAt 都是 now + 随机抖动。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';
import { randInt, safeTimeout } from '../../src/util.js';

const STATE_DIR = path.join(DATA_DIR, 'opportunity-scheduler');
const STATE_FILE = path.join(STATE_DIR, 'state.json');

let apiRef = null;
const timers = new Map(); // chatKey -> Timeout
const optionalActive = new Map(); // chatKey -> true：本轮是「可发可不发」机会回合，命中 [SILENT] 则静默不发送
let targetGroups = []; // 本次 startAll 监控到的群，供「群聊优先」判定还有没有群可发

// ── 目标范围：群聊优先（2026-11-04 §228）──────────────────────────────────
// 插件设置页没有 array 专用表单分支，输入框存回来的是 "a,b" 字符串；
// 于是原来所有 `Array.isArray(cfg.xxx)` 判据从来没成立过 ——「限定会话」
// 「浏览间隔」「可去平台」在界面上填了等于没填。统一走 parseList。
export function parseList(v) {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，;；\s]+/) : [];
  return arr.map((x) => (x == null ? '' : String(x).trim())).filter(Boolean);
}

export const SCOPES = ['群聊优先', '仅群聊', '全部会话'];
export function scopeOf(cfg = {}) {
  const s = String(cfg.chatScope ?? '群聊优先').trim();
  return SCOPES.includes(s) ? s : '群聊优先';
}
export function isGroupKey(k) { return String(k || '').startsWith('group:'); }

/** 本插件要监控哪些会话。群排在前只影响 state/日志顺序，真正的「优先」在 tick 里判。 */
export function scopeTargets(chats, cfg = {}) {
  const allow = parseList(cfg.chats);
  let list = (chats || []).map(String);
  if (allow.length) list = list.filter((k) => allow.includes(k));
  if (scopeOf(cfg) === '仅群聊') list = list.filter(isGroupKey);
  return list.sort((a, b) => (isGroupKey(a) === isGroupKey(b) ? 0 : isGroupKey(a) ? -1 : 1));
}

/** 每天次数上限：群聊优先时私聊单独一档（默认 1）；「全部会话」要能真回滚到旧行为。 */
export function dailyMaxFor(chatKey, cfg = {}) {
  const base = Math.max(0, Number(cfg.dailyMax ?? 6) || 0);
  if (isGroupKey(chatKey) || scopeOf(cfg) !== '群聊优先') return base;
  const n = Number(cfg.privateDailyMax);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 1;
}
export function intervalFactorFor(chatKey, cfg = {}) {
  return scopeOf(cfg) === '群聊优先' && !isGroupKey(chatKey) ? PRIVATE_INTERVAL_FACTOR : 1;
}
export function yieldRateOf(cfg = {}) {
  const n = Number(cfg.privateYieldRate);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.8;
}

/** 纯判定：私聊这一轮要不要让位给还有额度的群。roll 可注入，便于自检穷举。 */
export function shouldYieldPrivate({ scope = '群聊优先', availableGroups = 0, rate = 0.8, roll = Math.random() } = {}) {
  if (scope !== '群聊优先' || availableGroups <= 0) return false;
  return roll < Math.max(0, Math.min(1, rate));
}

export const PRIVATE_INTERVAL_FACTOR = 2; // 私聊排期间隔是群的 2 倍：群先到点
function rangeOf(v, def) {
  const a = parseList(v).map(Number).filter((n) => Number.isFinite(n));
  return a.length === 2 ? a : def;
}

function settings() {
  return (apiRef && typeof apiRef.config === 'function' && apiRef.config()) || {};
}
const log = (...a) => apiRef?.log(...a);
const warn = (...a) => apiRef?.warn(...a);

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function saveState(st) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st), 'utf8');
    fs.renameSync(tmp, STATE_FILE); // 原子替换，防半截文件
  } catch (e) { warn('写机会调度状态失败：', e?.message); }
}

function chatState(st, chatKey, now) {
  const day = new Date(now).toDateString();
  const cur = st[chatKey] || {};
  if (cur.day !== day) { cur.day = day; cur.todayCount = 0; } // 跨日重置当天计数
  return cur;
}

function pendingFile(chatKey) {
  // ⚠️ 冒号必须替换掉：Windows 下 `pending-private:9.json` 会被当成 NTFS 备用数据流
  //    （ADS），内容能读写，但目录里只看得到一个 0 字节的 `pending-private`，
  //    unlink 之后主文件还留着。运维看不见、清理也清不掉，改成下划线生成普通文件。
  const safe = String(chatKey || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(STATE_DIR, `pending-${safe}.json`);
}

function clearTimer(chatKey) {
  const t = timers.get(chatKey);
  if (t) { clearTimeout(t); timers.delete(chatKey); }
}

// ── 排定时器：统一走一处，防止 nextAt 算出超长延时 ──────────────────────
//
// 为什么需要（2026-11-13）：`Math.max(1000, nextAt - now)` 只挡了**下界**，
// 没挡**上界**。nextAt 有两个来源会失控：
//   ① state.json 里落盘的旧值（手改、别的版本写的、单位算错留下的）；
//   ② 本文件的间隔算式若把乘数写到括号外（bili-scheduler 就是这么炸的，
//      一天 6773 条 TimeoutOverflowWarning）。
// 超过 2^31-1 ms 时 setTimeout 会被 Node **静默改成 1 毫秒** → 沸腾重排。
// 所以：夹到 [1s, 24h)，且源头 nextAt 也一起纠正，别让坏值在盘上继续传播。
const MAX_WAIT_MS = 24 * 3600 * 1000;

function armTimer(chatKey, delayMs, nextAt) {
  const raw = Number(delayMs);
  let wait = Number.isFinite(raw) && raw > 1000 ? raw : 1000;
  if (wait > MAX_WAIT_MS) {
    warn(`机会调度排期异常：${chatKey} 算出的等待 ${Math.round(wait / 60000)} 分钟`
      + `（nextAt=${nextAt}），已夹到 24 小时内`);
    wait = MAX_WAIT_MS;
  }
  timers.set(chatKey, safeTimeout(() => tick(chatKey), wait, {
    label: `opportunity-scheduler:${chatKey}`,
    warn: (...a) => warn(...a),
    error: (...a) => warn(...a)
  }));
}

// 排下一次 nextAt（递归 setTimeout，间隔随机）
function scheduleNext(chatKey, st, now) {
  const cfg = settings();
  const cur = chatState(st, chatKey, now);
  const day = new Date(now).toDateString();
  const dailyMax = dailyMaxFor(chatKey, cfg);

  // 当天次数已用尽：排到明天 0 点
  if ((cur.todayCount || 0) >= dailyMax) {
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    // 别让所有会话都在 0 点整一起醒：固定整点会像闹钟（本插件的设计原则），
    // 而且 17 个 timer 同一瞬间各读一份 state 快照，群额度还没落盘，
    // 私聊会误判「群里没戏」→ 群聊优先被架空。错峰 0~45 分钟。
    cur.nextAt = tomorrow.getTime() + randInt(0, 45 * 60000);
    cur.day = day;
    st[chatKey] = cur; saveState(st);
    clearTimer(chatKey);
    armTimer(chatKey, cur.nextAt - now, cur.nextAt);
    return;
  }

  // 随机间隔：浏览类 / 游戏类（配置可覆盖）。两类间隔随机选一种，决定本次排期节奏。
  const browse = rangeOf(cfg.browseIntervalMin, [45, 90]);
  const game = rangeOf(cfg.gameIntervalMin, [110, 180]);
  const kind = Math.random() < 0.5 ? 'browse' : 'game';
  const [lo, hi] = kind === 'game' ? game : browse;
  const factor = intervalFactorFor(chatKey, cfg);
  const nextAt = now + randInt(lo * 60000 * factor, hi * 60000 * factor);

  cur.nextAt = nextAt;
  cur.kind = kind;
  cur.day = day;
  st[chatKey] = cur; saveState(st);
  clearTimer(chatKey);
  armTimer(chatKey, nextAt - now, nextAt);
}

function buildOpportunityText(chatKey, cfg, now, optional = true) {
  const hhmm = new Date(now).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  let n = '很久';
  try {
    const meta = apiRef?.orchestrator?.store?.getChatMeta?.(chatKey);
    if (meta && meta.lastTs) {
      const min = Math.max(0, Math.round((now - meta.lastTs) / 60000));
      n = String(min);
    }
  } catch { /* 拿不到就写「很久」 */ }
  const parsed = parseList(cfg.platforms);
  const platforms = parsed.length ? parsed : ['B站', '微博', '贴吧'];
  const plat = platforms[Math.floor(Math.random() * platforms.length)];
  let text = (
    `【系统提示·机会】现在是 ${hhmm}。主人上次说话是 ${n} 分钟前。\n` +
    `你可以：\n` +
    `- 找他聊两句（他可能在忙）\n` +
    `- 去 ${plat} 逛逛\n` +
    `- 干点别的\n` +
    `- 什么都不做也行\n` +
    `想做就做，不想做就继续待着。别为了"显得主动"硬找事。\n` +
    `真决定开口，最多发 2 条，别一口气刷屏（系统提示里「最多 2 条」对主动机会同样算数）。\n` +
    `注意：给选项，不给命令；明确写"什么都不做也行"。`
  );
  if (optional) {
    text += `\n（这是一次「可发可不发」的机会：你真的可以什么都不做。如果决定不说话，请只回复 [SILENT] 四个字符（不要调用任何发送工具），系统会保持安静、不发出任何消息；否则正常回复即可。）`;
  }
  return text;
}

/** 此刻还有几个群「值得优先发」：当天没用完额度，且没被自说自话闸挡住。 */
function availableGroups(st, cfg, now) {
  const orch = apiRef?.orchestrator;
  let n = 0;
  for (const g of targetGroups) {
    const cur = chatState(st, g, now);
    if ((cur.todayCount || 0) >= dailyMaxFor(g, cfg)) continue;
    try {
      if (typeof orch?.proactiveSelfTalkBlocked === 'function' && orch.proactiveSelfTalkBlocked(g)?.blocked) continue;
    } catch { /* 判据读盘失败按可用算，与 wake 侧「放行但打 warn」语义一致 */ }
    n++;
  }
  return n;
}

// 导出供自检直接驱动（plugin-loader 只认 setup/activate/deactivate/hooks，多导出无害）
export async function tick(chatKey) {
  const cfg = settings();
  if (!cfg || cfg.enabled === false) return;
  // 改成「仅群聊」之后，上一次 startAll 给私聊排的旧 timer 可能还活着：
  // 到点直接注销，不再重排，否则配置改了要等一个间隔才生效。
  if (scopeOf(cfg) === '仅群聊' && !isGroupKey(chatKey)) { clearTimer(chatKey); return; }
  const now = Date.now();
  optionalActive.delete(chatKey);
  const st = loadState();
  const cur = chatState(st, chatKey, now);
  const orch = apiRef?.orchestrator;

  // ── 自说自话前置检查（2026-11-04）──
  // 这条链路**不经过** orchestrator 的候选筛，闸门原本完全绕过它：人一直没回，
  // 她还一轮轮私发。wake() 里已有统一兜底硬闸，这里再挡一次是为了
  // 不掷骰子、不白耗当天机会额度、不写 pending —— pending 会留 10 分钟，
  // 可能污染下一次真人消息触发的普通回复（hook 不认消息来源）。
  // 判据直接问 orchestrator 的公开方法，插件里不复制第二份。
  if (typeof orch?.proactiveSelfTalkBlocked === 'function') {
    const talk = orch.proactiveSelfTalkBlocked(chatKey);
    if (talk?.blocked) {
      log(`机会调度 ${chatKey}：尾部 ${talk.rounds} 轮自己说话没人接（阈值 ${talk.limit}），本次跳过、不计数、重排`);
      scheduleNext(chatKey, st, now);
      return;
    }
  }

  // ── 群聊优先（2026-11-04 §228）──
  // 私聊机会到点时先看还有没有群可以发：有就按 privateYieldRate 让位，
  // 不掷骰、不计数、不写 pending、直接重排。pending 会留 10 分钟且 hook
  // 不认消息来源，写下了会污染下一轮真人消息的普通回复（§227 同款）。
  // 群里全都没戏（当天额度用尽 / 被自说自话闸挡）时私聊才照常走，
  // 但每天最多 privateDailyMax 次，不会退化成「没人回还一轮轮私发」。
  if (!isGroupKey(chatKey)) {
    if ((cur.todayCount || 0) >= dailyMaxFor(chatKey, cfg)) {
      scheduleNext(chatKey, st, now);
      return;
    }
    if (scopeOf(cfg) === '群聊优先') {
      const nGroups = availableGroups(st, cfg, now);
      const rate = yieldRateOf(cfg);
      if (shouldYieldPrivate({ availableGroups: nGroups, rate })) {
        log(`机会调度 ${chatKey}：还有 ${nGroups} 个群可发，本次让位给群聊（比例 ${rate}），不计数、重排`);
        scheduleNext(chatKey, st, now);
        return;
      }
    }
  }

  // 命中概率 P（默认 0.55）。掷不中：不计入 todayCount，直接重排（悄无声息）
  const P = Math.max(0, Math.min(1, Number(cfg.hitP ?? 0.55)));
  const rolled = Math.random();
  if (rolled > P) {
    log(`机会调度 ${chatKey}：掷 ${rolled.toFixed(2)} > ${P.toFixed(2)}，不中 → 重排下一次`);
    scheduleNext(chatKey, st, now);
    return;
  }

  // 掷中：记一次机会、写 pending、唤醒
  cur.lastOpportunityAt = now;
  cur.todayCount = (cur.todayCount || 0) + 1;
  st[chatKey] = cur; saveState(st);

  const optional = cfg.sendMode !== '强制发消息';
  const text = buildOpportunityText(chatKey, cfg, now, optional);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(pendingFile(chatKey), JSON.stringify({ ts: now, chatKey, text, mode: optional ? 'optional' : 'forced' }), 'utf8');
  } catch (e) { warn('写机会提示 pending 失败：', e?.message); }

  if (orch && typeof orch.wake === 'function') {
    orch.wake(chatKey, { proactive: true, cause: 'opportunity' })
      .catch((e) => warn(`机会调度唤醒 ${chatKey} 出错：`, e?.message));
  } else {
    warn('机会调度：拿不到 orchestrator.wake，无法主动唤醒');
  }

  // 排下一次（不依赖 wake 结果）
  scheduleNext(chatKey, st, now);
}

function startAll() {
  const cfg = settings();
  if (!cfg || cfg.enabled === false) return;
  const orch = apiRef?.orchestrator;
  let chats = [];
  try { chats = (orch?.store?.listChats?.() || []); } catch { chats = []; }
  const targets = scopeTargets(chats, cfg);
  targetGroups = targets.filter(isGroupKey);

  const now = Date.now();
  const st = loadState();
  for (const chatKey of targets) {
    const cur = chatState(st, chatKey, now);
    const factor = intervalFactorFor(chatKey, cfg);
    const nextAt = (cur.nextAt && cur.nextAt > now) ? cur.nextAt : now + randInt(45 * 60000 * factor, 90 * 60000 * factor);
    cur.nextAt = nextAt;
    cur.day = new Date(now).toDateString();
    st[chatKey] = cur;
    clearTimer(chatKey);
    armTimer(chatKey, nextAt - now, nextAt);
  }
  saveState(st);
  log(`机会调度已启动，监控 ${targets.length} 个会话（群 ${targetGroups.length} / 私聊 ${targets.length - targetGroups.length}，范围 ${scopeOf(cfg)}）`);
}

function stopAll() {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  targetGroups = [];
}

export async function setup(api) { apiRef = api; }
export function activate() { startAll(); }
export function deactivate() { stopAll(); }

// 唤醒后的那一轮会经过这个 hook：把对应会话的机会提示注入进消息。
// 只消费本 chatKey 的 pending；超过 10 分钟未消费的视为过期机会，丢弃，避免污染无关轮次。
export const hooks = {
  async 'before-llm-messages'(ctx = {}) {
    if (!Array.isArray(ctx.messages)) return;
    const chatKey = ctx.chatKey || ctx.chatId;
    if (!chatKey) return;
    const pf = pendingFile(chatKey);
    if (!fs.existsSync(pf)) return;
    let p;
    try { p = JSON.parse(fs.readFileSync(pf, 'utf8')); } catch { fs.unlinkSync(pf); return; }
    if (!p || !p.text) { try { fs.unlinkSync(pf); } catch {} return; }
    if (Date.now() - (p.ts || 0) > 10 * 60000) { try { fs.unlinkSync(pf); } catch {} return; }
    if (p.mode === 'optional') optionalActive.set(chatKey, true);
    try { fs.unlinkSync(pf); } catch {}
    ctx.messages.push({ role: 'user', content: p.text });
  },
  async 'after-response'(ctx = {}) {
    const chatKey = ctx.chatKey || ctx.chatId;
    if (!chatKey || !optionalActive.has(chatKey)) return;
    optionalActive.delete(chatKey);
    const resp = ctx.response;
    if (!resp || !resp.message) return;
    const txt = String(resp.message.content || '').trim();
    // 「可发可不发」模式下她若决定不发，只回 [SILENT]；置空内容后
    // orchestrator 的成稿抢救（rescueUnsentReply: if(!body) return []）会判定为「什么都不发」。
    if (txt === '[SILENT]') {
      resp.message.content = '';
      resp.message.tool_calls = undefined;
    }
  }
};
