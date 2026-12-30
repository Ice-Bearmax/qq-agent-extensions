// plugins/bili-scheduler/index.js —— B站定时刷站调度（确定性型）
//
// 这是 bili-digest 的「调度搭档」，承担 dsh-bili-subagent 里"到点塞触发语 + 谷时窗口 +
// 每日上限 + 最小间隔 + 两道硬门槛筛选"那部分确定性逻辑。它不碰 LLM：
//   1. activate 里起一个轻量 setInterval 只做"时间比较"（不联网、不花 token）；
//   2. 到点 → 把任务写进 DATA_DIR/bili-digest/pending.json（待办），并**自唤醒**
//      目标会话（§414，2026-11-20）：orchestrator.wake(target, {proactive:true})。
//      旧版只写待办、等人说话才搭车消费——主人拍一下它才去刷 B站，就是这个病。
//   3. before-llm-messages hook 里读待办：只在「本轮 taskMode==='bili-brush' 且投递目标一致」
//      时注入（2026-12-25 起绝不搭群普通会话的车）；自唤醒未消费即撤回，兜底 15 分钟过期。
//   4. 模型下一轮调用 bili_digest 完成真正的抓取与推送。
//
// 这样拆分的好处：硬筛选与节奏控制在插件层（省 token、稳定），"看什么、怎么安利"
// 留给模型（拟人）。范式同 opportunity-scheduler：定时器 + 文件待办 + hook 注入 + wake。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';
import { randInt, safeTimeout } from '../../src/util.js';
import { BoundedQueue } from '../../src/bounded-queue.js';
import { countWatchesToday, lastWatchAt } from '../../skills/bili-digest/run-log.js';
import { taskChatKey } from '../../src/task-session.js';

const STATE_FILE = path.join(DATA_DIR, 'bili-digest', 'scheduler-state.json');
const PENDING_FILE = path.join(DATA_DIR, 'bili-digest', 'pending.json');
const COOKIE_DIR = path.join(DATA_DIR, 'bili-digest');

/**
 * 有没有 B站登录态（2026-12-11）。
 *
 * 背景：13:30 那轮自动刷，登录态缺失 —— 连续看片成功（23 帧全看完），
 * 但点赞和锐评都返回「没有 B站登录态」，169.8k token 换回来一个「未投递」空轮。
 * 所以把这道闸挪到**排班之前**：没登录就不排班，一个 token 都不花。
 *
 * 只认 SESSDATA：bili_watch_like / bili_watch_comment 都靠它，缺了必失败；
 * 主文件无效时看备份（与 skills/bili-digest 的双写自愈口径一致）。
 */
export function hasBiliLogin(dir = COOKIE_DIR) {
  for (const f of ['cookies.json', 'cookies.bak.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, ''));
      if (/SESSDATA=[^;]{8,}/.test(String(j?.cookie || ''))) return true;
    } catch { /* 换下一个文件 */ }
  }
  return false;
}

// 待办过期时长：写下去 15 分钟还没被消费（自唤醒被闸门拦了/模型静默了）就作废。
// 不作废的话它会一直躺在 tick 的「有待办不重复触发」闸前，刷站从此哑掉。
const PENDING_TTL_MS = 15 * 60 * 1000;

let apiRef = null;
let timer = null;
const schedulerQueue = new BoundedQueue({ name: 'schedule-bili', concurrency: 1, maxPending: 4, timeoutMs: 30000 });
// chatKey -> { silent }：本轮刷站是否「不投递」。
// ⚠️ 2026-12-12：原来只存 true，after-response 里却直接引用 `silent` 变量（那是
// before-llm-messages 里的局部变量）→ 每次 after-response 都抛 ReferenceError，
// 会话收尾失败、卡在 running（15:54 那次卡死一小时就是它）。状态必须跟着 map 传下去。
const optionalActive = new Map();

function settings() {
  return (apiRef && typeof apiRef.config === 'function' && apiRef.config()) || {};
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
    apiRef?.warn('写调度状态失败：', e?.message);
  }
}

/** 谷时窗口：工作日 12-14 点、18 点-次日 9 点、周末全天。 */
function isOffpeak(d = new Date()) {
  const h = d.getHours();
  const day = d.getDay();
  if (day === 0 || day === 6) return true; // 周末全天
  if (h >= 12 && h < 14) return true;
  if (h >= 18 || h < 9) return true; // 夜间
  return false;
}

function writePending(cfg, targetChatKey) {
  const optional = cfg.sendMode !== '强制发消息';
  const ts = Date.now();
  const id = `${ts}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    fs.mkdirSync(path.dirname(PENDING_FILE), { recursive: true });
    fs.writeFileSync(
      PENDING_FILE,
      JSON.stringify({
        keyword: cfg.keyword || '今日热门',
        delivery: cfg.delivery || 'current',
        minPlay: cfg.minPlay ?? 0,
        minDays: cfg.minDays ?? 0,
        mode: optional ? 'optional' : 'forced',
        // 2026-11-23：刷站有两种做法 ——
        //   digest = 老行为：bili_digest 拉一轮原料，她写两句安利发群；
        //   watch  = 新行为：挑一个视频连续看完（bili_watch 全片采样），觉得有话就留言（bili_watch_comment），
        //            群里想安利再顺带说两句。主人要的是后者（每天 4 个）。
        watchMode: cfg.watchMode === 'watch' ? 'watch' : 'digest',
        // 投递目标：自唤醒要投递到哪个群就记哪个，对应 task 会话 hook 只在这个目标下注入。
        target: targetChatKey || '',
        id,
        ts
      }),
      'utf8'
    );
    return id;
  } catch (e) {
    apiRef?.warn('写待办失败：', e?.message);
    return 0;
  }
}

// ── 挑目标群（§414）─────────────────────────────────────────────────
// 自唤醒必须有明确的投递目标，否则待办写下了却不知道该让模型在哪儿说话。
// 口径：显式配置 targetChatKey 优先（主人想固定发某个群）；否则在已知会话里
// 挑「最近还有人说话」的群——发到 6 小时没人吱声的死群里，拟人感全无。
// 挑不到（没有群 / 全都太冷清 / 拿不到 store）返回 ''，调用方退回旧行为。
const GROUP_ACTIVE_WINDOW_MS = 6 * 60 * 60 * 1000;

function pickTargetChatKey(cfg, orch) {
  const explicit = String(cfg.targetChatKey || '').trim();
  if (explicit) return explicit;
  let chats = [];
  try { chats = (orch?.store?.listChats?.() || []).map(String); } catch { chats = []; }
  const groups = chats.filter((k) => String(k).startsWith('group:'));
  if (!groups.length) return '';
  // 按最近一条消息时间倒序，只考虑 6 小时内活跃过的；都没活跃就取最近那条（宁可发冷群也不哑掉）
  const metas = groups
    .map((k) => { try { return orch.store.getChatMeta(k); } catch { return null; } })
    .filter(Boolean);
  if (!metas.length) return '';
  metas.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  const recent = metas.find((m) => Date.now() - (m.lastTs || 0) <= GROUP_ACTIVE_WINDOW_MS);
  return (recent || metas[0]).chatKey;
}

// ── 每日配额与间隔的口径（2026-11-24 改，主人：「按实际看的次数来算」）──────────
// 旧口径：tick 写待办就 todayRuns+1。实测 2026-11-24 排班 4 次，真正看完只有 2 次
// （另两次 wake 被闸门拦下、待办 15 分钟过期作废），配额却已算满 4/4，当天再也刷不了。
// 现在：
//   · watch 模式 → 数 watched.jsonl 里「真的拿到帧」的条数（skills/bili-digest/run-log.js）；
//   · digest 模式 → 数排班次数（digest 没有「看」这个动作，只能按次计）。
// 间隔同理：watch 模式按「上次真的看完」算，没看成的那些不该把下一次推到 4 小时后。
function quotasToday(cfg, st) {
  if (cfg.watchMode === 'watch') return countWatchesToday();
  const today = new Date().toDateString();
  return st.today === today ? st.todayRuns || 0 : 0;
}

function lastActivityAt(cfg, st) {
  if (cfg.watchMode === 'watch') return lastWatchAt() || 0;
  return st.lastRun || 0;
}

function estimateNext(cfg, st) {
  const last = lastActivityAt(cfg, st);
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
  const runsToday = quotasToday(cfg, st);
  let summary = cfg.enabled
    ? cfg.scheduleMode === 'manual'
      ? '已启用（仅手动触发）'
      : '自动刷已启用'
    : '未启用（仅手动触发）';
  let nextRun = '—';
  if (cfg.enabled && cfg.scheduleMode !== 'manual') nextRun = estimateNext(cfg, st);
  return {
    summary,
    nextRun,
    todayRuns: runsToday,
    maxRunsPerDay: cfg.maxRunsPerDay,
    countedBy: cfg.watchMode === 'watch' ? '实际看完的部数' : '排班次数',
    enabled: Boolean(cfg.enabled),
    mode: cfg.scheduleMode,
  };
}

// 周期检查：到点就写待办（不联网、不花 token）
function tick() {
  const cfg = settings();
  // 跳过原因也留痕（2026-12-11）：之前只有「排班」才写日志，于是「插件 active、
  // 定时器在跑、就是不看片」这种情况完全查不出来 —— 是 enabled 关了？还是待办堵着？
  // 一天最多百来行，比"再翻会话文件倒推"便宜。
  if (!cfg || !cfg.enabled || cfg.scheduleMode === 'manual') {
    logLine(`tick 跳过：enabled=${String(cfg?.enabled)} mode=${String(cfg?.scheduleMode)}`);
    return;
  }
  if (fs.existsSync(PENDING_FILE)) {
    logLine('tick 跳过：有待办未被消费（等它被 hook 消费或 15 分钟过期）');
    return; // 有待办没消费，不重复触发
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
  // 每日上限：0 = 不设上限（2026-12-11 主人要求「每天不设上限」）。
  // ⚠️ 旧写法 `quotas >= maxRunsPerDay` 在 0 时是 `0 >= 0` 恒真 → 一次都不会刷。
  // 所以必须先把 0 解释成「没设上限」，再比较；负数/非数字一律按 0（不限）兜底。
  const cap = Math.max(0, Number(cfg.maxRunsPerDay) || 0);
  const runs = quotasToday(cfg, st);
  if (cap > 0 && runs >= cap) {
    logLine(`tick 跳过：今天已看 ${runs} 部，到上限 ${cap}`);
    return;
  }
  const sinceMin = (Date.now() - lastActivityAt(cfg, st)) / 60000;
  if (sinceMin < cfg.minIntervalMin) {
    logLine(`tick 跳过：距上次看完 ${Math.round(sinceMin)} 分钟，未到 ${cfg.minIntervalMin} 分钟间隔`);
    return;
  }

  // 登录态前置（2026-12-11）：连续看片这档要做「点赞 + 锐评」，两步都依赖 SESSDATA。
  // 以前没有这道闸，登录态掉了照样排班，结果看片把帧全采完、点赞/锐评双双失败，
  // 十几万 token 换一个空轮。看片本身不需要登录，但这个档位的产出全都需要。
  if (cfg.watchMode === 'watch' && !hasBiliLogin()) {
    logLine('tick 跳过：B站未登录（cookies 里没有 SESSDATA），本轮不排班 —— 看片能看，点赞/锐评必失败，等扫码登录');
    return;
  }

  // 挑目标群 + 写待办 + 自唤醒（§414）。三步顺序有讲究：
  //   · 先挑 target 再写待办：待办里要带上 target，hook 靠它判断「这轮该不该注入」。
  //   · 先写待办再 wake：wake 触发的那轮会话会经过 hook，待办必须已经躺在那儿；
  //     反过来的话 hook 读不到、触发语注入不了，模型这一轮就白白空跑。
  //   · wake 是 fire-and-forget：它内部有档位闸 / 睡眠闸 / 并发闸 / 自说自话闸，
  //     被拦住是正常的（比如群在 4 档下、或者模型正在回复别人），不 await、不重试。
  //     待办若没被本轮任务会话消费，wake 结束后立即撤回（不再等下一轮群对话搭车）。
  const orch = apiRef?.orchestrator;
  const target = pickTargetChatKey(cfg, orch);
  if (!target) {
    logLine('tick 跳过：没挑到目标群（无已知会话 / store 不可读），本轮不写待办（不搭群会话的车）');
    return;
  }
  const prevLastRun = st.lastRun || 0;
  const prevTodayRuns = st.todayRuns || 0;
  const pendingId = writePending(cfg, target);
  // lastRun 只作为「上次排班时间」留痕（排查用）；配额与间隔已经不吃它了 ——
  // watch 模式下真正算数的是 watched.jsonl 里看完的那几部。
  st.lastRun = Date.now();
  if (cfg.watchMode !== 'watch') {
    // digest 模式没有「看」这个动作，只能按排班次数计
    st.todayRuns = (st.todayRuns || 0) + 1;
  }
  saveState(st);

  // 2026-12-25：自唤醒未消费待办（撞群 runningChats / 闸门提前 return）立即撤回并回退
  // 排班状态，杜绝残留 pending 被目标群随后的普通会话搭车消费（@ 消息被看片任务抢占）。
  let withdrawn = false;
  const withdrawUnconsumed = () => {
    if (withdrawn || !pendingId) return;
    withdrawn = true;
    try {
      if (!fs.existsSync(PENDING_FILE)) return; // 已被任务会话 hook 正常消费
      const cur = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
      if (cur.id !== pendingId) return;
      fs.unlinkSync(PENDING_FILE);
      const curSt = loadState();
      curSt.lastRun = prevLastRun;
      curSt.todayRuns = prevTodayRuns;
      saveState(curSt);
      logLine('自唤醒未消费待办（目标群忙碌/并发或闸门拦截），已撤回待办，不留给群会话搭车');
    } catch (e) {
      apiRef?.warn?.('B站刷站撤回未消费待办失败：' + (e?.message || e));
    }
  };

  logLine(`排班 target=${target}｜今日已看 ${quotasToday(cfg, st)}/${cap > 0 ? cap : '不限'}`);
  if (orch && typeof orch.wake === 'function') {
    // 2026-12-21：刷站走内部任务会话（task:bili-brush），不再把整份群提示词/群历史
    // 带进模型；taskTarget 仍是待办里记录的目标群 —— 门禁、并发、发送、去重都按它生效，
    // 因此不需要打开 tools.crossChatSend。
    const taskKey = taskChatKey('bili-brush');
    const handle = schedulerQueue.submit(`bili:wake:${target}`, () => orch.wake(taskKey, {
      proactive: true, cause: 'bili-brush', taskMode: 'bili-brush', taskTarget: target
    }), { chatKey: target, timeoutMs: 30000 });
    if (handle.status === 'full' || !handle.promise) {
      withdrawUnconsumed();
      apiRef?.warn(`B站刷站后台队列已满或未入队，本轮不自唤醒 ${target}（已撤回待办）`);
    } else {
      handle.promise
        .then(() => { withdrawUnconsumed(); })
        .catch((e) => apiRef?.warn(`B站刷站自唤醒 ${target} 出错：`, e?.message));
    }
    apiRef?.log(`已写入 B站刷站待办，自唤醒 ${taskKey}（投递 ${target}）`);
  } else {
    withdrawUnconsumed();
    apiRef?.warn('B站刷站拿不到 orchestrator.wake，本轮放弃（已撤回待办，不再留给群会话搭车）');
  }
}

// 事件留痕：插件的 console.log 不进主日志，出了问题只能靠这个文件复盘。
// 记三件事：定时器启动、每次排班（带今日已看数）、sweep 作废。
// 2026-11-24 教训：之前只有「定时器启动」，主人问「刷了几次」我得翻会话文件倒推。
function logLine(msg) {
  try {
    fs.mkdirSync(path.join(DATA_DIR, 'bili-digest'), { recursive: true });
    fs.appendFileSync(
      path.join(DATA_DIR, 'bili-digest', 'scheduler.log'),
      `${new Date().toLocaleString('zh-CN')} ${msg}\n`,
      'utf8'
    );
  } catch { /* 记录失败不影响功能 */ }
}

function startTimer() {
  if (timer) return;
  // 记一行「定时器已起」：热重载最典型的故障就是「插件 active 但 timer 早被 deactivate
  // 清掉」—— 排查「怎么不自动刷了」先看它。
  logLine('定时器启动（setup 或 activate）');
  scheduleTick();
}

// 递归 setTimeout 而非 setInterval：间隔必须随机，固定周期检查会像闹钟。
// 在 base 检查周期上下浮动 ±50% 作为本次检查间隔（不小于 minIntervalMin 量级），
// 其余硬筛选（谷时窗口 / 每天上限 / 最小间隔）仍由 tick 内部把关。
//
// ⚠️ 2026-11-13 修：`hi` 的 `* 60000` 曾经落在 Math.max **外面** ——
//    `Math.max(lo + 60000, Math.round(base * 1.6)) * 60000`
//    配置 checkIntervalMin=120 时算出 262,800,000,000 ms（3042 天），
//    超 setTimeout 上限 122 倍 → Node 静默改成 1 毫秒 → 99.18% 的掷值溢出
//    → 每次 1ms 热循环（tick 四道 return 拦得住发送，但拦不住重排）。
//    实测 2026-11-12 一天 6773 条 TimeoutOverflowWarning。
//    正确语义是「在 72~192 分钟之间随机」，乘数必须跟着 Math.round 走。
function scheduleTick() {
  if (timer) clearTimeout(timer);
  const cfg = settings();
  const base = Math.max(1, Number(cfg.checkIntervalMin) || 5);
  // 下界：base × 0.6 分钟，但不低于 1 分钟
  const lo = Math.max(1, Math.round(base * 0.6)) * 60000;
  // 上界：base × 1.6 分钟，但不低于下界 + 1 分钟。乘数在括号内。
  const hi = Math.max(lo + 60000, Math.round(base * 1.6) * 60000);
  const delay = randInt(lo, hi);
  timer = safeTimeout(() => {
    try { tick(); } finally { scheduleTick(); }
  }, delay, { label: 'bili-scheduler.tick', unref: true, warn: (m) => apiRef?.warn?.(m), error: (m) => apiRef?.warn?.(m) });
}

function stopTimer() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

// ── 过期待办兜底清扫（§414）─────────────────────────────────────────
// hook 只在「有会话来了」时才跑。半夜群里没人说话，过期待办就一直躺在文件里，
// 挡在 tick 的「fs.existsSync(PENDING_FILE) 就 return」闸前 → 刷站从此哑掉，
// 直到第二天有人说话才被 hook 清掉。sweep 是独立轻量定时器，专管这件事：
// 不联网、不花 token，每 5 分钟看一眼文件，过期就删。
let sweepTimer = null;

function sweepExpiredPending() {
  if (!fs.existsSync(PENDING_FILE)) return;
  let p;
  try {
    p = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
  } catch {
    // 半截文件（写入中断）也清掉，否则同样堵死 tick
    try { fs.unlinkSync(PENDING_FILE); } catch { /* 忽略 */ }
    return;
  }
  if (Date.now() - (p.ts || 0) > PENDING_TTL_MS) {
    try { fs.unlinkSync(PENDING_FILE); } catch { /* 忽略 */ }
    apiRef?.log('sweep：清掉过期的 B站刷站待办（hook 长时间没机会跑）');
  }
}

function startSweep() {
  if (sweepTimer) return;
  // 5 分钟一查，比 PENDING_TTL_MS（15 分钟）短得多，够及时
  sweepTimer = safeTimeout(function sweep() {
    try { sweepExpiredPending(); } finally {
      sweepTimer = safeTimeout(sweep, 5 * 60000, { label: 'bili-scheduler.sweep', unref: true, warn: (m) => apiRef?.warn?.(m), error: (m) => apiRef?.warn?.(m) });
    }
  }, 5 * 60000, { label: 'bili-scheduler.sweep', unref: true, warn: (m) => apiRef?.warn?.(m), error: (m) => apiRef?.warn?.(m) });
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
  // ⚠️ 定时器在这里就起，不能只靠 activate（2026-11-23 实测）：热重载（改文件/重扫）
  // 只重跑 setup + register，**不调 activate** —— 只挂在 activate 上的话，改一次源码
  // 定时器就被 deactivate 清掉且永不重启，表现为「插件显示 active 却再也不自动刷」。
  // startTimer/startSweep 都是幂等的（内部 if (timer) return），重复调用安全。
  // 是否真的触发刷站由 tick 里的 cfg.enabled / 谷时窗口 / 每日上限把关，这里只管把表跑起来。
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

// 提供给 bili-digest 的 bili_status 读取（软依赖）
export const providers = {
  'bili.duty-status': () => buildStatus()
};

// 内部函数导出（仅测试用，范式同 opportunity-scheduler 导出 scopeTargets 等）。
// tick 不经 timer 也能驱动，否则测试要等真实 1 分钟间隔。
export { tick, pickTargetChatKey, sweepExpiredPending };

// 会话处理流程里注入触发语：读到待办就把"该刷 B站了"塞进模型上下文。
// §414：待办带了 target，只在「本轮会话 == target」时注入——
// 不再搭陌生会话的车（旧版谁先说话就在谁的群里刷站，主人才会说"拍一下才开始看B站"）。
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
    // 过期待办作废：写下去 PENDING_TTL_MS 还没被消费（自唤醒被闸门拦了 / 模型静默了），
    // 留着只会一直挡在 tick 的「有待办不重复触发」闸前，让刷站从此哑掉。
    // 由 hook 判一次 + sweep 定时兜底（hook 只有会话来了才跑，半夜没人说话时靠 sweep 清）。
    if (Date.now() - (p.ts || 0) > PENDING_TTL_MS) {
      try { fs.unlinkSync(PENDING_FILE); } catch { /* 删除失败下次再试 */ }
      apiRef?.log('B站刷站待办已过期（15 分钟没被消费），作废丢弃');
      return;
    }
    // 会话匹配：待办带了 target 就只认 target；没带 target 的旧待办保持旧行为（搭任意会话的车）。
    // 匹配不上就直接返回——既不消费待办、也不注入，让它在文件里继续等它自己的目标会话。
    // 会话身份硬闸（2026-12-25）：只认 bili-brush 任务会话。
    // ctx.chatKey 在任务会话里也被编排层写成了目标群，必须看 taskMode 区分；
    // 群普通会话（taskMode=''）即便 chatKey===target 也绝不注入、不消费。
    if (ctx.taskMode !== 'bili-brush') return;
    const target = String(p.target || '').trim();
    if (target && chatKey && String(chatKey) !== target) return;
    try {
      fs.unlinkSync(PENDING_FILE);
    } catch { /* 删除失败下次再试 */ }
    const kw = p.keyword || '今日热门';
    const delivery = p.delivery || 'current';
    // ── 不投递（2026-12-11 主人：「可以选择不投递，默认不投递」）──
    // none = 这轮只做「看片 / 点赞 / 锐评」这些**内部动作**，不往群里也不往空间发任何消息。
    // 和「可发可不发」的区别：可发可不发是她自己判断说不说；不投递是**根本没这一步**。
    const silent = delivery === 'none';
    const toWhere = delivery === 'qzone' ? '空间' : '群里';
    const optional = p.mode === 'optional';
    const watchMode = p.watchMode === 'watch' ? 'watch' : 'digest';
    // 触发语只说"去刷"，不说"写摘要发出去" —— 早先写成「写出看点发到群里」，
    // 模型就照着工具的模板念，群里每次一模一样的播报腔。现在强调讲人话。
    //
    // 「别复述内容」这条是 2026-10-31 加的：主人说"刷站不是让他总结"。
    // 实测模型拿到原料后一路把视频从头讲到尾（"大象踩塌白蚁巢…结果擦出个小水坑，
    // 一群虫子跑去安家"），讲完人家就不用点开了。刷站是安利，不是写观后感。
    let text;
    if (watchMode === 'watch') {
      // ── 连续看一个视频 +（有想法才）留言（2026-11-23 主人指定，每天 4 个）──
      // 顺序写死：先搜选题、再连续看、再决定留不留言、最后才决定群里说不说。
      // 留言是公开可见的，所以强调"你写的、像真人随口一句"，并明确允许不留。
      text =
        `【系统提示·B站自动刷】这轮是「认真看一个视频」，按顺序做，别跳步：\n` +
        `① 选题：调用 bili-digest__bili_search（keyword=${kw}），从结果里挑一个视频，` +
        `优先挑今天还没刷过、也没在群里发过的；\n` +
        `② 看片：调用 bili-watch__bili_watch（bvid=选中的 BV 号/链接），它会按固定步长把整段视频连续采样给你` +
        `（不是均匀抽几张），并把字幕或音轨转写的说话内容一并附上 —— 画面和声音一起从头到尾看完再说话；\n` +
        `③ 点赞：**每看完一部就点赞**，调用 bili-watch__bili_watch_like（aid=bili_watch 返回里的 aid）。` +
        `这是看完的基本礼貌，不用问、不用征得谁同意；同一个视频点过一次就别再点；\n` +
        `④ 锐评：看完真心有话想说，调用 bili-watch__bili_watch_comment` +
        // 2026-12-11 主人：「评论字数限制在20字内」。工具层已硬卡 20 字（超了直接返回错误，
        // 白烧一次调用），所以提示词这里先说清楚，让她一次写对 —— 20 字只够一句判断，
        // 写不了"哪里好加哪里不行"的完整评述，措辞要按这个长度重写。
        // 2026-12-23 主人放宽：20–30 字（上限 30），允许一句判断带一个细节，避免 20 字硬凑对仗金句。
        `（aid=bili_watch 返回里的 aid，text=**20–30 字**的一句话，上限 30 字，超了工具会拒收）—— 要**锐评**，不是客套夸。` +
        `一句判断带一个具体细节（一个镜头/一句台词/一个节奏问题）直接说，像真人随口吐槽，别凑对仗金句；` +
        `别写「这期真不错」「感谢分享」这种没信息量的客套；` +
        `只针对作品本身，不骂人、不阴阳 UP 主、不带节奏；没什么想说的就别留，别为交差硬凑；\n` +
        `⚠️ ④ 若返回「已到上限」（今天留言+回复合计已到上限），立刻调 finish 结束本轮，不要换视频重试 —— 额度到顶换视频也没用；\n` +
        // 2026-12-11：登录态掉了的时候，③④ 会返回「没有 B站登录态」。不写这句她会
        // 继续换片重试、把整轮烧完。明确「这步失败就整轮结束」，别在坏掉的通道上打转。
        `⚠️ ③ 或 ④ 只要返回「没有 B站登录态」「-101」这类未登录错误，立刻调 finish 说一句没登录，` +
        `整轮结束 —— 不要重试、不要换一个视频接着看，登录是主人那边扫码才能修的；\n` +
        (silent
          ? `⑤ 不投递：这轮**只看不发** —— ①~④ 做完就结束，不要往群里发任何消息、不要调发送类工具。`
          : `⑤ 开口：觉得值得安利就${toWhere}说两句——说清这是什么、为什么值得看就够了，` +
            `别把内容从头讲到尾、别剧透、别报播放量。`);
    } else {
      text = silent
        ? `【系统提示·B站自动刷】用 bili_digest 刷一站（keyword=${kw}），**只看不发**：` +
          `拿到原料自己看完就行，不要往群里发任何消息、不要调发送类工具。`
        : `【系统提示·B站自动刷】用 bili_digest 刷一站（keyword=${kw}）。` +
          `拿到原料后自己判断：有真觉得值得看的，就像刚刷完站那样跟${toWhere}说两句——说清这是什么、` +
          `为什么值得看就够了，别把内容从头讲到尾、别剧透，别按条罗列、别报播放量；`;
    }
    if (silent) {
      // 不投递模式：连「说不说」都不该由她判断，直接告诉她这轮没有"开口"这回事。
      // 仍然要 [SILENT]：模型总得回点什么，回 [SILENT] 后 after-response 会把内容置空、
      // orchestrator 的成稿抢救判定为「什么都不发」。
      text +=
        `\n\n这轮是「不投递」模式：**不要往任何地方发消息**（群里、空间都不发），` +
        `也不要调用 bili_post_qzone 之类的发送工具。看片 / 点赞 / 锐评照常做 —— ` +
        `不投递只影响"说不说"，不影响"看不看"。做完**只回复 [SILENT] 四个字符**，系统会保持安静。`;
    } else if (optional) {
      // 「可发可不发」模式（默认）：把"不说"写成正解之一，并用 [SILENT] 协议让模型能真正静默。
      // 热门榜经常一整天没什么新鲜的，硬凑一句反而像打卡。
      text +=
        `都不值得讲就别说话。` +
        (delivery === 'qzone'
          ? '这次发空间：你自己写好正文，再用 bili_post_qzone 发，别把群里那段原样搬过去。'
          : '') +
        `\n\n这轮是「可发可不发」模式：你**真的可以什么都不发**。刷完觉得没啥值得安利的，` +
        `就**只回复 [SILENT] 四个字符**（不要调用任何发送工具），系统会保持安静、不发出任何消息；` +
        `有真想说的再正常回。别为了交差硬凑一句。` +
        // 看片模式额外说明：留言可以不发、群也可以不发，两件事各自独立。
        (watchMode === 'watch'
          ? `\n（看片模式下，「不发群消息」和「不留评论」是两件独立的事：可以留言但群里不说，也可以群里聊但没留言。）`
          : '');
    } else {
      // 「强制发消息」模式：刷到了就必须发一条，不空着。
      text +=
        `这轮是「强制发消息」模式：只要刷到了，就一定要发一条到${toWhere}` +
        `（没啥值得说的也得编一句简单的，不能空着）。` +
        (delivery === 'qzone'
          ? '这次发空间：你自己写好正文，再用 bili_post_qzone 发，别把群里那段原样搬过去。'
          : '');
    }
    const activeKey = ctx.sessionId || ctx.chatKey || ctx.chatId;
    if (optional || silent) {
      if (activeKey) optionalActive.set(activeKey, { silent: Boolean(silent) });
    }
    ctx.messages.push({ role: 'user', content: text });
  },
  async 'after-response'(ctx = {}) {
    const activeKey = ctx.sessionId || ctx.chatKey || ctx.chatId;
    if (!activeKey || !optionalActive.has(activeKey)) return;
    const state = optionalActive.get(activeKey) || {};
    const silent = state.silent === true;
    optionalActive.delete(activeKey);
    const resp = ctx.response;
    if (!resp || !resp.message) return;
    const txt = String(resp.message.content || '').trim();
    // 「可发可不发」/「不投递」模式下她若决定不发，只回 [SILENT]；置空内容后
    // orchestrator 的成稿抢救（rescueUnsentReply: if(!body) return []）会判定为「什么都不发」。
    if (txt === '[SILENT]') {
      resp.message.content = '';
      resp.message.tool_calls = undefined;
      return;
    }
    // 不投递模式下她没按 [SILENT] 来：**不强行清空**内容 —— wake 可能复用了一个正在进行的
    // 会话（那轮里也可能有群友的真人消息，清空会把正常回复一起吞掉）。只留一条告警，
    // 让人能看出「不投递没生效」，而不是静默地说话又查不出原因。
    if (silent) {
      apiRef?.warn(`B站刷站「不投递」轮次里她仍回了内容（${txt.slice(0, 40)}…），已按不投递放行发送 —— 提示词可能需要再看一眼`);
    }
  }
};
