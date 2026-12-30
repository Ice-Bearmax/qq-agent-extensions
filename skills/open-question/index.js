// 没结论的事 · 主动提问台账（LLM 型 / skills/）
//
// 让模型在对话里主动记录「群里有没下结论 / 没搞明白的事」，由 B2 的主动调度
// （src/open-questions.js 的 planAskQuestion）在开后挑选一条、抛给最可能知道的人。
// 模型主动调工具 = 零额外模型调用，与 memory.todo 同款纪律。
import { createLedger, normalizeQuestion, validateQuestion, questionId, normText } from '../../src/open-questions.js';
import { DATA_DIR, getConfig } from '../../src/config.js';

const DEFAULTS = { defaultLimit: 20 };
let cfgFn = null;
let log = () => {};
let warn = () => {};
// 自检注入（仅在 api._testAskQuestion 存在时生效）：让自检能**确定性**地覆盖
// 「开 / 关」两个分支，而不用去改线上 config.json（那等于拿生产配置换测试）。
// 与 api._testBaseDir 同款纪律：生产环境永远不会传这个字段。
let askOverride = null;

function cfg() {
  const raw = (cfgFn ? cfgFn() : null) || {};
  return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
}

/**
 * 主动提问（下游 `planAskQuestion`）此刻到底开没开。
 *
 * ── 为什么必须有这段（2026-11-17，A 类诊断 §6）────────────────────────
 * 这个工具写的是台账，读它的是 `orchestrator.js:3165-3178` 的主动调度，而那个读点
 * 被 `proactive.askQuestion.enabled === true` 门住、**出厂默认 false**。
 * 于是它一度是「只写不读的死路」：工具常驻、提示词还点名让它记，模型却完全看不出
 * 记下来的东西根本不会被提起 —— 白占提示词位置，主人也看不出来。
 *
 * 修法选保守那条（不改线上行为）：**把状态如实说出来**。开关关着时，add/list 的
 * 返回里直接写「主动提问是关着的，不会被自己提起」。等主人观察完台账、真把开关
 * 打开，同一段文案自动变成「开着 + 冷却/上限」—— 不需要改代码、不需要重启。
 *
 * ⚠️ 必须**每次调用现读**，不能在 setup() 里算一次：`POST /api/config` 是即时生效的，
 *    缓存下来就会出现「主人刚打开、工具还说关着」的反向误导。
 */
function askQuestionState() {
  let aq = {};
  try {
    aq = askOverride || (getConfig()?.proactive?.askQuestion || {});
  } catch { aq = askOverride || {}; }   // 配置层异常时按"关着"如实说，绝不抛进工具返回
  return {
    enabled: aq.enabled === true,
    cooldownHours: Math.max(0, Number(aq.cooldownHours) || 24),
    maxPerDay: Math.max(1, Number(aq.maxPerDay) || 1)
  };
}

/**
 * 台账的一句话状态说明（add 与 list 用）。
 * @param {'item'|'ledger'} kind  item=单条（add 刚记的那条）· ledger=整个台账（list）
 */
function askQuestionNote(kind = 'item') {
  const st = askQuestionState();
  const what = kind === 'ledger' ? '台账里的事' : '这条';
  if (st.enabled) {
    return `（主动提问开着：${what}冷却 ${st.cooldownHours} 小时、每群每天最多问 ${st.maxPerDay} 条，到点可能被挑中提起一次。）`;
  }
  return `（主动提问是关着的：${what}只进台账，不会被自己主动提起；要看就用 list 查。）`;
}

function renderList(items) {
  if (!items.length) {
    return `【没结论的事】目前一条都没记。${askQuestionNote('ledger')}`;
  }
  const lines = items.map((it) =>
    `· [${it.id}] ${it.status === 'resolved' ? '✅' : '❓'} ${it.text}（${it.topic}｜猜 ${it.whoMightKnow.join('/') || '?'}｜${it.status === 'resolved' ? '已解决' : '待问'}）`
  );
  return `【没结论的事】共 ${items.length} 条：\n${lines.join('\n')}\n${askQuestionNote('ledger')}`;
}

export function setup(api) {
  cfgFn = api?.config;
  log = api?.log ?? (() => {});
  warn = api?.warn ?? (() => {});
  // 自检钩子：只在自检里传，生产 undefined → askQuestionState 走真实 getConfig()
  askOverride = (api?._testAskQuestion && typeof api._testAskQuestion === 'object') ? api._testAskQuestion : null;

  // 绑定目录：自检可注入 api._testBaseDir 走临时目录，零污染线上；生产走唯一真源 DATA_DIR。
  const ledger = createLedger((typeof api?._testBaseDir === 'string' && api._testBaseDir) || DATA_DIR);

  api.registerTool({
    id: 'open_question',
    name: '没结论的事：记 / 查 / 了结',
    // §292 精简：原 847 字。触发场景在提示词【自己的小本本】段里（「用 open_question
    // 的 add 记下来」），这里只留参数语义；chatKey/limit 模型从没传过，合并进说明。
    //
    // 2026-11-17（A 类诊断 §6.4③）：末尾加一句「关闭时只记不主动问」。
    // 这 30 来字是**必要的诚实**，不是冗词：不加的话，工具描述暗示「记下来以后会被
    // 主动提起」，而下游 `proactive.askQuestion.enabled` 出厂 false —— 模型会为一个
    // 不存在的行为付出调用，主人也永远看不出这条链是断的。只在开关关着时才这么说
    // 更好，但 description 是静态字段（每轮随 schema 下发、不能每轮算），所以写成
    // 条件句；**实际状态一律以工具返回为准**（见 askQuestionNote）。
    description: '记录「聊过但没下结论/没搞明白的事」，或查询/了结。'
      + 'add：text=事情（4~80 字）+ topic=话题词（2~8 字）+ whoMightKnow=可能知道的人（群昵称，≤3）；'
      + 'list：列出（includeResolved=true 连已解决的也列）；resolve/remove：按 id 了结或删。'
      + '注意：主动提问若关着，记下的只是台账、不会被主动提起（返回里会写明当前状态）。',
    category: 'memory',
    icon: '❓',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'resolve', 'remove'], description: '动作' },
        text: { type: 'string', description: 'add 时：是什么事（4~80 字）' },
        topic: { type: 'string', description: 'add 时：话题关键词（2~8 字）' },
        whoMightKnow: { type: 'array', items: { type: 'string' }, description: 'add 时：可能知道的人（≤3 个）' },
        chatKey: { type: 'string', description: '归属会话，默认当前会话，不用传' },
        id: { type: 'string', description: 'resolve/remove 时填条目 id' },
        includeResolved: { type: 'boolean', description: 'list 时连已解决的一并列' },
        limit: { type: 'number', description: 'list 条数上限，默认 20，不用传' }
      },
      required: ['action']
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      const action = ['add', 'list', 'resolve', 'remove'].includes(String(raw.action)) ? String(raw.action) : 'list';
      const chatKey = normText(raw?.chatKey || ctx?.chatKey || '');

      try {
        if (action === 'add') {
          const { question, validation } = normalizeQuestion({
            chatKey,
            text: raw.text,
            topic: raw.topic,
            whoMightKnow: raw.whoMightKnow,
            ts: Date.now()
          });
          if (!validation.ok) {
            return { content: `【没结论的事】记不进去：${validation.reasons.join('、')}。要写清「是什么事」+「话题词」+「谁可能知道」。` };
          }
          const r = ledger.add(question);
          return { content: r.action === 'duplicate'
            ? `【没结论的事】这条已经记过了（[${question.id}]），不重复加。${askQuestionNote('item')}`
            : `【没结论的事】记下了：${question.text}（猜 ${question.whoMightKnow.join('/') || '?'} 知道，[${question.id}]）${askQuestionNote('item')}` };
        }
        if (action === 'resolve') {
          const r = ledger.resolve(raw.id);
          return { content: r.resolved ? `【没结论的事】${raw.id} 标记为已解决。` : `【没结论的事】没找到 ${raw.id}。` };
        }
        if (action === 'remove') {
          const r = ledger.remove(raw.id);
          return { content: r.removed ? `【没结论的事】删掉了 ${raw.id}。` : `【没结论的事】没找到 ${raw.id}。` };
        }
        // list
        const items = ledger.list({
          chatKey: chatKey || null,
          includeResolved: raw.includeResolved === true,
          limit: Math.min(100, Math.max(1, Number(raw.limit) || cfg().defaultLimit))
        });
        return { content: renderList(items) };
      } catch (error) {
        warn(`open_question 出错：${error?.message ?? error}`);
        return { content: `【没结论的事】操作失败：${error?.message ?? error}` };
      }
    }
  });
}

/** 自检：依赖由 manifest 判定，这里不额外拦。 */
export function available() { return true; }
