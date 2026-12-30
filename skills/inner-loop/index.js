// 「生活线·后台念头」技能 —— 只做三件轻活：
//   ① 每轮注入一段动态提示词（此刻在干嘛），纯本地规则，零 token；
//   ② 给模型/主人两个工具：看状态、手动想一下；
//   ③ 心跳里的后台念头由 orchestrator 调同一个 src/inner-loop.js，技能不另起定时器。
//   ④ 对外提供 `proactive.thought` 能力：把**此刻真实产生的念头**递给主动开口的动机位
//      （2026-11-17 §357）。
//
// ⚠️ 配置统一读 getConfig().proactive.innerLoop —— 与 orchestrator 同源，
//    POST /api/config 即时生效；技能自己的 settings 留空，避免「两个开关打架」（§1）。
// ⚠️ 装上不等于启用：enabled 默认 false，此时连动态提示段都不注入，线上行为逐字不变。

import fs from 'node:fs';
import path from 'node:path';
import { getConfig, DATA_DIR } from '../../src/config.js';
import {
  lifePhase, lifeLine, innerLoopState, runInnerLoop, makeCheapCaller, withDefaults
} from '../../src/inner-loop.js';
import { agendaLedger } from '../../src/self-agenda.js';
import { currentProviders } from '../../src/providers.js';

let log = () => {};
let warn = () => {};

/** 念头投递台账：记录某个念头在哪天、向哪些会话讲过（防跨群复述）。 */
const USED_FILE = path.join(DATA_DIR, 'proactive-thoughts', 'used.json');

/**
 * 读念头投递台账。
 * 形状：{ version:1, day:'YYYY-MM-DD', used:{ [thoughtHash]: { text, chats:[chatKey], at } } }
 */
function readUsed(now = Date.now()) {
  try {
    const raw = fs.readFileSync(USED_FILE, 'utf8');
    const j = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    const day = localDay(now);
    // 换天就重置（念头本来就是"今天此刻"的东西，昨天的念头不该拿来防今天的重复）
    if (String(j?.day || '') !== day) return { version: 1, day, used: {} };
    return { version: 1, day, used: (j?.used && typeof j.used === 'object') ? j.used : {} };
  } catch {
    return { version: 1, day: localDay(now), used: {} };
  }
}

/** 写台账（原子：tmp + rename）。失败一律吞掉 —— 去重是加分项，不能挡住开口。 */
function writeUsed(db) {
  try {
    const dir = path.dirname(USED_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${USED_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1), 'utf8');
    fs.renameSync(tmp, USED_FILE);
  } catch (error) {
    warn('念头投递台账写盘失败', error);
  }
}

function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 念头 → 稳定的短键（同一句话不同标点算同一句）。 */
function thoughtKey(text) {
  return String(text || '').replace(/[\s，。！？、,.!?…~～"'"'（）()]/g, '').slice(0, 40);
}

function cfg() {
  try {
    return withDefaults(getConfig()?.proactive?.innerLoop || {});
  } catch {
    return withDefaults({});
  }
}

function ok(content) { return { content }; }
function err(content) { return { content, isError: true }; }
function clean(v, n = 80) { return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n); }

export function setup(api = {}) {
  log = typeof api.log === 'function' ? api.log : () => {};
  warn = typeof api.warn === 'function' ? api.warn : () => {};
  if (typeof api.registerTool === 'function') {
    api.registerTool(toolStatus());
    api.registerTool(toolThink());
  }
}

/**
 * 对外能力：`proactive.thought`
 *
 * 主动开口（冷场动机）时，内核会来要一句"此刻真实的念头"当开口由头。
 * 返回空串 = 没有可用念头（内核会退回它自己的其他源或默认句）。
 *
 * ── 为什么需要这个能力（2026-11-17 §357 真机证据）──────────────────
 * 连续 3 天 21 次主动开口**全部走"冷场"默认句**，动机三源（日记/热梗/回忆）
 * 全返回空；而模型又被系统提示要求"起头要有具体的念头（「刚泡了杯咖啡」）"，
 * 于是**现场编**：
 *   07:21 向 A 群「早啊，牙膏挤多了嘴里全是泡沫…」
 *   07:35 向 B 群「牙膏挤多了，嘴里全是泡沫…」
 * 而 inner-loop 07:08 明明产出了真实念头「牙膏挤多了，感觉嘴里全是泡沫。」——
 * 一个字都没进 prompt。这个能力就是把那句话递过去。
 *
 * ── 去重（跨群复述）────────────────────────────────────────────────
 * 念头是**全局一份**（state.json 无 chatKey），所以 A 群说过的、B 群还会再说。
 * 台账按「当天 + 念头键 + 已投递的会话」记录：同一句当天最多投给 2 个会话，
 * 且同一会话当天只投一次。这样既保留"真的想跟两个群都聊聊"的余地，
 * 又不会出现两分钟内两个群说同一句话。
 */
export const providers = {
  'proactive.thought'(context = {}) {
    try {
      const c = cfg();
      // 没开生活线 = 没有念头可谈。返回空串让内核走别的源，行为与从前一致。
      if (c.enabled !== true) return '';
      const chatKey = String(context?.chatKey || '').trim();
      const st = innerLoopState.load();
      const thought = clean(st?.lastThought || '', 60);
      if (!thought) return '';

      const now = Number(context?.now) || Date.now();
      const db = readUsed(now);
      const key = thoughtKey(thought);
      const rec = db.used[key];

      // 同一会话当天已经投过这句 → 不再投（她已经在那个群说过了）
      if (rec && Array.isArray(rec.chats) && chatKey && rec.chats.includes(chatKey)) return '';
      // 当天已投给 2 个会话 → 不再投（避免"同一句话传遍所有群"）
      const MAX_CHATS_PER_THOUGHT = 2;
      if (rec && Array.isArray(rec.chats) && rec.chats.length >= MAX_CHATS_PER_THOUGHT) return '';

      // 记账（投递即占用；即使这一轮模型最后选择不说，也不该转头去另一个群说同一句）
      if (chatKey) {
        if (!db.used[key]) db.used[key] = { text: thought, chats: [], at: now };
        if (!db.used[key].chats.includes(chatKey)) db.used[key].chats.push(chatKey);
        db.used[key].at = now;
        writeUsed(db);
      }
      return thought;
    } catch (error) {
      // 旁路纪律：念头取不到绝不影响开口 —— 返回空串，内核会走别的源
      warn('proactive.thought 失败', error);
      return '';
    }
  }
};

/**
 * 动态提示段。manager.js 会自动标 dynamic:true → prompt.js 的 sortSkillSections
 * 把动态段恒排最后，静态前缀不会因为这段每轮变化而失去缓存（§206）。
 */
export function promptSections() {
  const c = cfg();
  if (c.enabled !== true) return [];
  try {
    const phase = lifePhase();
    const st = innerLoopState.load();
    const line = lifeLine(phase, st.lastThought);
    if (!line) return [];
    return [{
      id: 'inner-loop-now',
      title: '此刻·生活线',
      priority: 30,
      content: `【此刻·生活线】${line}\n别把它当话题，也别每轮都提。`
    }];
  } catch (error) {
    warn('inner-loop promptSections 失败', error);
    return [];
  }
}

function toolStatus() {
  return {
    id: 'inner_loop_status',
    name: '生活线·看看此刻',
    description: '看看自己现在是什么时段、正在干嘛、刚冒出过什么念头，以及今天用掉几次后台思考配额。纯本地读取，不花 token。',
    category: 'utility',
    icon: '🕰️',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const c = cfg();
      if (c.enabled !== true) return ok('生活线这层现在没开（配置 proactive.innerLoop.enabled）。');
      try {
        const p = lifePhase();
        const st = innerLoopState.load();
        const lines = [
          `现在：${p.weekend ? '周末' : (p.holiday || '工作日')}${p.label}，你${p.activity}`,
          `今天后台念头：${st.callsToday}/${c.llm.maxCallsPerDay} 次，写进小本本：${st.agendaToday}/${c.agenda.maxPerDay} 条`,
          st.lastThought ? `刚冒出来的念头：${st.lastThought}` : '暂时还没冒出什么念头',
          st.lastError ? `（上次后台调用出过错：${st.lastError}）` : ''
        ].filter(Boolean);
        return ok(lines.join('\n'));
      } catch (error) {
        return err(`读生活线状态失败：${error?.message ?? error}`);
      }
    }
  };
}

function toolThink() {
  return {
    id: 'inner_loop_think',
    name: '生活线·自己想一下',
    description: '现在就让自己走神一下：用低成本模型生成一句此刻的念头，能提炼出具体小事时记进小本本。受冷却和每日上限约束，刚想过会直接告诉你要等会儿。没配低价模型时纯规则运行、不花 token。',
    category: 'utility',
    icon: '💭',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(ctx = {}) {
      const c = cfg();
      if (c.enabled !== true) return ok('生活线这层现在没开，没去想。');
      try {
        const r = await runInnerLoop({
          cfg: c,
          now: Date.now(),
          state: innerLoopState,
          ledger: agendaLedger,
          callLlm: makeCheapCaller(),
          providers: currentProviders(),
          chatKey: clean(ctx.chatKey || '', 60),
          roll: Math.random()
        });
        if (!r.called) {
          const why = {
            disabled: '没开', sleep: '这会儿在睡觉', 'no-model': '没配低价模型（纯规则运行）',
            'daily-cap': '今天想够了', cooldown: '刚想过，等会儿再说',
            'endpoint-no-provider': '低价模型的提供商没找到',
            'endpoint-provider-incomplete': '那个提供商缺端点或密钥',
            'call-failed': `后台调用没成（${r.error || '未知'}）`
          }[r.reason] || r.reason;
          return ok(`这轮没去想：${why}。`);
        }
        if (!r.thought?.ok) return ok('走神了一下，没想出什么能说的。');
        const tail = r.agendaItem ? `顺手记进小本本了：${r.agendaItem.text}` : '没往小本本里记（不值得或今天记够了）。';
        return ok(`刚冒出一句：${r.thought.mood}\n${tail}`);
      } catch (error) {
        // 旁路：想不出来绝不能把一轮会话搞崩
        warn('inner_loop_think 失败', error);
        return ok('这会儿没想出什么。');
      }
    }
  };
}
