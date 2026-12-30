// 「自己的小本本」（self-agenda）—— 自主议程的 LLM 型技能
//
// 纯逻辑/落盘在 src/self-agenda.js（orchestrator 的心跳也 import 同一个模块实例），
// 这一层只做三件事：
//   ① 注册工具，让模型自己记/看/划掉/追加进展/丢弃；
//   ② 每轮把当前会话的未完事项摘要注入提示词（不靠它主动去翻）；
//   ③ after-response 规则兜底：她说了「我待会查查 / 回头告诉你」却没记，自动捡一条。
//
// 为什么不只靠提示词：§255 实测过，光写「你可以去查查」模型会摆烂回一句
// 「我待会看看」就结束。所以「想起来」这件事由 orchestrator 的心跳调度硬做，
// 本技能只负责「记下来」和「给模型看得见」。
//
// ⚠️ 主动推进通道默认关（config.proactive.agenda.enabled），记账与摘要默认开：
//    装上后线上立刻多一本账和一段提示词，但不会多一句主动发言，便于先观察台账质量。

import {
  agendaLedger, normalizeItem, KINDS, listItems, agendaDigest
} from '../../src/self-agenda.js';

const DEFAULTS = {
  enabled: true,
  autoCapture: true,
  maxDigestItems: 3,
  maxItems: 300
};

let cfgFn = null;
let log = () => {};

function cfg() {
  try {
    const c = cfgFn ? cfgFn() : null;
    return { ...DEFAULTS, ...(c && typeof c === 'object' ? c : {}) };
  } catch {
    return { ...DEFAULTS };
  }
}

function err(content) { return { content, isError: true }; }
function ok(content) { return { content }; }
function clean(v, n = 100) { return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n); }

// ── 工具 ────────────────────────────────────────────────────────────────
function toolAdd() {
  return {
    id: 'agenda_add',
    name: '小本本·记一笔',
    description:
      '给自己记一件还没办完的事：答应过别人要回头交代的、聊到一半没结论的、'
      + '自己想知道的、自己想做成的。当场记，别等别人提醒。'
      + '不记流水账，也不记一次性就能答完的事。记完不用在群里汇报。',
    category: 'utility',
    icon: '📒',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '一件事，一句话说清以后回头要干什么。比如「查一下群里上周到底谁说过要办比赛」。' },
        kind: {
          type: 'string', enum: KINDS,
          description: 'followup=答应过人/没结论（默认）；curiosity=自己想知道；goal=自己想做成、要分几步。'
        },
        why: { type: 'string', description: '可选：当时的由头，方便以后想起来（谁问的、为什么记）。' },
        source: { type: 'string', enum: ['model', 'owner'], description: 'model=自己起意（默认）；owner=主人明确让你记下。' }
      },
      required: ['text']
    },
    async execute(ctx, args) {
      try {
        if (cfg().enabled === false) return ok('小本本现在关着，没记。');
        const { item, validation } = normalizeItem({
          text: args?.text,
          kind: args?.kind,
          why: args?.why,
          source: args?.source === 'owner' ? 'owner' : 'model',
          chatKey: ctx?.chatKey
        });
        if (!validation.ok) return err(`这条没记（${validation.reasons.join('/')}）：写一件具体、以后真会回头办的事。`);
        const r = agendaLedger.add(item);
        if (r.action === 'duplicate') return ok(`这条已经在本本上了（${item.id}），没重复记。`);
        return ok(`记下了（${item.id}）：${item.text}。办完记得用 agenda_done 划掉。`);
      } catch (e) {
        return err(`记账失败：${e?.message ?? e}`);
      }
    }
  };
}

function toolList() {
  return {
    id: 'agenda_list',
    name: '小本本·翻一翻',
    description: '看看自己还欠着哪些没办完的事。默认只看当前会话，也可以看全部。',
    category: 'utility',
    icon: '📖',
    parameters: {
      type: 'object',
      properties: {
        allChats: { type: 'boolean', description: 'true=看所有群/私聊的，默认 false 只看当前会话。' },
        includeClosed: { type: 'boolean', description: 'true=连已完成/已放弃的也列出来。' },
        limit: { type: 'number', description: '最多列几条，默认 20。' }
      }
    },
    async execute(ctx, args) {
      try {
        const ledger = agendaLedger.load();
        const items = listItems(ledger, {
          chatKey: args?.allChats ? null : (ctx?.chatKey || null),
          includeClosed: args?.includeClosed === true,
          limit: Math.min(50, Math.max(1, Number(args?.limit) || 20))
        });
        if (!items.length) return ok('小本本上这会儿没有没办完的事。');
        const label = { followup: '答应过的', curiosity: '想知道的', goal: '想做的' };
        const lines = items.map((x) => {
          const tail = [x.status !== 'open' ? `[${x.status}]` : '', x.result ? `进展：${x.result}` : '', `试过 ${x.tries || 0} 次`].filter(Boolean).join(' · ');
          return `- ${x.id} [${label[x.kind] || x.kind}] ${x.text}${tail ? `（${tail}）` : ''}`;
        });
        return ok(`小本本（${items.length} 条）：\n${lines.join('\n')}`);
      } catch (e) {
        return err(`翻小本本失败：${e?.message ?? e}`);
      }
    }
  };
}

function toolDone() {
  return {
    id: 'agenda_done',
    name: '小本本·划掉',
    description: '一件事办完了，把它划掉并留一句结果。别把没办完的事划掉。',
    category: 'utility',
    icon: '✅',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '条目 id（agenda_list 里能看到）。' },
        result: { type: 'string', description: '办成什么样了，一句话。' }
      },
      required: ['id']
    },
    async execute(_ctx, args) {
      try {
        const r = agendaLedger.done(clean(args?.id, 40), clean(args?.result, 200), Date.now());
        if (!r.changed) return ok(`没找到 ${args?.id}，或者这条已经划掉了。用 agenda_list 看看现在的条目。`);
        return ok(`划掉了：${r.item.text}${r.item.result ? `（${r.item.result}）` : ''}。`);
      } catch (e) { return err(`划掉失败：${e?.message ?? e}`); }
    }
  };
}

function toolNote() {
  return {
    id: 'agenda_note',
    name: '小本本·记进展',
    description: '一件事只推进了一步、还没办完：记下这次做到哪，下次接着来。',
    category: 'utility',
    icon: '📝',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '条目 id。' },
        note: { type: 'string', description: '这次推进到哪了，一句话。' }
      },
      required: ['id', 'note']
    },
    async execute(_ctx, args) {
      try {
        const r = agendaLedger.note(clean(args?.id, 40), clean(args?.note, 200), Date.now());
        if (!r.changed) return ok(`没找到 ${args?.id}。用 agenda_list 看看现在的条目。`);
        return ok(`记下进展了：${r.item.text} → ${r.item.result}（已试 ${r.item.tries} 次）。`);
      } catch (e) { return err(`记进展失败：${e?.message ?? e}`); }
    }
  };
}

function toolDrop() {
  return {
    id: 'agenda_drop',
    name: '小本本·不要了',
    description: '发现这事不值得做、或已经没意义了，把它删掉。',
    category: 'utility',
    icon: '🗑️',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '条目 id。' } },
      required: ['id']
    },
    async execute(_ctx, args) {
      try {
        const r = agendaLedger.drop(clean(args?.id, 40));
        return ok(r.removed ? `删掉了 ${args?.id}。` : `没找到 ${args?.id}。`);
      } catch (e) { return err(`删除失败：${e?.message ?? e}`); }
    }
  };
}

export function setup(api) {
  cfgFn = api?.config;
  log = api?.log ?? (() => {});
  for (const t of [toolAdd(), toolList(), toolDone(), toolNote(), toolDrop()]) api.registerTool(t);
  const n = listItems(agendaLedger.load(), { limit: 1000 }).length;
  log(`小本本已就绪：${n} 件没办完的事`);
}

export function available() { return cfg().enabled !== false; }

/**
 * 每轮注入当前会话的未完事项摘要。
 * 只给「还欠着什么」，不替模型做判断 —— 但开头那句把主动权明确交给它。
 * 动态段（当轮数据）由 manager 自动标 dynamic:true，降级说明时会被跳过。
 */
export function promptSections(context = {}) {
  if (cfg().enabled === false) return [];
  try {
    const chatKey = context?.chatKey || null;
    const digest = agendaDigest(agendaLedger.load(), chatKey, cfg().maxDigestItems);
    if (!digest) return [];
    return [{
      id: 'self-agenda-digest',
      title: '小本本·还没办完的事',
      priority: 41,
      content: `${digest}\n这些是你自己记下的事，不是别人派的任务：有空就自己往下推，做完自己划掉。别等主人提，也别只在群里说一句「回头看看」。`
    }];
  } catch {
    return [];   // 旁路：读盘坏掉绝不能拖垮一轮会话
  }
}

// ── 规则兜底：说了「我待会查查」却没记 ──────────────────────────────────
// 模型不会每次都自觉调 agenda_add（§255 已证）。这一层是**确定性**的：
// 只要自己发出的文本里同时有「自指 + 拖延词 + 动作词」，就捡成一条 followup。
// 三道防误伤：主动轮跳过（那轮本来就在推进）、每天最多 3 条、稳定 id 去重。
const SELF_REF = /(我|俺|本鲸|小鲸鱼)/;
const DEFER_WORDS = /(待会|待会儿|回头|晚点|等下|等会儿|一会儿|改天|明天|有空|晚些|之后|待下|稍后)/;
const ACTION_WORDS = /(查|看|翻|找|数|试|发|告诉|统计|核实|整理|问问|盯|确认)/;
const RULE_DAILY_MAX = 3;

/** 从一条回复里抽出「承诺以后再办」的句子（纯函数，供自检穷举）。 */
export function extractPromises(text, { now = Date.now(), ledger = null } = {}) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  const sentences = raw.split(/[。！!？?；;\n]+/).map((s) => clean(s, 100)).filter(Boolean);
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  let already = 0;
  if (ledger) {
    already = (ledger.items || []).filter((x) => x.source === 'rule' && Number(x.ts) >= dayStart.getTime()).length;
  }
  const out = [];
  for (const s of sentences) {
    if (out.length + already >= RULE_DAILY_MAX) break;
    if (s.length < 8 || s.length > 100) continue;
    if (!SELF_REF.test(s) || !DEFER_WORDS.test(s) || !ACTION_WORDS.test(s)) continue;
    // 去掉这几类词后还得剩点实质内容，否则「我待会看看」这种空承诺不值得记
    const rest = s.replace(SELF_REF, '').replace(DEFER_WORDS, '').replace(ACTION_WORDS, '').replace(/[，,、的了再就去来一下吧哈呀哦嗯\s]/g, '');
    if (rest.length < 3) continue;
    out.push(s);
  }
  return out;
}

/** 把回复文本拍平成可扫的字符串（content 可能是数组）。 */
function responseText(resp) {
  const c = resp?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join(' ');
  return '';
}

export const hooks = {
  async 'after-response'(ctx = {}) {
    try {
      if (cfg().enabled === false || cfg().autoCapture === false) return;
      if (ctx?.proactive === true) return;       // 主动推进轮不重复记账
      const chatKey = ctx?.chatKey || ctx?.chatId;
      if (!chatKey) return;
      const text = responseText(ctx.response);
      if (!text) return;
      const ledger = agendaLedger.load();
      const promises = extractPromises(text, { ledger });
      for (const p of promises) {
        const { item, validation } = normalizeItem({ text: p, kind: 'followup', why: '自己说过会回头办', chatKey, source: 'rule' });
        if (validation.ok) agendaLedger.add(item);
      }
    } catch { /* 旁路：兜底记账失败绝不影响这一轮回复 */ }
  }
};

/** 自检用的内部入口 */
export const internals = { cfg, extractPromises, responseText, DEFAULTS };
