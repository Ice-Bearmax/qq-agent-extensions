// 被纠正即学 · 查看与清理（LLM 型 / skills/）
//
// 只把 correction-learning 插件的 `correction.learn` 能力包装成一个模型可调的
// 工具：list / remove / clear / status。插件是确定性型（后台夜里提炼），
// 这里是 LLM 型（让主人能查能删）。两者通过 `requires: ['correction.learn']` 绑定。
//
// 第一阶段不自动注入：这个技能只负责「查看与清理」，不改变机器人发言。
// 工具通过 api.registerTool 注册（与 skills/memory-recall 同款），id 简名 'learn'
// → 全名 correction-learn__learn。
const CAP = 'correction.learn';
const DEFAULTS = { defaultLimit: 20 };

let cfgFn = null;
let capability = () => undefined;
let hasCapability = () => false;
let log = () => {};
let warn = () => {};

function cfg() {
  const raw = (cfgFn ? cfgFn() : null) || {};
  return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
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
function ready() {
  try {
    if (typeof hasCapability === 'function' && hasCapability(CAP)) return true;
  } catch { /* 落到下面 */ }
  try { return capability(CAP) !== undefined; } catch { return false; }
}

/** 调用能力：同步/异步兼容。 */
async function callCap(args) {
  try {
    const out = capability(CAP, args);
    if (out && typeof out.then === 'function') return await out;
    return out;
  } catch (error) {
    warn(`调用 ${CAP} 失败：${error?.message ?? error}`);
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** 把返回渲染成人话（模型工具结果只给 content 字符串）。 */
function render(res, mode) {
  if (!res || res.ok === false) return `【纠正记录】出错了：${res?.error || '插件没有返回结果'}。`;
  if (mode === 'status') return `【纠正记录】现有 ${res.active} 条（含已删痕迹共 ${res.total} 条）。`;
  if (mode === 'remove') return res.removed ? `【纠正记录】已删掉 ${res.id}。` : `【纠正记录】没找到 ${res.id}（或已经删过了）。`;
  if (mode === 'clear') return `【纠正记录】清空了 ${res.cleared} 条（软删留痕，可回滚）。`;
  const items = Array.isArray(res.items) ? res.items : [];
  if (!items.length) return '【纠正记录】目前没有记下任何纠正。';
  const lines = items.map((it) =>
    `· [${it.id}] ${it.ts ? new Date(Number(it.ts)).toISOString().slice(0, 10) : ''} ${it.teacher} 在 ${it.chatKey}：「${it.wrongText}」→「${it.rightText}」（${it.topic}，分 ${it.score}）`
  );
  return `【纠正记录】共 ${items.length} 条（旧说法 → 该用的新说法）：\n${lines.join('\n')}`;
}

export function setup(api) {
  cfgFn = api?.config;
  log = api?.log ?? (() => {});
  warn = api?.warn ?? (() => {});
  capability = typeof api?.capability === 'function' ? api.capability : (() => undefined);
  hasCapability = typeof api?.hasCapability === 'function' ? api.hasCapability : (() => false);

  api.registerTool({
    id: 'learn',
    name: '纠正记录：查看 / 删除 / 清空',
    description: '查看/删除/清空「群友纠正机器人说法」的后台记录（独立库，第一阶段只记录不注入）。'
      + '主人问「你记下过哪些纠正」「我教过你什么」用 mode=list；要删某条用 remove 传 id；'
      + '说「清空」「都忘了」用 clear；看库存用 status。没被问就别翻。',
    category: 'memory',
    icon: '📝',
    defaultEnabled: true,
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['list', 'remove', 'clear', 'status'], description: '动作' },
        chatKey: { type: 'string', description: '按群过滤（list/clear 用），如 group:183449302' },
        id: { type: 'string', description: '要删的条目 id（remove 用，list 结果里有）' },
        includeDeleted: { type: 'boolean', description: 'list 时是否连已软删的痕迹一起列' },
        limit: { type: 'number', description: 'list 返回条数上限，默认 20' }
      },
      required: ['mode']
    },
    async execute(ctx, args) {
      const raw = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      if (!ready()) return { content: '纠正记录通道没接通（被纠正即学插件未启用或还在加载）。' };
      const mode = ['list', 'remove', 'clear', 'status'].includes(String(raw?.mode)) ? String(raw.mode) : 'list';
      const res = await callCap({
        mode,
        chatKey: str(raw?.chatKey, 40) || null,
        id: str(raw?.id, 60) || null,
        includeDeleted: raw?.includeDeleted === true,
        limit: num(raw?.limit, cfg().defaultLimit, 1, 100)
      });
      return { content: render(res, mode) };
    }
  });

  const timer = setTimeout(() => {
    try { log(`被纠正即学（查看/清理）已就绪：通道${ready() ? '已接通' : '未接通'}`); } catch { /* 忽略 */ }
  }, 0);
  timer.unref?.();
}

/** 自检：真正的依赖由 manifest.requires 判定，这里不额外拦。 */
export function available() {
  return true;
}
