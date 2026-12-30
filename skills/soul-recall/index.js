// 夜记回溯（soul-recall）—— 把灵魂层的"夜里记"包成模型能主动调的工具。
//
// ── 为什么在 skills/（LLM 型）而不是 plugins/（确定性型）──────────────────
//   「现在该不该翻自己写过的回顾」只能读懂人话判断：有人在问「你这几天是不是不高兴」
//   要翻，有人在聊别的就不用翻。用 if 写不出来，也不必每轮都翻。
//   所以：插件负责**每天夜里写 + 每轮注入一句**；这里只负责「它想回忆的时候真的翻得到」。
//
// ── 与插件的接法 ──────────────────────────────────────────────────────
//   不 import 实现，只按能力名取：plugins/soul 暴露 soul.narrative，
//   manifest 里 requires 声明硬依赖 —— 插件被关掉时工具自动显示「依赖未就绪」，
//   不会留一个永远返回空结果的幽灵工具。
//
// ── 和 diary（日记本）的分工 ──────────────────────────────────────────
//   日记 = 白天随手写的，短、主观、想写才写；
//   夜记 = 夜里回看整天写的一篇，长、连贯、每天都有（只要它那天说过话）。
//   两个都留着，不合并：一个是"当时的我"，一个是"回头看那时的我"。

const CAP = 'soul.narrative';
const DEFAULTS = { defaultDays: 3, maxChars: 1200 };
const OUT_MAX = 2400;

let capability = () => undefined;
let hasCapability = () => false;
let cfgFn = null;
let warn = () => {};

function cfg() {
  try {
    const c = cfgFn ? cfgFn() : null;
    return { ...DEFAULTS, ...(c && typeof c === 'object' ? c : {}) };
  } catch {
    return { ...DEFAULTS };
  }
}

function str(v, max = 40) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function num(v, fallback, min, max) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 能力是否通了（插件没开时别硬跑）。 */
function ready() {
  try {
    if (typeof hasCapability === 'function' && hasCapability(CAP)) return true;
  } catch { /* 落到下面的探测 */ }
  try {
    return capability(CAP) !== undefined;
  } catch {
    return false;
  }
}

function callCap(args) {
  try {
    return capability(CAP, args);
  } catch (error) {
    warn(`调用 ${CAP} 失败：${error?.message ?? error}`);
    return undefined;
  }
}

/** 去掉 markdown 头部/尾部，只留正文 —— 模型读元信息没用，还占上下文。 */
function bodyOf(md, maxChars) {
  const text = String(md || '').replace(/\r/g, '');
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() && !l.startsWith('#') && !l.startsWith('>'));
  const body = start >= 0 ? lines.slice(start).join('\n') : text;
  const cut = body.split('\n---\n')[0].trim();
  return cut.length > maxChars ? `${cut.slice(0, maxChars - 1)}…` : cut;
}

function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function setup(api) {
  cfgFn = api?.config;
  warn = api?.warn ?? (() => {});
  const log = api?.log ?? (() => {});
  capability = typeof api?.capability === 'function' ? api.capability : (() => undefined);
  hasCapability = typeof api?.hasCapability === 'function' ? api.hasCapability : (() => false);

  api.registerTool({
    id: 'narrative',
    name: '翻夜记（我自己写过的回顾）',
    description: '读你自己每晚写的那篇回顾（第一人称，记那天说了什么、怎么想、对谁改观）。'
      + '什么时候用：① 有人问「你最近在想什么」「你前天不是这么说的」；'
      + '② 你想接着上次的情绪说但记不清；③ 主人让你复盘。'
      + '日常闲聊、上下文里已有答案时**不要**调。'
      + '不给 day = 最近几天（默认 3 天）；给 day = 那天全文。'
      + '这是你自己的话：可以接着讲、可以推翻，但别念原文，别说「我夜记里写着」。',
    category: 'memory',
    icon: '🌙',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        day: { type: 'string', description: 'YYYY-MM-DD。给了就读那一天全文。' },
        days: { type: 'number', description: '不给 day 时读最近几天，1~10，默认 3。' }
      }
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      if (!ready()) {
        return { content: '夜记通道没接通（灵魂层插件被关掉或还在加载），这次翻不了。' };
      }
      const s = cfg();
      const maxChars = num(s.maxChars, 1200, 200, 2400);
      const day = str(raw.day, 10);
      const res = await callCap(day ? { day } : { days: num(raw.days, s.defaultDays, 1, 10) });
      if (!res || res.ok === false) {
        return { content: `【夜记】读不出来：${res?.error || '插件没有返回结果'}。这次就当没想起来。` };
      }
      const entries = Array.isArray(res.entries) ? res.entries : [];
      if (!entries.length) {
        if (res.available === false) {
          return { content: '【夜记】还没有写过 —— 灵魂层会每天夜里写一篇，第一次跑完就有了。现在想聊最近的话，只能靠记忆检索翻聊天记录。' };
        }
        return { content: `【夜记】${day ? `${day} 那天` : '最近'}没有写过。那天可能没怎么说话（没说话的日子不写），换个日期或者按最近几天看。` };
      }
      const L = [];
      if (entries.length === 1) {
        L.push(`【夜记】${entries[0].day}`);
        L.push(bodyOf(entries[0].text, maxChars));
      } else {
        L.push(`【夜记】最近 ${entries.length} 天（新→旧）：${entries.map((e) => e.day.slice(5)).join('、')}`);
        for (const e of entries) {
          L.push('');
          L.push(`—— ${e.day} ——`);
          L.push(bodyOf(e.text, maxChars));
        }
      }
      L.push('');
      L.push('（这是你自己写的，可以接着说、也可以说当时想错了；别念原文，别说出「夜记」这个词。）');
      return { content: clip(L.join('\n'), OUT_MAX) };
    }
  });

  // ⚠️ 加载顺序：`loadPlugins` 先扫 skills 根、再扫 plugins 根，而能力是**插件**
  // 在 setup 里注册的。所以在这里直接查 readiness，永远是"未接通"——
  // 实测灵魂层 active=true 时日志却写着「灵魂层插件未启用」，属于
  // DEV-NOTES §126 那种"误导性日志"（查问题时反而把人往反方向带）。
  // 推迟到本轮加载结束后再查，看到的才是真实状态。
  const timer = setTimeout(() => {
    try {
      log(`夜记回溯已就绪：夜记通道${ready() ? '已接通' : '未接通（灵魂层插件未启用）'}`);
    } catch { /* 记日志失败不影响能力 */ }
  }, 0);
  timer.unref?.();
}

/** 自检：真正的依赖由 manifest.requires 判定，这里不额外拦。 */
export function available() {
  return true;
}
