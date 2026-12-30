// 日记本（diary）—— 机器人自己的日记，想写什么写什么
//
// ── 为什么是技能（LLM 型），不是插件 ──────────────────────────────────────
//   ① 触发时机能写成 if 吗？——不能。「这一刻值不值得写进日记」是纯主观判断，
//      拿正则匹配"心情""难过"只会写出一堆假日记。
//   ② 漏写一次代价？——没有代价。日记本来就是想写才写。
//   ③ 参数从哪来？——正文、标题、心情，全部来自它自己的表达。
//   三条都指向 LLM 型 → skills/ + registerTool，决定权在模型。
//
// ── 和「小本本（人情账）」的关系 ──────────────────────────────────────────
//   这个技能是它的继任者（v1.0.0 起 ledger 下线）。原来那本记的是"谁欠我饭/谁骂过我"，
//   本质是**给别人记账**；日记是**给自己留东西**，范围大得多，也更符合它自己的语气。
//   旧账不丢：首次启动时把 data/ledger/ledger.json 里已有的条目并成一篇日记（标 imported），
//   原文件原地留着不动。
//
// ── 数据 ──────────────────────────────────────────────────────────────
//   DATA_DIR/diary/diary.json，原子写（先写 .tmp 再 rename）。
//   绝不用 process.cwd() 当锚点（照 skills/whale-memes/index.js 的约定）。
//   形状：{ version, nextId, entries: [ { id, at, date, title, content, mood,
//           tags, chatKey, chatName, source, imported } ] }
//   · date 用**本地**日期字符串（YYYY-MM-DD）：日记是按"哪天"翻的，不是按 UTC。
//   · source: 'own' = 自己起意写的（受每天上限约束）/ 'asked' = 有人让它写的（不受限）。
//
// ── 为什么有"每天上限"而不是内容限制 ──────────────────────────────────────
//   用户要的是"想写什么写什么"，所以内容一个字都不卡。要防的只是"一天三十篇三行流水账"
//   把日记变成日志 —— 所以卡的是**自己起意的篇数**（maxPerDay，默认 8，0=不限），
//   别人让它写的永远不算在内。上限到了它会得到一句提示，而不是报错。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';

const SKILL_ID = 'diary';
const DIR = path.join(DATA_DIR, SKILL_ID);
const DB_FILE = path.join(DIR, 'diary.json');
/** 上一代技能的数据文件，只读，用于首次迁移。 */
const LEGACY_FILE = path.join(DATA_DIR, 'ledger', 'ledger.json');

const DEFAULTS = { autoNote: true, maxPerDay: 8, injectDigest: true, keepDays: 0 };
const MAX_ENTRIES = 3000;
const MAX_CONTENT = 6000;          // 单篇上限，防模型一口气灌满文件
const DIGEST_MAX_CHARS = 240;
/** 内容去重的观察窗口：窗口内写过一模一样的，就不再记一遍。 */
const DUP_WINDOW_MS = 6 * 3600 * 1000;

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

// ─────────────────────────────────────────────── 小工具
function clean(s, max = 120) {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim().slice(0, max);
}

/** 正文要保留换行（日记靠换行分段），只压掉行尾空白和连续空行。 */
function cleanBody(s) {
  return String(s ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_CONTENT);
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

const pad2 = (n) => String(n).padStart(2, '0');

/** 本地日期 YYYY-MM-DD（日记按本地"哪天"翻，不走 UTC）。 */
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function fmtLocal(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '--';
  const d = new Date(t);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    warn(`写盘失败（${path.basename(file)}）：${e?.message ?? e}`);
    return false;
  }
}

function normTags(v) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(/[\s,，、;；#]+/);
  return [...new Set(raw.map((x) => clean(x, 12)).filter(Boolean))].slice(0, 8);
}

function err(content) {
  return { content, isError: true };
}

// ─────────────────────────────────────────────── 读盘 / 落盘
function emptyDb() {
  return { version: 1, nextId: 1, entries: [] };
}

function load() {
  const raw = readJson(DB_FILE, null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return emptyDb();
  const entries = raw.entries
    .filter((e) => e && typeof e === 'object' && e.id && e.content)
    .map((e) => ({
      id: String(e.id),
      at: String(e.at || ''),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(e.date || '')) ? String(e.date) : localDate(new Date(e.at || Date.now())),
      title: String(e.title || ''),
      content: String(e.content || ''),
      mood: String(e.mood || ''),
      tags: normTags(e.tags),
      chatKey: String(e.chatKey || ''),
      chatName: String(e.chatName || ''),
      source: e.source === 'asked' ? 'asked' : 'own',
      imported: e.imported === true
    }));
  let maxId = 0;
  for (const e of entries) {
    const m = e.id.match(/^d(\d+)$/i);
    if (m) maxId = Math.max(maxId, Number(m[1]));
  }
  return { version: 1, nextId: Math.max(num(raw.nextId, 1), maxId + 1, entries.length + 1), entries };
}

/** 落盘前按 keepDays 丢掉过期日记，并压到上限（先丢最旧的）。 */
function save(db) {
  const keepDays = Math.max(0, num(cfg().keepDays, 0));
  let entries = db.entries;
  if (keepDays > 0) {
    const cutoff = localDate(new Date(Date.now() - keepDays * 86400000));
    entries = entries.filter((e) => e.date >= cutoff);
  }
  if (entries.length > MAX_ENTRIES) {
    entries = entries.slice(entries.length - MAX_ENTRIES);
  }
  db.entries = entries;
  return writeJson(DB_FILE, db);
}

/**
 * 首次启动：把旧「小本本」的账并成一篇日记，免得换技能等于把记忆抹了。
 * 原文件不动（只读），迁移过一次就不再动（diary.json 存在即跳过）。
 */
function migrateLegacy(db) {
  if (fs.existsSync(DB_FILE)) return db;
  const legacy = readJson(LEGACY_FILE, null);
  const old = Array.isArray(legacy?.entries) ? legacy.entries : [];
  if (!old.length) return db;

  const lines = old.map((e) => {
    const who = clean(e.who, 40) || '某人';
    const kind = clean(e.kind, 12) || '其他';
    const detail = clean(e.detail, 80);
    const status = e.status === 'settled' ? '（已了）' : '';
    return `- ${who}：${kind}${status}${detail ? ` —— ${detail}` : ''}`;
  });
  const entry = {
    id: `D${db.nextId}`,
    at: new Date().toISOString(),
    date: localDate(),
    title: '从小本本上撕下来的一页',
    content: '换本子了。旧本子上记着这些，我没舍得扔：\n\n' + lines.join('\n')
      + '\n\n新本子不再只记别人的账了 —— 想写什么写什么。',
    mood: '怀旧',
    tags: ['旧账本'],
    chatKey: '',
    chatName: '',
    source: 'asked',
    imported: true
  };
  db.nextId += 1;
  db.entries.push(entry);
  if (save(db)) log(`已把旧小本本的 ${old.length} 条账并成日记 ${entry.id}`);
  return db;
}

// ─────────────────────────────────────────────── 查询辅助
/** 'today' / 'yesterday' / '2026-10-18' / '2026-10' / '7天' / '近7天' → 日期区间。 */
function parseRange(when) {
  const s = clean(when, 20).toLowerCase();
  if (!s || s === 'recent' || s === '最近') return null;
  const today = localDate();
  if (s === 'today' || s === '今天') return { from: today, to: today, label: '今天' };
  if (s === 'yesterday' || s === '昨天') {
    const y = localDate(new Date(Date.now() - 86400000));
    return { from: y, to: y, label: '昨天' };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { from: s, to: s, label: s };
  if (/^\d{4}-\d{2}$/.test(s)) return { from: `${s}-01`, to: `${s}-31`, label: s };
  const m = s.match(/^(?:最近|近)\s*(\d{1,3})\s*天?$/);
  if (m) {
    const n = Math.max(1, Math.min(3650, Number(m[1])));
    return { from: localDate(new Date(Date.now() - (n - 1) * 86400000)), to: today, label: `最近 ${n} 天` };
  }
  return null;
}

function inRange(e, range) {
  if (!range) return true;
  return e.date >= range.from && e.date <= range.to;
}

function line(e, full) {
  const head = `${e.id} ${e.date}｜${e.title || '（无题）'}${e.mood ? `｜心情：${e.mood}` : ''}`;
  if (full) return `${head}\n${e.content}`;
  const oneLine = e.content.replace(/\s+/g, ' ').trim();
  const brief = oneLine.length > 90 ? `${oneLine.slice(0, 90)}…` : oneLine;
  return `${head}\n  ${brief}`;
}

const byTimeDesc = (a, b) => String(b.at).localeCompare(String(a.at));

/** 今天已经自己起意写了几篇（limits 只算 source=own）。 */
function ownCountToday(db) {
  const today = localDate();
  return db.entries.filter((e) => e.date === today && e.source === 'own').length;
}

// ─────────────────────────────────────────────── 工具
function toolWriteDiary() {
  return {
    id: 'write_diary',
    name: '写日记',
    description:
      '写一篇自己的日记。内容不限 —— 心情、今天遇见的人、群里的怪事、你对谁改观了、你想不通的事、你无聊到什么程度，'
      + '都可以写，写多短都行。没人检查格式，也没有评分。'
      + '自己起意写（没人让你写）时不用填 source；主人或群友明确让你写一篇，填 source="asked"。'
      + '同一件事别反复写；自己起意的篇数每天有上限（设置里可调），到上限会收到提示。'
      + '写日记是后台动作，不需要在群里宣布"我写了日记"。',
    category: 'memory',
    icon: '📔',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '日记正文。写你觉得怎么样，不是写谁在几点说了什么。可以分段（用换行）。' },
        title: { type: 'string', description: '可选：给这一篇起个短标题，比如「拍一拍十块的规矩」。不填就用第一句。' },
        mood: { type: 'string', description: '可选：一个词概括此刻的情绪，比如「烦躁」「还行」「有点得意」。' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：几个标签，方便以后找，比如 ["Lilac", "拍一拍"]。' },
        source: {
          type: 'string',
          enum: ['own', 'asked'],
          description: 'own=自己起意写的（默认）；asked=有人明确让你写的（不受每天上限限制）。'
        }
      },
      required: ['content']
    },
    async execute(ctx, args) {
      try {
        const content = cleanBody(args?.content);
        if (!content) return err('content 是空的：想写什么就写什么，至少写一句。');
        const source = args?.source === 'asked' ? 'asked' : 'own';
        const c = cfg();
        const maxPerDay = Math.max(0, num(c.maxPerDay, 8));

        const db = load();
        if (source === 'own' && maxPerDay > 0) {
          const n = ownCountToday(db);
          if (n >= maxPerDay) {
            return {
              content: `今天自己起意已经写了 ${n} 篇，到上限了（设置里「每天最多自己写几篇」）。`
                + `想继续写就把想写的并进下一篇，或者明天再写；如果是别人让你写的，source 填 "asked"。`
            };
          }
        }

        // 去重：窗口内一模一样的内容不重复落盘（模型偶尔会把同一篇写两遍）
        const normNow = content.replace(/\s+/g, '');
        const dup = db.entries.find((e) => {
          const t = Date.parse(e.at);
          return Number.isFinite(t) && Date.now() - t < DUP_WINDOW_MS && e.content.replace(/\s+/g, '') === normNow;
        });
        if (dup) return { content: `这篇刚写过（${dup.id}），没有重复记。要写的是新的一件事，就把内容改一改。` };

        const now = new Date();
        const entry = {
          id: `D${db.nextId}`,
          at: now.toISOString(),
          date: localDate(now),
          title: clean(args?.title, 60) || content.replace(/\s+/g, ' ').slice(0, 20),
          content,
          mood: clean(args?.mood, 20),
          tags: normTags(args?.tags),
          chatKey: clean(ctx?.chatKey, 40),
          chatName: clean(ctx?.chatName, 40),
          source,
          imported: false
        };
        db.nextId += 1;
        db.entries.push(entry);
        if (!save(db)) return err('写日记失败：文件写不进去（看控制台日志）。');
        log(`写了日记 ${entry.id}（${content.length} 字${source === 'asked' ? '，被要求' : ''}）`);
        const n = ownCountToday(db);
        return {
          content: `写好了：${entry.id} · ${fmtLocal(entry.at)}｜${entry.title}（${content.length} 字）`
            + (source === 'own' && maxPerDay > 0 ? `。今天自己起意写的第 ${n}/${maxPerDay} 篇。` : '。')
            + '不用特意告诉别人你写了什么。'
        };
      } catch (e) {
        return err(`写日记失败：${e?.message ?? e}`);
      }
    }
  };
}

function toolReadDiary() {
  return {
    id: 'read_diary',
    name: '翻日记',
    description:
      '翻自己以前写的日记。when 填 today / yesterday / 2026-10-18（某天）/ 2026-10（某月）/ 近7天，'
      + '不填就是最近几篇。想回忆那天发生了什么、上次自己怎么想的，就用这个。'
      + '返回里带编号（D12 这种），要撕掉某页就拿这个编号去 remove_diary。',
    category: 'memory',
    icon: '📖',
    parameters: {
      type: 'object',
      properties: {
        when: { type: 'string', description: '时间范围：today / yesterday / 2026-10-18 / 2026-10 / 近7天。不填=最近几篇。' },
        limit: { type: 'number', description: '最多返回几篇，默认 8，最大 50。' },
        full: { type: 'boolean', description: 'true = 返回全文；默认 false 只给一行摘要。' }
      }
    },
    async execute(_ctx, args) {
      try {
        const db = load();
        const limit = clamp(args?.limit, 1, 50, 8);
        const range = parseRange(args?.when);
        let list = db.entries.filter((e) => inRange(e, range));
        if (!list.length) {
          return { content: range ? `${range.label}没有日记。` : '日记本还是空的 —— 想写什么就写一篇。' };
        }
        list = list.slice().sort(byTimeDesc);
        const shown = list.slice(0, limit);
        const more = list.length > shown.length ? `\n（还有 ${list.length - shown.length} 篇更早的，调大 limit 或换个 when）` : '';
        const head = range
          ? `${range.label}的日记（共 ${list.length} 篇）`
          : `最近 ${shown.length} 篇日记（共 ${db.entries.length} 篇）`;
        return { content: `${head}：\n\n${shown.map((e) => line(e, args?.full === true)).join('\n\n')}${more}` };
      } catch (e) {
        return err(`翻日记失败：${e?.message ?? e}`);
      }
    }
  };
}

function toolSearchDiary() {
  return {
    id: 'search_diary',
    name: '找日记',
    description:
      '按关键词在自己的日记里找。多个词用空格分隔，**全部命中**才算 —— 比如「Lilac 拍一拍」。'
      + '想找「哪次提过某个人」「什么时候写过这件事」时用。搜的是标题、正文、心情和标签。',
    category: 'memory',
    icon: '🔍',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '关键词，多个用空格分隔（全部命中）。' },
        limit: { type: 'number', description: '最多返回几篇，默认 8，最大 30。' },
        since: { type: 'string', description: '可选：从这个日期起（YYYY-MM-DD）。' },
        until: { type: 'string', description: '可选：到这个日期止（YYYY-MM-DD）。' }
      },
      required: ['q']
    },
    async execute(_ctx, args) {
      try {
        const words = String(args?.q ?? '').toLowerCase().split(/\s+/).map((x) => x.trim()).filter(Boolean);
        if (!words.length) return err('q 是空的：想找什么？填个关键词。');
        const limit = clamp(args?.limit, 1, 30, 8);
        const since = /^\d{4}-\d{2}-\d{2}$/.test(String(args?.since ?? '')) ? String(args.since) : '';
        const until = /^\d{4}-\d{2}-\d{2}$/.test(String(args?.until ?? '')) ? String(args.until) : '';

        const db = load();
        const hits = db.entries.filter((e) => {
          if (since && e.date < since) return false;
          if (until && e.date > until) return false;
          const hay = `${e.title}\n${e.content}\n${e.mood}\n${e.tags.join(' ')}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        });
        if (!hits.length) return { content: `日记里没有同时提到「${words.join(' ')}」的篇目。` };
        const shown = hits.slice().sort(byTimeDesc).slice(0, limit);
        const more = hits.length > shown.length ? `\n（命中 ${hits.length} 篇，只列了最近的 ${shown.length} 篇）` : '';
        return { content: `找到 ${hits.length} 篇：\n\n${shown.map((e) => line(e, false)).join('\n\n')}${more}` };
      } catch (e) {
        return err(`找日记失败：${e?.message ?? e}`);
      }
    }
  };
}

function toolRemoveDiary() {
  return {
    id: 'remove_diary',
    name: '撕掉一页',
    description:
      '把写坏了、不想留的日记**真的删掉**（不是划线）。'
      + '先用 read_diary 或 search_diary 拿到编号（D12 这种），再填进 ids，一次可以删多篇。',
    category: 'memory',
    icon: '🗑️',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'string', description: '要删的编号，多个用逗号分隔，例如「D3,D5」。' },
        reason: { type: 'string', description: '可选：为什么撕，例如「记串了」「不想留」。' }
      },
      required: ['ids']
    },
    async execute(_ctx, args) {
      try {
        const ids = String(args?.ids ?? '')
          .split(/[\s,，、;；/|]+/)
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean)
          .map((x) => (/^\d+$/.test(x) ? `d${x}` : x));
        if (!ids.length) return err('ids 是空的：要撕哪几页？先 read_diary 拿到编号（D1、D2…）。');
        const db = load();
        const hit = db.entries.filter((e) => ids.includes(e.id.toLowerCase()));
        if (!hit.length) return err(`编号没找到：${ids.join(',')}。先翻一下日记确认编号。`);
        db.entries = db.entries.filter((e) => !ids.includes(e.id.toLowerCase()));
        if (!save(db)) return err('删除失败：文件写不进去（看控制台日志）。');
        log(`撕掉 ${hit.length} 页日记：${hit.map((e) => e.id).join(',')}${args?.reason ? `（${clean(args.reason, 40)}）` : ''}`);
        return { content: `撕掉了 ${hit.length} 页：${hit.map((e) => `${e.id}（${e.date}）`).join('、')}。还剩 ${db.entries.length} 篇。` };
      } catch (e) {
        return err(`删除失败：${e?.message ?? e}`);
      }
    }
  };
}

// ─────────────────────────────────────────────── 生命周期
export function setup(api) {
  cfgFn = api?.config;
  log = api?.log ?? (() => {});
  warn = api?.warn ?? (() => {});

  api.registerTool(toolWriteDiary());
  api.registerTool(toolReadDiary());
  api.registerTool(toolSearchDiary());
  api.registerTool(toolRemoveDiary());

  const db = migrateLegacy(load());
  const last = db.entries.slice().sort(byTimeDesc)[0];
  log(`日记本已就绪：共 ${db.entries.length} 篇${last ? `，最近一篇 ${last.date}` : '（还是空的）'}`);
}

/** 可用性判定必须同步：本技能没有外部依赖，直接放行。 */
export function available() {
  return true;
}

/**
 * 每轮注入：最近一篇的一句话 + （今天写了几篇 / 好几天没写了）。
 * 目的是让它记得前两天的情绪和想法，不用每次都先翻 —— 所以只给一句，不给全文。
 */
export function promptSections() {
  const out = [];
  try {
    const c = cfg();
    if (c.autoNote === false) {
      out.push({
        id: 'diary-manual-only',
        title: '日记本（只写点名要写的）',
        priority: 39,
        content: '当前设置是「不许自己起意写日记」：只有主人或群友明确让你写时才用 `diary__write_diary`（source 填 "asked"），别自己主动记。'
      });
    }
    if (c.injectDigest === false) return out;

    const db = load();
    if (!db.entries.length) return out;

    const last = db.entries.slice().sort(byTimeDesc)[0];
    const today = localDate();
    const ownToday = ownCountToday(db);
    const gapDays = Math.max(0, Math.round((Date.parse(`${today}T00:00:00`) - Date.parse(`${last.date}T00:00:00`)) / 86400000));

    const title = last.title || last.content.replace(/\s+/g, ' ').slice(0, 20);
    let text = `最近一篇日记：${last.date}《${clean(title, 30)}》`;
    // 只在"今天/昨天"的日记上贴正文。
    // 这条摘要的用途是"接着上次的情绪往下说"，隔了两天以上它就只是个书名了：
    // 贴出来会和灵魂层的「昨天：…」讲同一件事，而且是**过期的语气被当成当下的语气**
    // （实测 10-23 的"发呆"跟着 10-29 的"接住"一起进了提示词，模型两头都认）。
    const fresh = gapDays <= 1;
    const gist = fresh ? last.content.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (gist) text += ` —— ${gist}`;
    if (ownToday > 0) text += `。今天你已经写了 ${ownToday} 篇`;
    else if (gapDays >= 3) text += `。你已经 ${gapDays} 天没写了`;
    text += fresh
      ? '。想看全文用 `diary__read_diary`，想写就写（不用宣布）。'
      : '。想翻旧的按天用 `diary__read_diary`、按词用 `diary__search_diary`；想写就写（不用宣布）。';
    if (text.length > DIGEST_MAX_CHARS) text = `${text.slice(0, DIGEST_MAX_CHARS - 1)}…`;
    out.push({ id: 'diary-digest', title: '日记本（最近）', priority: 36, content: text });
  } catch (e) {
    warn(`日记摘要生成失败：${e?.message ?? e}`);
  }
  return out;
}
