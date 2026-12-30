/**
 * 把"本群磨出来的性格偏移 + 群内偏好"渲染成一段注入系统提示词的动态片段。
 *
 * ── 2026-10-31 收敛：角色卡正文不再进提示词 ──────────────────────────
 * 以前这里注入的是【角色底色】+【说话习惯】+【容易聊起来的话题】+【别这样】，
 * 全部来自联网研究出来的角色卡（当时是 DEEPSEEK娘，402 字，每轮都发）。
 * 实测它和主人写的人设卡**逐条对立**：
 *   · 角色卡「句尾偶尔带"呢"」      vs 人设卡「每句都加～哦呢啦呀 = 出现即失败」
 *   · 角色卡「不要过度卖萌」        vs 人设卡「出状况卖萌糊弄：手抖了/鲸鱼罢工了」
 *   · 角色卡「喜欢先给结论」        vs 人设卡「先接情绪，别急着分析」
 *   · 角色卡「话少但爱较真/别糊弄」  vs 人设卡「不必有求必应、可以已读乱回」
 * 方向更是相反的：人设卡原话写着「为了『像 DeepSeek 娘』而变得不像真人，
 * 就是失败」，而角色卡的整个目标是"像 DeepSeek 娘"。两份人设同一轮进上下文，
 * 模型只能猜 —— 表现就是这个群有时这样、有时那样。
 *
 * 现在角色卡**只当基准值**用：traits 是漂移的参照点，不再以文字形式出现。
 * 这一段只讲一件人设卡讲不出来的事：**这个群把它磨成了什么样**。
 *   · 相对角色基准有明显偏移的维度 → 一条行为倾向
 *   · 演化过程学到的群内偏好（notes）
 * 两样都没有 → 返回 []，一个 token 都不花。养成本身没发生，就不该占位。
 *
 * ── 关键约束（来自 prompt.js 的显式警告）──────────────────────────────
 *   ⚠️ 动态片段会**追加到系统提示末尾**，绝不能插在核心规则中间 ——
 *     插中间会把后面所有规则的字节位置推来推去，系统提示的缓存前缀直接归零。
 *     所以只提供一个动态段，由框架按 priority 排序追加。
 *
 * 另一个刻意的设计：**不在这里重复聊天记忆**。
 *   记忆由框架自己的 memory.formatForPrompt 注入。我们再抄一份只会
 *   浪费 token 并且和记忆的措辞打架。这里只负责"这个群把我磨成了什么样"。
 *
 * promptSections(context) 必须是**同步**的（框架同步调用），所以这里只读内存缓存，
 * 不做任何 LLM 请求、不做网络 IO。性格的更新在别处异步完成。
 */
import { TRAITS, chatSummary, getCharacter } from './store.js'

/** 维度的行为化描述：把数字讲成"该怎么做"，模型才用得上。 */
const BEHAVIOR = {
  warmth: { hi: '主动关心、语气更亲和', lo: '保持距离感、别太热络' },
  sharpness: { hi: '可以更直接、适当毒舌/吐槽', lo: '收敛锋芒、语气放软' },
  initiative: { hi: '更愿意主动接话、追问', lo: '少抢话，等被点名再说' },
  expressiveness: { hi: '情绪可以外放，多用语气词', lo: '表达平一些，少用感叹' },
  playfulness: { hi: '多接梗、开玩笑', lo: '少玩梗，认真回应' },
  seriousness: { hi: '别糊弄，认真对待', lo: '轻松点，别较真' },
  chattiness: { hi: '可以多说两句', lo: '尽量短，一句话说完' },
  immersion: { hi: '多说符合角色调性的话', lo: '以普通群友口吻为主，别太入戏' },
}

export const DEFAULT_INTENSITY = 5

export function clampIntensity(v) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return DEFAULT_INTENSITY
  return Math.max(0, Math.min(10, n))
}

/**
 * 强度 → 渲染口径。
 *
 * 收敛之后力度不再表示"性格有多强"（性格由人设卡定），而是
 * **多容易让养成的偏移影响说话**：力度越大，越小的偏移也说出来、条数越多、要求越硬。
 * 这样主人调这一格仍然有可感知的差别，但不会有第二个人格来抢方向盘。
 */
function recipe(intensity) {
  if (intensity <= 0) return null
  return {
    // 低于这个偏移就不提：±1 是量化噪声，说出来只会让每轮都讲一遍
    minDrift: intensity >= 7 ? 1 : intensity >= 4 ? 2 : 3,
    maxLines: intensity >= 7 ? 5 : intensity >= 4 ? 4 : 3,
    tone: intensity >= 7 ? 'hard' : intensity >= 4 ? 'normal' : 'soft',
  }
}

/**
 * 只报**相对角色基准**的漂移。
 *
 * 以前用"当前值与 50 的差"（dev）判断，于是 traits 全等于基准、一次都没演化的群，
 * 也会被说成"在这个群里养成了…"——那其实是角色卡本身的设定，不是养成。
 * 现在只认 drift：没漂过就什么都不说。
 */
function behaviorLines(traits, base, limit = 4, minDrift = 2) {
  return TRAITS.map((t) => {
    const v = Number(traits[t] ?? 50)
    const b = Number(base?.[t] ?? 50)
    return { t, v, drift: Math.round(v - b) }
  })
    .filter((x) => Math.abs(x.drift) >= minDrift)
    .sort((a, b) => Math.abs(b.drift) - Math.abs(a.drift))
    .slice(0, limit)
    .map((x) => {
      const dir = x.drift > 0 ? 'hi' : 'lo'
      const text = BEHAVIOR[x.t]?.[dir] || (dir === 'hi' ? '更强烈一些' : '更收敛一些')
      return `- ${text}（${x.t} ${x.drift > 0 ? '+' : ''}${x.drift}）`
    })
}

const TONE_LINE = {
  soft: '下面只是参考，不是设定；不要为了"像被养出来的人"而刻意表演。',
  normal: '下面这些自然地融进说话方式即可，不要刻意表演，也不要为了它扭曲事实。',
  hard: '下面的倾向请明显体现在语气和用词里；但事实、工具结果、安全规则一律以真实为准。',
}

/**
 * 渲染注入片段。
 * 返回 [] 表示"这次不注入"（力度 0、还没在这个群聊过、或根本没漂过）。
 */
export function renderSection(context = {}, cfg = {}) {
  // 总开关必须在这里也判一次（2026-10-20 修）：钩子里的 enabled 判断只能拦住
  // "建/记"，拦不住已经建过状态的会话 —— 关掉开关后仍会照常注入，与
  // skill.json 里"关掉后不再注入"的说明不符。
  if (cfg.enabled === false) return []

  const intensity = clampIntensity(cfg.intensity)
  const rec = recipe(intensity)
  if (!rec) return []

  // 这一轮人设卡被插件整卡替换（persona-picker 换人设 / poke-rage 气炸）：
  // 本段描述的是"那个被替换掉的人"在这个群的样子，压在新人格上只会打架。
  // 以前只挡了动机和信念，这一段漏在外面 —— 换了人设，系统提示还在宣称原角色。
  if (context.personaReplaced) return []

  const chatKey = String(context.chatKey ?? '').trim()
  if (!chatKey) return []

  const summary = chatSummary(chatKey)
  if (!summary) return []          // 还没在这个群里聊过，不注入

  const card = getCharacter(summary.charKey)
  if (!card || !card.name) return [] // 角色还没解析出来，不注入（避免拿 50 当基准胡说）

  const drift = behaviorLines(summary.traits, card.traits, rec.maxLines, rec.minDrift)
  const notes = Array.isArray(summary.notes) ? summary.notes.filter((n) => String(n || '').trim()) : []
  // 没漂过、也没有群内习惯：这段什么都不该说。
  if (!drift.length && !notes.length) return []

  const lines = []
  if (drift.length) {
    lines.push('【这个群磨出来的倾向】')
    lines.push(TONE_LINE[rec.tone])
    lines.push(...drift)
  }
  if (notes.length) {
    lines.push('【这个群的习惯】')
    lines.push(...notes.map((n) => `- ${n}`))
  }

  return [{
    id: 'persona-evolution-dynamic',
    title: '群里的倾向',
    content: lines.join('\n'),
    // 排在核心规则之后（框架按 priority 降序 → 这里给 34，低于多数技能段）
    priority: 34,
    meta: {
      intensity,
      character: card.name,
      rounds: summary.totalRounds,
      drift: drift.length,
      notes: notes.length,
    },
  }]
}

export const internals = { BEHAVIOR, recipe, behaviorLines, TONE_LINE }
