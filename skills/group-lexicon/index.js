/**
 * 群内说法自学习（group-lexicon）—— 主入口。
 *
 * 要解决的问题（用户原话）：
 *   "严格按照提示词样板对话有些死板，需要模型自我更新。比如 大白饭 = token，
 *    提示词里不写入，机器人就永远不承认。"
 *
 * 换句话说：**这套东西不能靠人往 prompt 里手写**。群里的说法每周都在变，
 * 人补不过来；缺的机制是"听到 → 记住 → 下次就会用"。
 *
 * 三条学习路径（按成本从低到高）：
 *   ① 本地句式抽取（零 token，同步）：把 token 叫大白饭 / 大白饭就是 token
 *   ② 模型主动记（它自己判断"这词我不懂"，调 learn 工具）—— 最准
 *   ③ 后台模型精修（有冷却，低频）：没有显式定义、但上下文能推断时兜底
 *
 * 注入走 promptSections（同步、只读缓存）：只把**当轮聊天里出现的词** +
 * 少量最近常用的词塞进去，不整本词表灌提示词。
 *
 * ⚠️ 与 persona-evolution 学到的一个教训保持一致：注入前必须确认
 *    「本会话的状态键」存在，否则钩子里的学习成果永远没机会被渲染。
 *    这里的状态键就是 chatKey 本身（词表按群存），不需要额外初始化。
 */
import { setSkillConfig } from '../../src/skills/config.js'

import {
  chatKeyOf, getChat, listAll, listUsable, load, reload, removeTerm, save, stats,
  termKeyOf, touchTerm, upsertTerm, blockTerm, isBlocked, listBlocked, unblockTerm,
} from './store.js'
import { extractDefinitions, hasDefinitionCue, hasQuestionCue } from './extract.js'
import { available as llmAvailable, extractJargonFromChat } from './llm.js'

const SKILL_ID = 'group-lexicon'
const TOOL_PREFIX = 'group-lexicon__'

let api = null

/** 本轮触发文本（promptSections 拿不到 triggerEntries，只能由 before-context 暂存）。 */
const triggerCache = new Map()   // key(sessionId|chatKey) → { chatKey, text, ts }
/** 后台 LLM 学习的冷却：避免每轮都发一次模型请求。 */
const llmCooldown = new Map()    // chatKey → ts
const learning = new Set()       // chatKey，防并发
/**
 * 熔断：主模型是推理型时（如 amd 的 Qwen3.8-Flash-Next），让它抽词会思考几十秒、
 * 甚至把 max_tokens 全烧在思考上（finish_reason=length、正文为空）。
 * 实测 2026-10-20：2400 token 预算仍超时 60s。所以一旦出现超时/空正文，
 * 六小时内不再尝试 —— 后台任务不能变成持续烧钱的漏洞。
 */
let llmBrokenUntil = 0

function cfgOf() {
  try {
    return api?.config?.() || {}
  } catch {
    return {}
  }
}

function log(...a) {
  try { api?.log?.(...a) } catch { /* 忽略 */ }
}
function warn(...a) {
  try { api?.warn?.(...a) } catch { /* 忽略 */ }
}

// ── 学习 ────────────────────────────────────────────────────────────────

function triggerTextOf(entries) {
  const list = Array.isArray(entries) ? entries : []
  return list
    .map((e) => String(e?.text ?? '').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 1500)
}

function evidenceOf(entries, text) {
  const list = Array.isArray(entries) ? entries : []
  const hit = list.find((e) => String(e?.text ?? '').includes(text))
  const who = hit?.senderName || hit?.senderId || '群友'
  const id = hit?.senderId ? `(${hit.senderId})` : ''
  const t = String(hit?.text ?? text).replace(/\s+/g, ' ').slice(0, 60)
  return `${who}${id}: ${t}`
}

/**
 * 「谁教的」（B6，2026-11-09）：返回触发批里**最早说出含该词那句话**的人。
 * 形状 "名字(QQ号)"，找不到人时空串。
 */
function teacherOf(entries, term) {
  const list = Array.isArray(entries) ? entries : []
  const t = String(term ?? '')
  const hit = list.find((e) => !isNoiseEntry(e) && String(e?.text ?? '').includes(t))
  if (!hit) return ''
  const name = String(hit?.senderName || '').trim()
  const id = String(hit?.senderId || '').trim()
  if (!name && !id) return ''
  return id ? `${name || '群友'}(${id})` : name
}

/**
 * 系统占位消息（拍一拍 / 图片 / 表情 / 引用）不能当学习材料。
 * 实测 2026-10-20：一条「[拍一拍] 铃研(QQ:3022985981) 拍了拍 我」
 * 被括号规则抽成了「铃研 = QQ:3022985981」，纯噪声。
 */
function isNoiseEntry(e) {
  const t = String(e?.text ?? '')
  if (!t) return true
  if (/^\s*\[(拍一拍|图片|表情|引用|视频|语音|文件|动画表情|链接|合并转发)/.test(t)) return true
  if (/拍了拍|收到红包|撤回了一条消息|加入群聊|邀请.*加入/.test(t)) return true
  return false
}

function cleanEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((e) => !isNoiseEntry(e))
}

/** ① 本地句式抽取：同步、零成本。 */
function learnFromText(chatKey, entries, { max = 3 } = {}) {
  const clean = cleanEntries(entries)
  const text = triggerTextOf(clean)
  if (!text) return 0
  const cands = extractDefinitions(text, { max })
  let added = 0
  for (const c of cands) {
    const r = upsertTerm(chatKey, {
      term: c.term,
      meaning: c.meaning,
      confidence: c.confidence,
      source: 'heuristic',
      evidence: evidenceOf(clean, c.term),
      learnedFrom: teacherOf(clean, c.term),
    })
    if (r.action === 'added' || r.action === 'updated') {
      added += 1
      log('记下群内说法：%s = %s（conf %.2f，%s）', c.term, c.meaning, c.confidence, c.pattern)
    }
  }
  return added
}

/** ③ 后台模型精修：不 await、失败不影响本轮，带冷却。 */
function maybeLearnWithLLM(chatKey, entries) {
  const cfg = cfgOf()
  // 默认关闭：这条路要花 token，而且碰上推理型模型会长时间卡住。
  // 用户明确打开（且模型够快）才走。
  if (cfg.useLLM !== true) return
  if (Date.now() < llmBrokenUntil) return
  if (!llmAvailable()) return

  const clean = cleanEntries(entries)
  const text = triggerTextOf(clean)
  if (!text) return
  if (!hasQuestionCue(text) && !hasDefinitionCue(text)) return

  const cooldownMin = Math.max(1, Math.min(240, Number(cfg.learnCooldownMin) || 20))
  const last = llmCooldown.get(chatKey) || 0
  if (Date.now() - last < cooldownMin * 60000) return
  if (learning.has(chatKey)) return

  learning.add(chatKey)
  llmCooldown.set(chatKey, Date.now())
  void (async () => {
    try {
      const lines = clean
        .map((e) => `${e?.senderName || e?.senderId || '群友'}：${String(e?.text ?? '').slice(0, 120)}`)
        .filter((s) => s.length > 4)
        .slice(-24)
      const existing = listAll(chatKey, 60).map((t) => t.term)
      const r = await extractJargonFromChat(lines, { existingTerms: existing, fetchImpl: api?.fetch })
      if (!r.ok) {
        if (/超时|没有正文/.test(r.error || '')) {
          llmBrokenUntil = Date.now() + 6 * 3600 * 1000
          warn('后台抽词已熔断 6 小时（模型过慢 / 思考吃光预算）：%s', r.error)
        } else if (r.error && !/样本太少/.test(r.error)) {
          warn('后台学习失败：%s', r.error)
        }
        return
      }
      for (const it of r.items) {
        const g = upsertTerm(chatKey, {
          term: it.term,
          meaning: it.meaning,
          confidence: it.confidence,
          source: 'llm',
          evidence: it.evidence,
          learnedFrom: teacherOf(clean, it.term),
        })
        if (g.action === 'added' || g.action === 'updated') {
          log('后台学到说法：%s = %s（conf %.2f）', it.term, it.meaning, it.confidence)
        }
      }
    } catch (e) {
      warn('后台学习异常：%s', e?.message || e)
    } finally {
      learning.delete(chatKey)
    }
  })()
}

// ── 生命周期 ────────────────────────────────────────────────────────────

async function onBeforeContext(context) {
  const cfg = cfgOf()

  if (cfg.resetAll) {
    const st = load()
    st.chats = {}
    save()
    reload()
    try { setSkillConfig(SKILL_ID, { resetAll: false }) } catch { /* 下次再说 */ }
    log('已按配置清空所有群的词表')
    return
  }

  if (cfg.enabled === false) return
  const chatKey = chatKeyOf(context?.chatKey)
  if (!chatKey) return

  const entries = Array.isArray(context?.triggerEntries) ? context.triggerEntries : []
  const text = triggerTextOf(entries)
  const key = String(context?.sessionId || chatKey)
  if (text) triggerCache.set(key, { chatKey, text, ts: Date.now() })
  // 顺手清掉过期缓存（10 分钟没用就丢，避免 Map 无限长）
  if (triggerCache.size > 200) {
    const now = Date.now()
    for (const [k, v] of triggerCache) if (now - v.ts > 600000) triggerCache.delete(k)
  }

  if (cfg.autoLearn !== false && text) {
    try { learnFromText(chatKey, entries) } catch (e) { warn('句式抽取异常：%s', e?.message || e) }
    maybeLearnWithLLM(chatKey, entries)
  }
}

// ── 注入 ────────────────────────────────────────────────────────────────

function renderSection(context = {}, cfg = {}) {
  if (cfg.enabled === false) return []

  const chatKey = chatKeyOf(context?.chatKey)
  if (!chatKey) return []

  const minConf = Math.max(0.5, Math.min(0.95, Number(cfg.minConf) || 0.7))
  const usable = listUsable(chatKey, { minConf, minHits: 2 })
  const hintOn = cfg.alwaysHint !== false

  const key = String(context?.sessionId || chatKey)
  const cached = triggerCache.get(key)
  const trigger = cached && cached.chatKey === chatKey ? cached.text : ''

  const max = Math.max(0, Math.min(12, Number(cfg.injectMax) || 6))
  // 命中当轮聊天的词优先 —— "刚好在说这个，就顺手把意思带上"。
  // 没命中时只带 2 条"最近常用"（保持熟悉度），不把整张表铺进提示词：
  // 词表长了以后每轮都塞 6 个无关词，既费 token，也会把机器人带成乱用黑话。
  const hitNow = []
  const rest = []
  for (const t of usable) {
    if (trigger && trigger.includes(t.term)) hitNow.push(t)
    else rest.push(t)
  }
  const ambientMax = hitNow.length ? max : Math.min(2, max)
  const picked = [...hitNow.slice(0, max), ...rest.slice(0, Math.max(0, ambientMax - hitNow.length))]

  if (!picked.length && !hintOn) return []

  const lines = []
  if (picked.length) {
    lines.push('【群里的说法】这个群有自己的叫法，按下面的意思理解，跟着用就行 —— 别纠正群友，也不用追问"那是什么"。')
    for (const t of picked) {
      const mean = String(t.meaning || '').replace(/\s+/g, ' ').slice(0, 40)
      lines.push(`- ${t.term} = ${mean}`)
    }
  }  if (hintOn) {
    lines.push(picked.length
      ? `群里出现这里没有、你又拿不准的说法时，用 ${TOOL_PREFIX}learn 记下来再顺着聊；不确定就先按字面应，别硬编。`
      : `【群里的说法】遇到群里特有、你又拿不准的说法（比如某个词不像字面意思），用 ${TOOL_PREFIX}learn 记下它指什么；拿不准就按字面聊，别硬编。`)
  }

  // 命中即记一次"用到"，让活跃词排前、死词自然沉底（只改内存，下次写入时落盘）
  for (const t of picked) {
    try { touchTerm(chatKey, t.term) } catch { /* 忽略 */ }
  }

  return [{
    id: 'group-lexicon-dynamic',
    title: '群里的说法',
    content: lines.join('\n'),
    priority: 36,
    meta: { matched: hitNow.length, injected: picked.length, known: usable.length },
  }]
}

// ── 工具 ────────────────────────────────────────────────────────────────

/** 群聊门控：改设定的操作只在被 @ / 拍一拍（档位 1）或私聊时受理。 */
function gate(ctx, action = '修改词表') {
  if (ctx?.kind === 'private') return ''
  const tier = Number(ctx?.session?.contextTier)
  if (tier === 1) return ''
  if (!Number.isFinite(tier)) return ''
  return `这次在群里没被点名（档位 ${tier}），${action}只在被 @ 或拍一拍时受理。`
    + '把这条当作没发生，正常聊别的就行。'
}

function ok(content) { return { content: String(content ?? '') } }
function err(content) { return { content: String(content ?? ''), isError: true } }

function registerTools() {
  // ── 1. 记下一个说法（本技能的核心：模型自我更新）──
  api.registerTool({
    id: 'learn',
    name: '记住群里的说法',
    description: '群里出现你拿不准、或明显不是字面意思的说法时调用。'
      + '把"词"和"它在群里指什么"一起记下来，以后在这个群就会按这个意思理解并使用。'
      + '例如有人把 token 叫"大白饭"，就记 term=大白饭、meaning=token/模型用量。',
    parameters: {
      type: 'object',
      properties: {
        term: { type: 'string', description: '词本身，1~12 字，例如 大白饭' },
        meaning: { type: 'string', description: '它在群里指什么，20 字以内，例如 token（模型用量/算力）' },
        evidence: { type: 'string', description: '哪句话让你这么判断（可选，原话片段）' },
      },
      required: ['term', 'meaning'],
      additionalProperties: false,
    },
    async execute(ctx, args) {
      const chatKey = chatKeyOf(ctx?.chatKey)
      if (!chatKey) return err('不知道当前是哪个群。')
      const term = String(args?.term ?? '').trim()
      const meaning = String(args?.meaning ?? '').trim()
      if (!termKeyOf(term)) return err('这个词不合法（1~12 字，不能带空格标点）。')
      if (meaning.length < 2) return err('还得告诉我它指什么。')
      // 触发批里谁在说这个词（B6：记"谁教的"，可解释、可追溯）
      const teacher = teacherOf(Array.isArray(ctx?.triggerEntries) ? ctx.triggerEntries : [], term)
      const r = upsertTerm(chatKey, {
        term,
        meaning,
        confidence: 0.85,
        source: 'model',
        evidence: String(args?.evidence ?? '').slice(0, 120),
        learnedFrom: teacher,
      })
      if (!r.entry) {
        // 被黑名单挡下要说明白 —— 模型需要知道"不是没记上，是主人不让学"
        if (r.action === 'blocked') {
          return ok(`「${term}」之前有人说过别学这个词，我就不记了。按字面意思聊就行。`)
        }
        return err('没记下来（这个词或意思为空）。')
      }
      if (r.action === 'conflict-ignored') {
        return ok(`「${term}」我已经记成「${r.entry.meaning}」了，先不动。要是之前记错了，跟我说一声我改。`)
      }
      return ok(`记住了：${term} = ${r.entry.meaning}。以后这个群里就按这个意思来，不会再问一遍。`)
    },
  })

  // ── 2. 查看已学的说法 ──
  api.registerTool({
    id: 'list',
    name: '查看群里的说法',
    description: '查看这个群已经学会的黑话/别称。'
      + '当用户问"这个群有什么黑话""xx 你知道是什么意思吗""你都记住了什么"时调用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(ctx) {
      const chatKey = chatKeyOf(ctx?.chatKey)
      if (!chatKey) return err('不知道当前是哪个群。')
      const all = listAll(chatKey, 80)
      if (!all.length) return ok('这个群我还没学到什么特别的说法。')
      const usable = listUsable(chatKey, { minConf: 0, minHits: 0, limit: 80 })
      const confirmed = new Set(usable.map((t) => t.term))
      const rows = all.slice(0, 20).map((t) => {
        const flag = confirmed.has(t.term) ? '' : '（还没确认，先记着）'
        return `- ${t.term} = ${t.meaning}${flag}`
      })
      return ok(`这个群我知道的说法（${all.length} 条）：\n${rows.join('\n')}`)
    },
  })

  // ── 3. 忘掉一个说法（写操作，门控）──
  api.registerTool({
    id: 'forget',
    name: '忘掉群里的某个说法',
    description: '用户说"这个不是那个意思""你记错了""别用这个词"时调用，把这条从词表里删掉。',
    parameters: {
      type: 'object',
      properties: { term: { type: 'string', description: '要删掉的词' } },
      required: ['term'],
      additionalProperties: false,
    },
    async execute(ctx, args) {
      const deny = gate(ctx, '改词表')
      if (deny) return err(deny)
      const chatKey = chatKeyOf(ctx?.chatKey)
      if (!chatKey) return err('不知道当前是哪个群。')
      const term = String(args?.term ?? '').trim()
      if (!removeTerm(chatKey, term)) {
        // 「别学这个词」路径：词根本没学过时，拉黑仍然有效 —— 主人的意图是
        // "以后也别学"，不是"删掉"。所以 forget 找不到词条时不是直接回"没记过"，
        // 而是顺手拉黑（B6）。已经拉黑过的词再次 forget 给出明确回执。
        if (isBlocked(chatKey, term)) return ok(`「${term}」本来就在别学名单里，我不会记它。`)
        blockTerm(chatKey, term)
        return ok(`「${term}」我没记过，已经放进别学名单 —— 以后有人再教我也不会学。`)
      }
      // 删掉的同时拉黑：说"别用这个词"就是"以后也别学"
      blockTerm(chatKey, term)
      return ok(`好，「${term}」忘掉了，也进了别学名单 —— 以后不会再学它。要再让我学的话，明确说"可以学${term}"就行。`)
    },
  })

  // ── 4. 查看词的来历（B6：学了什么、谁教的，主人问起时说得清）──
  api.registerTool({
    id: 'origin',
    name: '查说法的来历',
    description: '查某个群里已学的说法是谁教的、什么时候学的。'
      + '当用户问「你跟谁学的这个词」「这话谁教你的」「你怎么知道xx是这个意思」时调用。',
    parameters: {
      type: 'object',
      properties: { term: { type: 'string', description: '要查的词；留空 = 列出全部来历。' } },
      additionalProperties: false,
    },
    async execute(ctx, args) {
      const chatKey = chatKeyOf(ctx?.chatKey)
      if (!chatKey) return err('不知道当前是哪个群。')
      const term = String(args?.term ?? '').trim()
      const all = term ? listAll(chatKey, 300).filter((t) => termKeyOf(t.term) === termKeyOf(term)) : listAll(chatKey, 80)
      if (!all.length) {
        const blk = listBlocked(chatKey)
        const line = term && blk.some((tk) => tk === termKeyOf(term))
          ? `「${term}」在别学名单里，我没学过它。`
          : (term ? `「${term}」我没学过。` : '这个群我还没学到什么特别的说法。')
        return ok(line)
      }
      const fmt = (t) => {
        const who = t.learnedFrom || '没记下来源（老条目）'
        const when = t.learnedAt ? new Date(Number(t.learnedAt)) : (t.firstSeen ? new Date(Number(t.firstSeen)) : null)
        const d = when ? `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}` : '?'
        return `- ${t.term} = ${t.meaning}｜学自：${who}（${d}）`
      }
      return ok(`这些说法的来历：\n${all.map(fmt).join('\n')}`)
    },
  })
}

// ── 入口 ────────────────────────────────────────────────────────────────

export function setup(_api) {
  api = _api
  registerTools()
  const s = stats()
  api.log('已加载（群内说法 v1.0.0｜已记 %d 个群的 %d 条）', s.chats, s.terms)
}

/**
 * 动态注入点（必须模块导出：plugin-loader 读的是 mod.promptSections）。
 * 同步、只读内存缓存 —— 绝不能在这里发请求。
 */
export function promptSections(context = {}) {
  return renderSection(context, cfgOf())
}

export function available() {
  return true
}

export function dispose() {
  api = null
  triggerCache.clear()
  llmCooldown.clear()
  learning.clear()
}

export const hooks = {
  'before-context': onBeforeContext,
}

export const internals = {
  renderSection,
  learnFromText,
  maybeLearnWithLLM,
  triggerTextOf,
  cfgOf,
  teacherOf,
  learnFromEntries: (chatKey, entries) => learnFromText(chatKey, entries),
}
