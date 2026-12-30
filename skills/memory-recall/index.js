// 记忆回溯（memory-recall）—— 把 conversation-memory 插件的检索能力，包成模型能主动调的工具。
//
// ── 为什么在 skills/（LLM 型）而不是 plugins/（确定性型）────────────────────
//   「现在该不该翻旧账」只能读懂人话判断：有人在问「上个月谁提过那个游戏」要翻，
//   有人在随口说「上次也是这么说的」就不用翻。用 if 写不出来，也不必每轮都搜。
//   所以：插件负责**每轮都会发生**的巩固与注入；这里只负责「模型决定要翻的时候，
//   真的翻得到」。
//
// ── 与插件的接法 ──────────────────────────────────────────────────────
//   不 import 实现，只按能力名取：plugins/conversation-memory 暴露
//   memory.search / memory.archive / memory.todo，manifest 里 requires 声明硬依赖 ——
//   插件被关掉时，工具自动显示「依赖未就绪」，不会留一个永远返回空结果的幽灵工具。
//
// ── 三类工具，三种时间尺度 ─────────────────────────────────────────────
//   search / archive 是**往后看**（很久以前发生的事，模型临时决定要不要翻）；
//   todo 是**往前看**（答应过还没办的事，每轮由插件自动注入到上下文里，
//   模型只在「说出口要记」或「办完了」的时候动它）。
//
// ── 数据来源 ─────────────────────────────────────────────────────────
//   搜索读 memory-v2 的倒排索引（小时块）→ 命中后回读块文件取碎片；
//   归档直接切 data/messages 原始存档。原始消息从不被改写，只读。

const DEFAULTS = { defaultLimit: 5, maxSnippets: 4, archiveLimit: 30 };
const CAP_SEARCH = 'memory.search';
const CAP_SEARCH_SEMANTIC = 'memory.search.semantic';
const CAP_ARCHIVE = 'memory.archive';
const CAP_TODO = 'memory.todo';
const CAP_KNOWLEDGE = 'memory.knowledge';
const OUT_MAX = 1600;

let capability = () => undefined;
let hasCapability = () => false;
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

function str(v, max = 80) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 能力是否通了（插件没开时别硬跑）。 */
function ready(name) {
  try {
    if (typeof hasCapability === 'function' && hasCapability(name)) return true;
  } catch { /* 落到下面的探测 */ }
  try {
    return capability(name) !== undefined;
  } catch {
    return false;
  }
}

/** 调用能力：同步/异步两种提供者都兼容。 */
async function callCap(name, args) {
  try {
    const out = capability(name, args);
    if (out && typeof out.then === 'function') return await out;
    return out;
  } catch (error) {
    warn(`调用 ${name} 失败：${error?.message ?? error}`);
    return undefined;
  }
}

function clip(text) {
  const s = String(text ?? '');
  return s.length > OUT_MAX ? `${s.slice(0, OUT_MAX - 1)}…` : s;
}

// ───────────────────────────── 渲染

function renderSearch(res, { query, chatKey, allChats }) {
  const hits = Array.isArray(res?.hits) ? res.hits : [];
  if (!hits.length) {
    return `【记忆检索】「${query}」没找到相关的旧记录（索引只覆盖最近被巩固过的小时段，太久远或从没被索引的搜不到）。`
      + '可以直接说记不清，别编。';
  }
  const L = [];
  const scope = allChats ? '全部会话' : (chatKey || '本会话');
  // 时间范围按真实最早/最晚算（hits 是按相关度排的，不是按天）
  const days = hits.map((h) => String(h.dayKey || '')).filter(Boolean).sort();
  const span = days.length > 1 ? `${days[0].slice(5)} ~ ${days[days.length - 1].slice(5)}` : (days[0] || '').slice(5);
  L.push(`【记忆检索】「${query}」命中 ${hits.length} 个时间块（${scope}，${span}）`);
  for (const h of hits) {
    const where = allChats && h.chatKey ? ` · ${h.chatKey}` : '';
    // 小时块 hourKey 形如 2026-12-29_10 → 显示「10点」；日汇总块（brush/day）没有小时 → 不显示「点」
    const hh = String(h.hourKey || '');
    const hourLabel = hh.length >= 13 ? ` ${hh.slice(11)}点` : '';
    L.push(`· ${h.dayKey || ''}${hourLabel}${where}`);
    for (const s of (h.snippets || [])) {
      L.push(`  ${s.when} ${s.self ? '我' : s.who}：${str(s.text, 120)}`);
    }
  }
  L.push('（这些是碎片不是全文，自己拼；别把「我搜到」「记录显示」这类话说出去。）');
  return clip(L.join('\n'));
}

function renderArchive(res, mode, { query }) {
  if (!res || res.ok === false) {
    return `【归档】读取失败：${res?.error || '没有返回结果'}`;
  }
  if (mode === 'list') {
    const days = Array.isArray(res.days) ? res.days : [];
    if (!days.length) return '【归档】这个会话没有可读的存档。';
    const lines = days.map((d) => `${d.dayKey}（${d.count} 条）`);
    return clip(`【归档】${res.chatKey} 有 ${days.length} 天存档（新→旧）：${lines.join('、')}`);
  }
  if (mode === 'count') {
    if (!res.messages) return `【归档统计】${query ? `「${query}」` : ''}没有命中。`;
    const byDay = (res.byDay || []).map((d) => `${d.dayKey}×${d.messages}`).join('、');
    const byWho = (res.byWho || []).slice(0, 6).map((w) => `${w.who}×${w.messages}`).join('、');
    const samples = (res.samples || []).slice(0, 3).map((s) => `  ${s.when} ${s.self ? '我' : s.who}：${str(s.text, 80)}`);
    return clip([
      `【归档统计】「${res.query}」共 ${res.messages} 条，涉及 ${res.daysTouched} 天`,
      byDay ? `· 按天：${byDay}` : '',
      byWho ? `· 按人：${byWho}` : '',
      ...samples
    ].filter(Boolean).join('\n'));
  }
  const lines = Array.isArray(res.lines) ? res.lines : [];
  if (!lines.length) return `【归档】${res.day || ''} 这个时段没有存档。`;
  const out = [
    `【归档】${res.chatKey} ${res.day || ''} 共 ${res.total} 条，返回 ${res.returned} 条`
      + `（offset ${res.offset}${res.hasMore ? `，还有更早的，下次 offset=${res.nextOffset}` : '，到头了'}）`
  ];
  for (const l of lines) out.push(`${String(l.when || '').slice(5)} ${l.self ? '我' : l.who}：${str(l.text, 120)}`);
  out.push('（原始记录，可以据此回答；别整段照搬进群里。）');
  return clip(out.join('\n'));
}

// ───────────────────────────── 工具

function toolSearch() {
  return {
    id: 'search',
    name: '翻旧账：按关键词搜历史',
    description: '在本地群聊历史里按关键词搜，返回按时间排的时间块（哪天哪小时、谁说的、原话片段）。'
      + '什么时候用：① 有人问「上次/前几天/上个月谁说过…」「那事后来怎么样了」；'
      + '② 需要很久以前的细节（链接、人名、约定、谁先提的）；③ 有人问你记不记得某件旧事。'
      + '日常闲聊、或者上下文里已经有答案时**不要**调 —— 这是翻档案，不是每轮都做的事。'
      + 'query 给关键词（梗名、人名、事件名，两三个词最准），别塞整句话；搜不到就直说记不清，不要编。'
      + '返回的是碎片，要自己拼成回忆再说出来，别说「我搜到」「记录显示」。',
    category: 'memory',
    icon: '🗂',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词。比如「尼尔」「深渊 配队」「那个链接」「考试」。' },
        limit: { type: 'number', description: '最多返回几个时间块，1~12，默认 5。' },
        allChats: { type: 'boolean', description: 'true = 其它群一起搜（默认 false，只搜当前会话；群聊里可用，绝不搜私聊）。' },
        chatKey: { type: 'string', description: '当前会话键；只能填当前会话（跨群/私聊不跨作用域检索）。' }
      },
      required: ['query']
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      const query = str(raw.query, 60);
      if (!query) return { content: '没有给关键词，搜不了。给两三个词就行。' };
      if (!ready(CAP_SEARCH)) {
        return { content: '记忆检索通道没接通（会话记忆插件被关掉了或还在加载），这次翻不了旧账。要的话我去看看插件状态。' };
      }
      const s = cfg();
      const limit = num(raw.limit, s.defaultLimit, 1, 12);
      const currentChat = str(ctx?.chatKey, 40);
      // 作用域隔离：显式指定别的会话一律拒绝（私聊/跨群都不行）。
      // allChats 只在当前是群聊时可用，且插件侧还会过滤掉私聊，永不返回私聊片段。
      const askedChat = str(raw.chatKey, 40);
      if (askedChat && askedChat !== currentChat) {
        return { content: '【记忆检索】只能查当前会话的旧账；别的会话（跨群、私聊）不跨作用域翻。' };
      }
      const allChats = raw.allChats === true && !/^private:/.test(currentChat || '');
      const chatKey = allChats ? null : (askedChat || currentChat || null);
      // 优先走向量语义版（BM25 + 向量双路召回）；插件没提供该能力时退回纯关键词版。
      // 语义版内部在开关关 / 没索引 / 嵌入失败时自动退回 BM25，结果形状与旧版一致。
      const capName = ready(CAP_SEARCH_SEMANTIC) ? CAP_SEARCH_SEMANTIC : CAP_SEARCH;
      const res = await callCap(capName, { query, chatKey, limit, maxSnippets: num(s.maxSnippets, 4, 1, 6) });
      if (!res || res.ok === false) {
        return { content: `【记忆检索】出错了：${res?.error || '插件没有返回结果'}。这次就当没想起来。` };
      }
      return { content: renderSearch(res, { query, chatKey, allChats }) };
    }
  };
}

function toolArchive() {
  return {
    id: 'archive',
    name: '翻旧账：按天看完整记录',
    description: '直接读某天/某时段的原始聊天存档，或统计某个词出现过多少条、都在哪几天。'
      + '什么时候用：① 已经用 search 定位到大概哪天，想看前后完整对话；② 有人问「上周三到底聊了啥」；'
      + '③ 想知道某个词/梗第一次出现是哪天（mode=count 看分布）。'
      + 'mode：list（有哪些天，默认）、count（某词出现多少）、load（拉一段原文）。'
      + 'load 一页最多 80 条，翻更早的用返回里的 nextOffset。别把整页原文贴进群里。',
    category: 'memory',
    icon: '📚',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['list', 'count', 'load'], description: 'list=有哪些天；count=统计某词；load=拉一段原文。' },
        query: { type: 'string', description: 'mode=count 时必填；mode=load 时可选（只保留含这个词的行）。' },
        day: { type: 'string', description: 'YYYY-MM-DD。' },
        dayFrom: { type: 'string', description: '起始日期 YYYY-MM-DD（含）。' },
        dayTo: { type: 'string', description: '结束日期 YYYY-MM-DD（含）。' },
        offset: { type: 'number', description: 'load 翻页偏移，默认 0。' },
        limit: { type: 'number', description: 'load 一页条数（≤80），默认 30；list 是列几天（默认 30）。' },
        chatKey: { type: 'string', description: '指定会话，默认当前会话。' }
      }
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      const mode = ['list', 'count', 'load'].includes(raw.mode) ? raw.mode : 'list';
      if (!ready(CAP_ARCHIVE)) {
        return { content: '归档通道没接通（会话记忆插件被关掉了或还在加载），这次翻不了。' };
      }
      const s = cfg();
      const askedArch = str(raw.chatKey, 40);
      const currentArch = str(ctx?.chatKey, 40);
      if (askedArch && askedArch !== currentArch) {
        return { content: '【归档】只能翻当前会话的存档；别的会话（跨群、私聊）不跨作用域翻。' };
      }
      const chatKey = askedArch || currentArch || '';
      if (!chatKey) return { content: '不知道是哪个会话，没法翻。' };

      if (mode === 'list') {
        const res = await callCap(CAP_ARCHIVE, { mode: 'list', chatKey });
        return { content: renderArchive(res, 'list', {}) };
      }

      const query = str(raw.query, 60);
      if (mode === 'count' && !query) return { content: '统计要一个词（query），不然不知道数什么。' };
      if (mode === 'count') {
        const res = await callCap(CAP_ARCHIVE, {
          mode: 'count',
          chatKey,
          query,
          day: str(raw.day, 10) || null,
          dayFrom: str(raw.dayFrom, 10) || null,
          dayTo: str(raw.dayTo, 10) || null
        });
        return { content: renderArchive(res, 'count', { query }) };
      }

      const res = await callCap(CAP_ARCHIVE, {
        mode: 'load',
        chatKey,
        day: str(raw.day, 10) || null,
        dayFrom: str(raw.dayFrom, 10) || null,
        dayTo: str(raw.dayTo, 10) || null,
        query,
        offset: num(raw.offset, 0, 0, 100000),
        limit: num(raw.limit, s.archiveLimit, 1, 80)
      });
      return { content: renderArchive(res, 'load', { query }) };
    }
  };
}

// ───────────────────────────── 待办

function renderTodoList(todos, { header = '待办本' } = {}) {
  const list = Array.isArray(todos) ? todos : [];
  if (!list.length) return `【${header}】现在是空的。`;
  const lines = list.map((t, i) => {
    const who = t.userId ? `@${t.userId} ` : '';
    const left = t.expired ? '（已过期）' : (t.leftMin <= 60 ? `（约${t.leftMin}分后自动忘）` : `（约${Math.round(t.leftMin / 60)}小时后自动忘）`);
    const note = t.note ? `｜${str(t.note, 40)}` : '';
    return `${i + 1}. ${who}${str(t.text, 100)}${left}${note}`;
  });
  return clip([`【${header}】共 ${list.length} 条：`, ...lines].join('\n'));
}

/**
 * 待办工具：把 pending.js 的状态机（写入 → 每轮注入 → 到期自动消失）交给模型自己维护。
 *
 * 为什么值得单独一件工具：这一层是**模型主动声明**的，不靠从语料里抽，
 * 所以没有要点层那种精确率问题（§182：宽正则抽出来全是「别哭了」）。
 * 它答应过什么自己知道，缺的只是一个落盘的口子 —— 在此之前 saveTodo 零调用方，
 * arch.js:118 那个 priority 100 的注入点永远是空的。
 *
 * 描述措辞是功能的一部分：实测模型会在群里说「记小本本」130 次/天却什么都不落盘，
 * 所以必须把「说了就要真调这个工具」写成硬要求，并把「不用自己复述」写清楚，
 * 否则它会边记边把待办念一遍（那就成了复读）。
 */
function toolTodo() {
  return {
    id: 'todo',
    name: '待办本：记着 / 办完了 / 看看还有啥',
    // §292 精简：原 795 字。「必须真的调」的触发场景在提示词【待办本】段有；
    // 这里保留参数语义和"办完必须划掉"。
    description: '把「答应过、以后要办」的事记进本地待办本，下一轮自动出现在上下文（【未完待办】），到期自己消失。'
      + '说了「记一下/我记着/回头帮你问」时必须真调，光说没用。办完必须 action=done 划掉，否则一直挂在眼前。记下后不用复述。',
    category: 'memory',
    icon: '📌',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'done', 'list'], description: 'add=记一条；done=划掉（text 照抄原文）；list=看还剩啥。' },
        text: { type: 'string', description: '待办内容（≤100 字）。add / done 都要给。' },
        expireInMinutes: { type: 'number', description: '几分钟后自动忘，默认 120；「明天」1440，「这周」10080。' },
        userId: { type: 'number', description: '可选，绑某人 QQ 号：只在他在场时提醒。' },
        note: { type: 'string', description: '可选备注。' },
        limit: { type: 'number', description: 'list 最多几条，默认 10。' }
      },
      required: ['action']
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      const action = ['add', 'done', 'list'].includes(raw.action) ? raw.action : 'list';
      if (!ready(CAP_TODO)) {
        return { content: '待办本没接通（会话记忆插件被关掉了或还在加载），这次记不下来。要的话我去看看插件状态。' };
      }
      // 作用域以当前会话为准：不采纳别的会话键（防止把知识/待办写进或读到别群、私聊）。
      const chatKey = str(ctx?.chatKey, 40) || str(raw.chatKey, 40) || '';

      if (action === 'list') {
        const res = await callCap(CAP_TODO, { mode: 'list', chatKey, limit: num(raw.limit, 10, 1, 40) });
        if (!res || res.ok === false) return { content: `【待办本】读不出来：${res?.error || '插件没有返回结果'}。` };
        return { content: renderTodoList(res.todos) };
      }

      const text = str(raw.text, 100);
      if (!text) {
        return { content: action === 'add'
          ? '没给要记什么（text 是空的），记不下来。一句话说清要办的事就行。'
          : '没给要划掉哪条（text 是空的）。可以先 action=list 看看原文，再照抄过来。' };
      }

      if (action === 'done') {
        const res = await callCap(CAP_TODO, { mode: 'done', chatKey, text });
        if (!res || res.ok === false) return { content: `【待办本】划不掉：${res?.error || '插件没有返回结果'}。` };
        if (!res.removed) {
          const cur = await callCap(CAP_TODO, { mode: 'list', chatKey, limit: 10 });
          return { content: `【待办本】没有「${text}」这一条（可能已经过期自动消失，或者 text 跟记的时候不一样）。`
            + `\n${renderTodoList(cur?.todos || [], { header: '现在还剩' })}` };
        }
        return { content: `【待办已划掉】「${text}」。不用再提它了。` };
      }

      const mins = num(raw.expireInMinutes, 120, 1, 10080);
      const res = await callCap(CAP_TODO, {
        mode: 'add',
        chatKey,
        text,
        expireInMinutes: mins,
        userId: raw.userId == null || raw.userId === '' ? '' : String(raw.userId),
        note: str(raw.note, 80)
      });
      if (!res || res.ok === false) return { content: `【待办本】记不下来：${res?.error || '插件没有返回结果'}。` };
      const left = mins >= 1440 ? `约 ${Math.round(mins / 1440)} 天后自动忘` : `约 ${mins} 分钟后自动忘`;
      return {
        content: `【已记下】「${text}」（${left}${res.deduped ? '，原来就有这条，已顺手续期' : ''}）。`
          + '下一轮它会自己出现在你的上下文里，不用再复述、也不用自己数着日子。'
      };
    }
  };
}

// ── 知识层工具：记「值得长期记住的常识/群共识」，而非一次性的对话片段 ──────
//
// 与 todo 的区别：todo 是「答应过、要办、有到期」的事；这里是「这个群/这个人
// 长期是什么样」的稳定认知。写进去后每轮自动注入【我记得】（优先级 95），
// 模型不用刻意记，它天然就在上下文里。
//
// ⚠️ 和 facts 的区别（为什么这里只写 culture，不写主人事实）：
//    知识分两种来源 —— 群文化共识（大家一起确认的）和主人个人事实
//    （"我是医学生"这种）。本工具只写 culture，主人个人事实走独立 owner 通道
//    （插件 provider 的 source=owner），不在这里开放——避免模型在群里
//    擅自把群友玩笑话当主人设定写进去。
function toolKnowledge() {
  // 防抖：每 5 秒最多记一条，避免模型连续调多次把知识池灌满
  let lastAddAt = 0;
  return {
    id: 'knowledge',
    name: '记住这条常识（群共识）',
    description: '把「这个群长期公认/常说的」记成一条会长期记住的知识。每轮注入显示在【我记得】里。'
      + '适用于：群昵称/外号的来历、群规或默契、某个梗在本群的固定含义、被纠正过的说法。'
      + '不适用于：一次性话题、别人的个人计划、已有时效的信息（那用待办或事实）。'
      + '同一句话重复记不会成功（自动去重）。',
    category: 'memory',
    icon: '🧠',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'remove'], description: 'add=记一条；list=看已记得的；remove=删（给 id）。' },
        text: { type: 'string', description: '知识内容（一句话，≤400 字）。add 时必填。' },
        keyword: { type: 'string', description: 'list 时按关键词过滤。' },
        limit: { type: 'number', description: 'list 最多几条，默认 20。' }
      },
      required: ['action']
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      const action = ['add', 'list', 'remove'].includes(raw.action) ? raw.action : 'list';
      if (!ready(CAP_KNOWLEDGE)) {
        return { content: '知识层没接通（会话记忆插件被关掉或还在加载）。想让我记住的话，等插件就绪再来。' };
      }
      // 作用域以当前会话为准：不采纳别的会话键（防止把知识/待办写进或读到别群、私聊）。
      const chatKey = str(ctx?.chatKey, 40) || str(raw.chatKey, 40) || '';

      if (action === 'list') {
        const res = await callCap(CAP_KNOWLEDGE, { mode: 'list', chatKey, keyword: str(raw.keyword, 40), limit: num(raw.limit, 20, 1, 50) });
        if (!res || res.ok === false) return { content: `【我记得】读不出来：${res?.error || '插件没有返回结果'}。` };
        const rows = res.knowledge || [];
        if (!rows.length) return { content: '【我记得】还没有常记的知识。遇到这个群/这个人稳定不变的共识，可以 action=add 记一条。' };
        const lines = rows.map((k) => `${k.id} ${k.text}${k.source === 'owner' ? '（主人说的）' : ''}`);
        return { content: `【我记得】\n${lines.join('\n')}` };
      }

      if (action === 'remove') {
        const res = await callCap(CAP_KNOWLEDGE, { mode: 'remove', id: str(raw.id, 60), chatKey });
        if (!res || res.ok === false) return { content: `【我记得】删不掉：${res?.error || '没找到'}。先 action=list 看 id。` };
        return { content: '【已忘记】这条删掉了。' };
      }

      // add —— 群文化共识写入（受防抖 + 内容长度限制）
      if (Date.now() - lastAddAt < 5000) {
        return { content: '刚记过一条，稍等几秒再记，免得一下子灌太多。你真要把这句话记下来，过几秒钟再发一次。' };
      }
      const text = str(raw.text, 400);
      if (!text) return { content: '没给要记住什么（text 是空的）。一句话说清这个群/这个人长期是什么样就行。' };

      lastAddAt = Date.now();
      const res = await callCap(CAP_KNOWLEDGE, { mode: 'add', text, chatKey, source: 'culture' });
      if (!res || res.ok === false) return { content: `【我记得】记不下来：${res?.error || '插件没有返回结果'}。` };
      if (res.duplicate) return { content: '这条之前已经记住了，没重复加。' };
      return { content: `记下了：「${text}」下一轮会出现在你的【我记得】里，不用刻意背。` };
    }
  };
}

export function setup(api) {
  cfgFn = api?.config;
  log = api?.log ?? (() => {});
  warn = api?.warn ?? (() => {});
  capability = typeof api?.capability === 'function' ? api.capability : (() => undefined);
  hasCapability = typeof api?.hasCapability === 'function' ? api.hasCapability : (() => false);

  api.registerTool(toolSearch());
  api.registerTool(toolArchive());
  api.registerTool(toolTodo());
  api.registerTool(toolKnowledge());

  // 同 soul-recall：skills 根先于 plugins 根加载，setup 里查能力必然拿到"未接通"。
  // 推迟一个 tick，等插件也注册完，日志才说的是真话。
  const timer = setTimeout(() => {
    try {
      log(`记忆回溯已就绪：检索通道${ready(CAP_SEARCH) ? '已接通' : '未接通（会话记忆插件未启用）'}`
        + `，待办通道${ready(CAP_TODO) ? '已接通' : '未接通'}`
        + `，知识通道${ready(CAP_KNOWLEDGE) ? '已接通' : '未接通'}`);
    } catch { /* 记日志失败不影响能力 */ }
  }, 0);
  timer.unref?.();
}

/** 自检：真正的依赖由 manifest.requires 判定，这里不额外拦。 */
export function available() {
  return true;
}
