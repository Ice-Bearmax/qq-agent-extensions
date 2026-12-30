// plugins/tieba-scheduler/index.js —— 贴吧定时刷（确定性型）
//
// 与 bili-scheduler 同范式：定时器只做时间比较 → 到点写待办 → 自唤醒目标会话
// → before-llm-messages 注入触发语 → 模型走 tieba_threads / tieba_read / tieba_reply。
// 插件层不碰 LLM、不联网、不花 token；"看什么、说什么"留给模型。
//
// ── 与 bili-scheduler 的三处刻意不同 ────────────────────────────────────
//
// ① 配额按「待办被真的消费」算，不按「排班次数」算。
//    bili 早期是排班就 +1，结果 2026-11-24 排 4 次只看成 2 次（另两次 wake 被闸门拦、
//    待办 15 分钟过期），配额却已算满 4/4，当天再也刷不了。这里改成在 hook 里 +1：
//    被档位闸拦掉的轮次根本走不到 hook，不会白吃配额。
//
// ② 默认间隔 60 分钟，比 B站的 30 分钟长。
//    贴吧对同账号的连续动作比 B站敏感得多（连发容易弹验证码，刷帖会被吧务盯），
//    而且读帖是纯文本、不需要像看片那样"补回来"，没必要半小时一次。
//
// ③ 没有 watch/digest 两种模式。
//    贴吧没有"看完一个视频"这种重动作，动作就只有 读帖 → 有话说才回，
//    所以不需要模式开关，就是一个流程。
//
// ── 护栏分工（别在插件层重复实现）────────────────────────────────────────
// 每日发言上限（20 条）、同帖 5 分钟间隔、演练开关，全部在 skills/tieba-social 里，
// 插件只负责「多久去转一圈」。两边各管一件事，不互相猜。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';
import { randInt, safeTimeout } from '../../src/util.js';
import { BoundedQueue } from '../../src/bounded-queue.js';
import { taskChatKey } from '../../src/task-session.js';

// 与 skills/tieba-social 同一个数据目录：登录态（bduss.json）、发言流水（sent.json）、
// 调度状态、待办、日志都在这儿，排查时一个目录看全。
const DIR = path.join(DATA_DIR, 'tieba-social');
const STATE_FILE = path.join(DIR, 'scheduler-state.json');
const PENDING_FILE = path.join(DIR, 'pending.json');
const LOG_FILE = path.join(DIR, 'scheduler.log');

/** 待办过期时长：写下去 15 分钟还没被消费（wake 被档位闸拦 / 模型静默）就作废。
 *  不作废的话它会一直挡在 tick 的「有待办不重复触发」闸前，刷吧从此哑掉。 */
const PENDING_TTL_MS = 15 * 60 * 1000;

let apiRef = null;
let timer = null;
let sweepTimer = null;
const schedulerQueue = new BoundedQueue({ name: 'schedule-tieba', concurrency: 1, maxPending: 4, timeoutMs: 30000 });
const optionalActive = new Map(); // chatKey -> true：本轮是「可发可不发 / 不投递」，命中 [SILENT] 则静默

function settings() {
  return (apiRef && typeof apiRef.config === 'function' && apiRef.config()) || {};
}

function logLine(msg) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(
      LOG_FILE,
      `${new Date().toLocaleString('zh-CN')} ${msg}\n`,
      'utf8'
    );
  } catch { /* 记不下来不影响功能 */ }
}

/**
 * 贴吧登录态（BDUSS）在不在。
 *
 * 放在**排班之前**判：贴吧所有动作（读帖、回帖、点赞）都要 BDUSS，
 * 没登录就排班等于必然空跑一轮会话（bili 那边 13:30 那个空轮就是这么来的）。
 * 主文件与备份都看，口径与 skills/tieba-social 的双写自愈一致。
 */
export function hasTiebaLogin(dir = DIR) {
  for (const f of ['bduss.json', 'bduss.bak.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, ''));
      const v = String(j?.bduss || '');
      // BDUSS 是 192 字节票据；明显短的当坏数据（与 lib/tieba.js#readBdussFile 同阈值）
      if (v.length >= 100) return true;
    } catch { /* 换下一个文件 */ }
  }
  return false;
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { today: '', todayRuns: 0, lastRun: 0 };
  }
}

function saveState(st) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st), 'utf8');
    fs.renameSync(tmp, STATE_FILE); // 原子替换，防半截文件
  } catch (e) {
    apiRef?.warn('贴吧调度：写状态失败：', e?.message);
  }
}

/** 谷时窗口：工作日 12-14 点、18 点-次日 9 点、周末全天。与 bili-scheduler 同口径。 */
function isOffpeak(d = new Date()) {
  const h = d.getHours();
  const day = d.getDay();
  if (day === 0 || day === 6) return true;
  if (h >= 12 && h < 14) return true;
  if (h >= 18 || h < 9) return true;
  return false;
}

/** 配置里可能有多个吧（逗号/顿号分隔），每轮随机挑一个，免得总刷同一个吧。 */
/** 把 fname 配置拆成吧名数组：支持英文/中文逗号、顿号、空格分隔，去空白去重（2026-12-25 多吧支持）。 */
export function parseForums(raw) {
  const list = String(raw || '').split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
  return [...new Set(list)];
}

export function pickForum(cfg) {
  const list = parseForums(cfg?.fname);
  if (!list.length) return '';
  return list.length === 1 ? list[0] : list[randInt(0, list.length - 1)];
}

/**
 * 多吧轮转选吧（2026-12-25）：优先在「最近没去过的吧」里随机挑，避免纯随机连着抽中同一个吧。
 * 单吧时行为与原来完全一致（永远返回唯一那个吧）。候选全在 avoid 里时退回全量，保证不返回空。
 */
export function pickForumAvoid(cfg, avoid = [], rand = Math.random) {
  const list = parseForums(cfg?.fname);
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  const skip = new Set((Array.isArray(avoid) ? avoid : []).map((s) => String(s || '').trim()).filter(Boolean));
  const pool = list.filter((f) => !skip.has(f));
  const use = pool.length ? pool : list;
  const r = Number(rand()) || 0;
  const idx = Math.min(use.length - 1, Math.max(0, Math.floor(r * use.length)));
  return use[idx];
}

/** 选完一个吧后更新「最近去过」名单：最多保留 keep 个（通常 = 吧数 - 1）。 */
export function nextRecentForums(recent = [], chosen = '', keep = 3) {
  const c = String(chosen || '').trim();
  const arr = (Array.isArray(recent) ? recent : []).filter((s) => s && s !== c);
  if (c) arr.push(c);
  const cap = Math.max(0, Number(keep) || 0);
  return cap > 0 ? arr.slice(-cap) : [];
}

function writePending(cfg, targetChatKey, fname) {
  const optional = cfg.sendMode !== '强制发消息';
  const ts = Date.now();
  const id = `${ts}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(
      PENDING_FILE,
      JSON.stringify({
        fname,
        delivery: cfg.delivery || 'none',
        mode: optional ? 'optional' : 'forced',
        target: targetChatKey || '',
        id,
        ts
      }),
      'utf8'
    );
    return id;
  } catch (e) {
    apiRef?.warn('贴吧调度：写待办失败：', e?.message);
    return 0;
  }
}

// ── 挑目标群（与 bili-scheduler 同口径）──────────────────────────────
// 自唤醒必须有明确目标。显式 targetChatKey 优先；否则挑「6 小时内有动静」的群；
// 都没有就取最近的那个（宁可发冷群也不哑掉）。挑不到返回 ''（退回搭车消费）。
const GROUP_ACTIVE_WINDOW_MS = 6 * 60 * 60 * 1000;

function pickTargetChatKey(cfg, orch) {
  const explicit = String(cfg.targetChatKey || '').trim();
  if (explicit) return explicit;
  let chats = [];
  try { chats = (orch?.store?.listChats?.() || []).map(String); } catch { chats = []; }
  const groups = chats.filter((k) => String(k).startsWith('group:'));
  if (!groups.length) return '';
  const metas = groups
    .map((k) => { try { return orch.store.getChatMeta(k); } catch { return null; } })
    .filter(Boolean);
  if (!metas.length) return '';
  metas.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  const recent = metas.find((m) => Date.now() - (m.lastTs || 0) <= GROUP_ACTIVE_WINDOW_MS);
  return (recent || metas[0]).chatKey;
}

/** 今天的排班已消费次数。跨天自动归零。 */
function quotasToday(st) {
  const today = new Date().toDateString();
  return st.today === today ? st.todayRuns || 0 : 0;
}

function estimateNext(cfg, st) {
  const last = st.lastRun || 0;
  if (cfg.scheduleMode === 'allday') {
    const since = (Date.now() - last) / 60000;
    if (since < cfg.minIntervalMin) return `${Math.ceil(cfg.minIntervalMin - since)} 分钟后`;
    return '随时';
  }
  if (!isOffpeak()) return '下次谷时窗口（工作日12-14/18-9、周末全天）';
  const since = (Date.now() - last) / 60000;
  if (since < cfg.minIntervalMin) return `${Math.ceil(cfg.minIntervalMin - since)} 分钟后`;
  return '随时（当前在谷时窗口）';
}

function buildStatus() {
  const cfg = settings();
  const st = loadState();
  const runsToday = quotasToday(st);
  const summary = cfg.enabled
    ? cfg.scheduleMode === 'manual'
      ? '已启用（仅手动触发）'
      : '自动刷吧已启用'
    : '未启用（仅手动触发）';
  let nextRun = '—';
  if (cfg.enabled && cfg.scheduleMode !== 'manual') nextRun = estimateNext(cfg, st);
  return {
    summary,
    nextRun,
    todayRuns: runsToday,
    maxRunsPerDay: cfg.maxRunsPerDay,
    countedBy: '待办被消费的次数',
    forum: cfg.fname || '',
    login: hasTiebaLogin(),
    enabled: Boolean(cfg.enabled),
    mode: cfg.scheduleMode,
  };
}

// 周期检查：到点就写待办（不联网、不花 token）
function tick() {
  const cfg = settings();
  // 每条 return 前都留痕（2026-12-11 的教训：只有"排班成功"写日志时，
  // 「插件 active、定时器在跑、就是不刷」完全查不出来是卡在哪一闸）。
  if (!cfg || !cfg.enabled || cfg.scheduleMode === 'manual') {
    logLine(`tick 跳过：enabled=${String(cfg?.enabled)} mode=${String(cfg?.scheduleMode)}`);
    return;
  }
  if (fs.existsSync(PENDING_FILE)) {
    logLine('tick 跳过：有待办未被消费（等本轮任务会话消费、撤回或 15 分钟过期）');
    return;
  }
  const st = loadState();
  const today = new Date().toDateString();
  if (st.today !== today) {
    st.today = today;
    st.todayRuns = 0;
  }
  if (cfg.scheduleMode === 'offpeak' && !isOffpeak()) {
    logLine('tick 跳过：不在谷时窗口');
    return;
  }
  // 每日上限：0 = 不设上限。先解释 0 再比较 —— `runs >= 0` 恒真是恒真空转的老坑。
  const cap = Math.max(0, Number(cfg.maxRunsPerDay) || 0);
  const runs = quotasToday(st);
  if (cap > 0 && runs >= cap) {
    logLine(`tick 跳过：今天已刷 ${runs} 轮，到上限 ${cap}`);
    return;
  }
  const sinceMin = (Date.now() - (st.lastRun || 0)) / 60000;
  if (sinceMin < cfg.minIntervalMin) {
    logLine(`tick 跳过：距上轮 ${Math.round(sinceMin)} 分钟，未到 ${cfg.minIntervalMin} 分钟间隔`);
    return;
  }
  const forumList = parseForums(cfg.fname);
  const fname = pickForumAvoid(cfg, st.recentForums);
  if (!fname) {
    logLine('tick 跳过：没配吧名（settings.fname 为空）');
    return;
  }
  // 登录态前置：没 BDUSS 排班就是空跑（读帖也会退化），一个 token 都不该花。
  if (!hasTiebaLogin()) {
    logLine('tick 跳过：贴吧未登录（bduss.json 里没有有效 BDUSS），本轮不排班');
    return;
  }

  // 先挑 target 再写待办（待办里要带 target，hook 靠它判断投递目标是否一致），
  // 再 wake（wake 触发的任务会话会经过 hook，待办必须已经躺在那儿）。
  // 2026-12-25：待办只允许对应 task 会话消费，不再留给群普通会话搭车 ——
  // 自唤醒若撞车/被闸门提前 return（pending 未被 hook 消费），立即撤回并回退 lastRun，
  // 避免残留待办被随后到来的群 @ 消息消费（16:28 群友问好感度被刷吧抢占即此因）。
  const orch = apiRef?.orchestrator;
  const target = pickTargetChatKey(cfg, orch);
  if (!target) {
    logLine('tick 跳过：没挑到目标群（无已知会话 / store 不可读），本轮不写待办');
    return;
  }
  const prevLastRun = st.lastRun || 0;
  const prevRecentForums = Array.isArray(st.recentForums) ? [...st.recentForums] : [];
  const pendingId = writePending(cfg, target, fname);
  st.lastRun = Date.now();
  st.recentForums = nextRecentForums(st.recentForums, fname, Math.max(1, forumList.length - 1));
  saveState(st);

  let withdrawn = false;
  const withdrawUnconsumed = () => {
    if (withdrawn || !pendingId) return;
    withdrawn = true;
    try {
      if (!fs.existsSync(PENDING_FILE)) return; // 已被任务会话 hook 正常消费
      const cur = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
      if (cur.id !== pendingId) return; // 已被更新一轮替代，不动
      fs.unlinkSync(PENDING_FILE);
      const curSt = loadState();
      curSt.lastRun = prevLastRun;
      curSt.recentForums = prevRecentForums;
      saveState(curSt);
      logLine('自唤醒未消费待办（目标群忙碌/并发或闸门拦截），已撤回待办，不留给群会话搭车');
    } catch (e) {
      apiRef?.warn?.('贴吧刷吧撤回未消费待办失败：' + (e?.message || e));
    }
  };

  logLine(`排班 fname=${fname} target=${target}｜今日已刷 ${runs}/${cap > 0 ? cap : '不限'}`);
  if (orch && typeof orch.wake === 'function') {
    // 2026-12-21：与 bili-scheduler 同口径 —— 独立任务会话，投递仍回目标群。
    const taskKey = taskChatKey('tieba-brush');
    const handle = schedulerQueue.submit(`tieba:wake:${target}`, () => orch.wake(taskKey, {
      proactive: true, cause: 'tieba-brush', taskMode: 'tieba-brush', taskTarget: target
    }), { chatKey: target, timeoutMs: 30000 });
    if (handle.status === 'full' || !handle.promise) {
      withdrawUnconsumed();
      apiRef?.warn(`贴吧刷吧后台队列已满或未入队，本轮不自唤醒 ${target}（已撤回待办）`);
    } else {
      handle.promise
        .then(() => { withdrawUnconsumed(); })
        .catch((e) => apiRef?.warn(`贴吧刷吧自唤醒 ${target} 出错：`, e?.message));
    }
    apiRef?.log(`已写入贴吧刷吧待办（${fname}），自唤醒 ${taskKey}（投递 ${target}）`);
  } else {
    withdrawUnconsumed();
    apiRef?.warn(`贴吧刷吧拿不到 orchestrator.wake，本轮放弃（已撤回待办，不再留给群会话搭车）`);
  }
}

function startTimer() {
  if (timer) return;
  logLine('定时器启动（setup 或 activate）');
  scheduleTick();
}

// 递归 setTimeout + 随机间隔：固定周期像闹钟。
// ⚠️ 乘数必须在 Math.round 括号**内**（bili-scheduler 2026-11-13 踩过：
//    `Math.max(lo + 60000, Math.round(base * 1.6)) * 60000` 在 base=120 时算出 3042 天，
//    超 setTimeout 上限 122 倍 → Node 静默改成 1ms → 一天 6773 条溢出警告）。
function scheduleTick() {
  if (timer) clearTimeout(timer);
  const cfg = settings();
  const base = Math.max(1, Number(cfg.checkIntervalMin) || 5);
  const lo = Math.max(1, Math.round(base * 0.6)) * 60000;
  const hi = Math.max(lo + 60000, Math.round(base * 1.6) * 60000);
  const delay = randInt(lo, hi);
  timer = safeTimeout(() => {
    try { tick(); } finally { scheduleTick(); }
  }, delay, {
    label: 'tieba-scheduler.tick',
    unref: true,
    warn: (m) => apiRef?.warn?.(m),
    error: (m) => apiRef?.warn?.(m),
  });
}

function stopTimer() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

// 过期待办兜底清扫：hook 只在"有会话来了"时才跑，半夜没人说话时待办会一直躺着
// 挡住 tick。这个独立定时器每 5 分钟看一眼，过期就删 —— 不联网、不花 token。
function sweepExpiredPending() {
  if (!fs.existsSync(PENDING_FILE)) return;
  let p;
  try {
    p = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
  } catch {
    // 半截文件（写入中断）同样会堵死 tick
    try { fs.unlinkSync(PENDING_FILE); } catch { /* 忽略 */ }
    return;
  }
  if (Date.now() - (p.ts || 0) > PENDING_TTL_MS) {
    try { fs.unlinkSync(PENDING_FILE); } catch { /* 忽略 */ }
    logLine('sweep：清掉过期的贴吧待办（hook 长时间没机会跑）');
  }
}

function startSweep() {
  if (sweepTimer) return;
  sweepTimer = safeTimeout(function sweep() {
    try { sweepExpiredPending(); } finally {
      sweepTimer = safeTimeout(sweep, 5 * 60000, {
        label: 'tieba-scheduler.sweep',
        unref: true,
        warn: (m) => apiRef?.warn?.(m),
        error: (m) => apiRef?.warn?.(m),
      });
    }
  }, 5 * 60000, {
    label: 'tieba-scheduler.sweep',
    unref: true,
    warn: (m) => apiRef?.warn?.(m),
    error: (m) => apiRef?.warn?.(m),
  });
}

function stopSweep() {
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
}

// ── 入口 ────────────────────────────────────────────────────────────

export async function setup(api) {
  apiRef = api;
  // ⚠️ 定时器在 setup 就起：热重载只重跑 setup+register、不调 activate，
  //    只挂在 activate 上的话改一次源码定时器就被清掉且永不重启（bili 2026-11-23 实测）。
  //    startTimer/startSweep 幂等，重复调用安全。
  startTimer();
  startSweep();
}

export function activate() {
  startTimer();
  startSweep();
}

export function deactivate() {
  stopTimer();
  stopSweep();
  schedulerQueue.close('plugin-deactivated');
}

export function cancelChat(chatKey, reason = 'chat-cancelled') {
  return schedulerQueue.cancelChat(chatKey, reason);
}

export const providers = {
  'tieba.duty-status': () => buildStatus()
};

// 内部函数导出（测试用，同 bili-scheduler 的范式）
export { tick, pickTargetChatKey, sweepExpiredPending };

export const hooks = {
  async 'before-llm-messages'(ctx = {}) {
    if (!Array.isArray(ctx.messages)) return;
    const chatKey = ctx.chatKey || ctx.chatId;
    if (!fs.existsSync(PENDING_FILE)) return;
    let p;
    try {
      p = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
    } catch {
      return;
    }
    // 过期待办作废（hook 判一次 + sweep 定时兜底）
    if (Date.now() - (p.ts || 0) > PENDING_TTL_MS) {
      try { fs.unlinkSync(PENDING_FILE); } catch { /* 下次再试 */ }
      logLine('待办已过期（15 分钟没被消费），作废丢弃');
      return;
    }
    // 会话身份硬闸（2026-12-25）：只认 tieba-brush 任务会话。
    // ctx.chatKey 在任务会话里也被编排层写成了目标群，所以必须看 taskMode：
    // 群普通会话（taskMode=''）即便 chatKey===target 也绝不注入、不消费。
    if (ctx.taskMode !== 'tieba-brush') return;
    // 投递目标匹配：带了 target 就只认该目标群对应的任务会话，别的目标不消费
    const target = String(p.target || '').trim();
    if (target && chatKey && String(chatKey) !== target) return;
    try {
      fs.unlinkSync(PENDING_FILE);
    } catch { /* 下次再试 */ }

    // 配额在这里 +1：能走到这行说明 wake 成功、会话真的建立了。
    // 被档位闸拦掉的轮次走不到这里，不会白吃配额（这就是与 bili 早期口径的差别）。
    const st = loadState();
    const today = new Date().toDateString();
    if (st.today !== today) {
      st.today = today;
      st.todayRuns = 0;
    }
    st.todayRuns = (st.todayRuns || 0) + 1;
    st.lastConsumed = Date.now();
    saveState(st);

    const fname = String(p.fname || '').trim() || '奥斯卡';
    const delivery = p.delivery || 'none';
    const silent = delivery === 'none';
    const toWhere = delivery === 'qzone' ? '空间' : '群里';
    const optional = p.mode === 'optional';

    // 触发语：说清「先看、再说、可以不说话」三件事。
    // 不写"写个总结发群"——那会把她逼成播报腔（bili 2026-10-31 的教训：
    // 模型拿到原料就把视频从头讲到尾，讲完别人就不用点开了）。
    let text =
      `【系统提示·贴吧自动刷】这轮是自己去贴吧转一圈（吧名：${fname}），按顺序做，别跳步：\n` +
      `① 挑帖：调用 tieba-social__tieba_threads（fname=${fname}，limit=8，sort=1）看这个吧最近在聊什么；\n` +
      `② 读帖：从里面挑 1~2 个标题看着有内容的（避开纯水帖、引战帖、签到帖），` +
      `调用 tieba-social__tieba_read 读楼层和楼中楼 —— **没读过就别说话**；\n` +
      `③ 回话（有话说才做）：接某一层下面的讨论用 tieba-social__tieba_reply` +
      `（pid=那一层的 pid；要接某条楼中楼再带 spid）；想在帖子里新起一层用 tieba-social__tieba_comment（tid）。` +
      `内容要接得上对方那句具体的话，200 字以内，但**优先口语短句**（十几到五十字就够），像贴吧老哥随口接话，` +
      `可以带一点吐槽和自己的态度，别写成影评分析/考据论文；别写「顶」「支持」「学习了」「感谢分享」这种没信息量的；` +
      `同一个话题连着聊过几轮就别再绕同一套道理，换个帖看；` +
      `**没什么想说的就别回** —— 读完就结束，别为交差硬凑一句；\n` +
      `④ 点赞（可选）：真觉得某一层说得好，用 tieba-social__tieba_like（pid）点一下；同一层别重复点；\n` +
      `⚠️ 只回 1~2 条就收，别一口气回很多帖（工具栏还有每日上限和同帖 5 分钟间隔，撞上了会直接拒）；` +
      `若返回「已到上限」，立刻调 finish 结束本轮，不要换帖重试；` +
      `若回复工具返回「已自动关注并重试」说明已处理过关注门槛，不需要你再调 tieba_forum_follow；若仍失败（如等级限制）就换帖，不要反复重试；`;

    if (silent) {
      text +=
        `\n⑤ 不投递：这轮**只看不发** —— ①~④ 做完就结束，不要往群里发任何消息、不要调发送类工具。`;
      text +=
        `\n\n这轮是「不投递」模式：**不要往任何地方发消息**（群里、空间都不发）。` +
        `读帖 / 回帖 / 点赞照常做 —— 不投递只影响"说不说"，不影响"看不看、回不回"。` +
        `做完**只回复 [SILENT] 四个字符**，系统会保持安静。`;
    } else if (optional) {
      text +=
        `\n⑤ 开口：真刷到有意思的、觉得群里能聊起来，就跟${toWhere}说两句——` +
        `说清是什么事、为什么值得看就够了，别把帖子内容从头复述到尾、别报楼层数。`;
      text +=
        `\n\n这轮是「可发可不发」模式：你**真的可以什么都不发**。刷完觉得没啥值得讲的，` +
        `就**只回复 [SILENT] 四个字符**（不要调用任何发送工具），系统会保持安静；有真想说的再正常回。` +
        `\n（「群里说不说」和「贴吧回不回」是两件独立的事：可以贴吧回了但群里不提，也可以群里聊但没回帖。）`;
    } else {
      text +=
        `\n⑤ 开口：刷到了就必须跟${toWhere}说一条（没啥值得说的也得编一句简单的，不能空着）。`;
    }

    const activeKey = ctx.sessionId || chatKey;
    if (optional || silent) {
      if (activeKey) optionalActive.set(activeKey, true);
    }
    ctx.messages.push({ role: 'user', content: text });
    logLine(`注入触发语 taskMode=${ctx.taskMode || ''} chatKey=${chatKey} fname=${fname} delivery=${delivery}`);
  },

  async 'after-response'(ctx = {}) {
    const activeKey = ctx.sessionId || ctx.chatKey || ctx.chatId;
    if (!activeKey || !optionalActive.has(activeKey)) return;
    optionalActive.delete(activeKey);
    const resp = ctx.response;
    if (!resp || !resp.message) return;
    const txt = String(resp.message.content || '').trim();
    // [SILENT] → 置空内容，orchestrator 的成稿抢救判定为「什么都不发」
    if (txt === '[SILENT]') {
      resp.message.content = '';
      resp.message.tool_calls = undefined;
      return;
    }
    // 不投递轮次里她仍回了内容：**不强行清空**（wake 可能复用了正在进行的会话，
    // 那轮里也许有群友的真人消息，清空会把正常回复一起吞掉）。只留告警便于定位。
    const cfg = settings();
    if ((cfg.delivery || 'none') === 'none') {
      apiRef?.warn(`贴吧「不投递」轮次里她仍回了内容（${txt.slice(0, 40)}…），已按不投递放行发送 —— 提示词可能需要再看一眼`);
    }
  }
};
