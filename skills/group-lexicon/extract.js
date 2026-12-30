/**
 * 从群聊文本里抽「词 → 意思」的候选（纯本地、零 token）。
 *
 * 设计原则：**宁可漏，不可错**。
 *   抽错一个词（把"我 = 不想去"当成黑话）会让机器人后面主动用错词，
 *   比不懂难看得多。所以这里只认四种比较硬的句式，其余一律交给
 *   「模型自己调 learn 工具」或「后台 LLM 精修」两条路。
 *
 * 认的四种：
 *   ① 把 token 叫大白饭 / 管停电叫灰电   —— 最明确，conf 0.85
 *   ② 「大白饭」就是 token               —— 引号 + 定义，conf 0.8
 *   ③ 大白饭就是 token / 灰电 = 停电      —— 常见定义句，conf 0.6（需二次出现才注入）
 *   ④ 大白饭（token）                    —— 括号注释，conf 0.5（噪声最多，需二次出现）
 */

const TERM_OK = /^[\u4e00-\u9fa5A-Za-z0-9_]{2,10}$/
/**
 * 词里混进这些**语气助词**，几乎一定是句子碎片而不是"词"。
 *
 * ⚠️ 2026-11-16（§351）：「的」必须从这张表里拿掉。
 * 它在词内部极其常见且完全合理 ——「南亭的钥匙」「我的世界」「秋天的第一杯奶茶」。
 * 第一版把它算进来，导致真黑话「南亭的钥匙」直接被拒（反向验证抓到的）。
 * 剩下的都是纯语气词，出现在词里基本只能说明是句子碎片。
 */
const BAD_IN_TERM = /[了吗吧呢啊呀哦嗯嘛哈]/

/**
 * 以虚词 / 连词 / 代词 / 介词 / 副词开头的"词"几乎一定是句子碎片。
 *
 * ⚠️ 2026-11-16 加（§351）。为什么需要它：STOP_TERMS 是**精确匹配**，
 * 表里有「他」拦不住「因为他」、有「这」拦不住「那你」、有「现在」拦不住「你现在」。
 * 真机实测（lexicon.json 36 条里 35 条垃圾）：
 *   「因为他」= master ／「那你」= 神圣的肥鱼王了 ／「但」= 要骂
 *   「无非」= 怕用户拿ai做些不利于藤子的事 ／「我本来」= LPL上最强的上单
 * 用一条前缀规则把它们一次性挡掉，比无限往 STOP_TERMS 里加词可靠。
 */
const BAD_TERM_PREFIX = /^[但而且和与或则所以就才都也还又再很太更最不没别把被让给对从向往在于当虽如果因所的了着过吗呢吧啊呀哦嗯嘛哈我你他她它们这那哪谁啥怎无]/

/**
 * 释义里出现这些「半句开头」= 明显是从长句中间截断的，不是释义。
 *
 * ⚠️ 2026-11-16（§351）**必须收得很窄**。第一版把「那/这/将/把/就/也…」全塞进来，
 * 结果真黑话被误杀：
 *   「南亭的钥匙」指的是《张士超…》**这**首梗歌   ← 释义以「这」开头，是正常中文
 *   「群友说的白饭」其**实**就是 token              ← 左侧不是词，该拒（词不是靠这个拦的）
 * 「这/那」在释义开头极其常见且完全合理（"这个是…"），不能当前缀黑名单用。
 * 只留那些**几乎不可能出现在正常释义开头**的副词/助词。
 */
const BAD_MEANING_PREFIX = /^[将怕想觉认希]/

/** 释义结尾是这些 = 句子没说完（「将到来（约」「失败）：」）。 */
const BAD_MEANING_TAIL = /[（(：:、，,]$|约$/

/**
 * URL / 跟踪参数 / 哈希 的特征 —— 这些绝不是黑话。
 *
 * 真机实测（2026-11-16）：私聊里学出了
 *   「h_camp」= link&h_session_id=4qIuYRg12p2j…
 *   「trackid」= web_pegasus_0.router-web-pegasus-2479516   ← hits=2，**真进了提示词**
 *   「pm_id_from」= 333.1007.tianma.19-3-73.click&vd_source=  ← hits=2，**真进了提示词**
 *   「e」= b85b43cf8e5a8587e04fb5eb83952779总结一下这个视频
 * 它们能过原有的 looksLikeMeaning，因为那条只挡了 `http://` 开头和纯数字。
 */
const URL_OR_HASH = /[&?=]|https?:\/\/|_id=|session|trackid|vd_source|utm_|pegasus|tianma|[a-f0-9]{16,}/i

/**
 * 颜文字 / 表情符号当释义 —— 绝不是黑话定义。
 *
 * 真机实测（2026-11-16，900 条真实消息跑出来的候选）：
 *   「成就感来得快」= ๑>ᴗ<๑
 *   「看着我更别扭」= ´･ω･`
 *   「小肥鱼」= 。・ω・。
 * 这些是"括号里的颜文字被当成括号注释"造成的（规则④）。
 */
const EMOTICON = /[・･ωᴗεóòㅅ｡◕‿`´ฅ๑≧≦♥♡★☆→←↑↓…゜ﾟ]/u

/**
 * 释义是「ID：数字」/「QQ：数字」这类身份信息 —— 不是黑话。
 *
 * 真机实测：「喜欢混野房的老无极」= ID：1018024932，同一条重复抽了 5 次
 * （昵称里的括号 ID 被规则④ 当成了"括号注释"）。
 */
const ID_LIKE_MEANING = /^(id|qq|uin|群号|账号)\s*[:：]\s*\d+$/i

/** 代词 / 高频虚词 / 时间词：出现在"就是"左侧时基本都不是黑话。 */
const STOP_TERMS = new Set([
  '我', '你', '他', '她', '它', '咱', '俺', '您',
  '这', '那', '这个', '那个', '这样', '那样', '这里', '那里',
  '什么', '怎么', '为什么', '哪个', '谁', '多少', '啥',
  '我们', '你们', '他们', '她们', '它们', '大家', '咱们',
  '现在', '今天', '明天', '昨天', '刚才', '等会', '以后', '之前', '后来',
  '就是', '不是', '还是', '也是', '只是', '而是', '真', '很', '太',
  '一个', '一下', '一直', '一起', '一样', '一点', '一些',
  '东西', '事情', '时候', '问题', '意思', '说法', '名字', '地方', '情况', '样子',
  '可以', '应该', '可能', '必须', '需要', '觉得', '知道', '认为',
])

function looksLikeTerm(s) {
  const t = String(s ?? '').trim()
  if (!TERM_OK.test(t)) return false
  if (STOP_TERMS.has(t)) return false
  if (BAD_IN_TERM.test(t)) return false
  if (BAD_TERM_PREFIX.test(t)) return false
  if (/^\d+$/.test(t)) return false
  if (URL_OR_HASH.test(t)) return false
  return true
}

function looksLikeMeaning(s) {
  const t = String(s ?? '').trim()
  if (t.length < 2 || t.length > 60) return false
  // 以**纯虚词/连词**开头 = 多半是句子碎片（"就是不想去"里抽出的"不想去"）
  //
  // ⚠️ 2026-11-16（§351）：把「不 / 没 / 别 / 太 / 很 / 更 / 最」从这张表里拿掉。
  // 它们在释义开头完全正常：「摸鱼 = 不干活」「大肥鱼 = 很胖的鲸鱼」。
  // 第一版把它们当噪声拦掉，反向验证立刻抓到「摸鱼」被误杀。
  // 只留真正的连词/结构助词 —— 它们出现在释义开头几乎不可能是有意义的定义。
  if (/^[的了着过是和与及或而就也还都又]/.test(t)) return false
  if (/(吗|呢|吧|？|\?)$/.test(t)) return false
  if (/(怎么|为什么|是不是|难道|要不要)/.test(t)) return false
  // 账号 / 号码 / 链接 / 拍一拍 之类的系统信息不是释义
  // （实测 2026-10-20 把「铃研(QQ:3022985981)」抽成了"铃研 = QQ:3022985981"）
  if (/^(qq|vx|wx|微信|q)[:：]?\s*\d{4,}$/i.test(t)) return false
  if (/^\d{5,}$/.test(t)) return false
  if (/(拍了拍|t\.me|https?:\/\/|@\S+\.)/.test(t)) return false
  // 2026-11-16（§351）：URL 参数 / 跟踪码 / 哈希 不是释义。
  // 实测「trackid」= web_pegasus_0.router-web-pegasus-2479516 这类混进了提示词。
  if (URL_OR_HASH.test(t)) return false
  // 结尾是半个括号 / 单括号残片（「失败）：」「我)」「将到来（约」）—— 明显是断句残片
  if (/[（(：:）)]$/.test(t) && !/[）)]/.test(t)) return false
  // 2026-11-16（§351）：以助词/副词开头，或结尾是未完成的标点 → 是半句话不是释义
  if (BAD_MEANING_PREFIX.test(t)) return false
  if (BAD_MEANING_TAIL.test(t)) return false
  // 2026-11-16（§351）：颜文字 / 身份 ID 当释义 → 不是黑话定义
  if (EMOTICON.test(t)) return false
  if (ID_LIKE_MEANING.test(t)) return false
  return true
}

/** 括号内容里的常见噪声：表情、图注、补充说明、账号信息，不是释义。 */
const BAD_IN_PAREN = /(笑|图|表情|狗头|草|注|详见|见上|见下|转发|原图|截图|doge|hhh|qq|拍了拍|http)/i

const RULES = [
  {
    // ① 把 token 叫大白饭 / 管停电叫灰电 / 把 token 称作大白饭
    re: /(?:把|管)\s*([^\s，。！？：；、]{1,12})\s*(?:叫做|叫作|称作|称为|叫)\s*([\u4e00-\u9fa5A-Za-z0-9_]{1,12})/g,
    pick: (m) => ({ term: m[2], meaning: m[1], confidence: 0.85, pattern: 'call' }),
  },
  {
    // ② 「大白饭」就是 token
    re: /[「『“"]([^」』”"]{1,10})[」』”"]\s*(?:就是指|指的是|就是|意思是|等于|＝|=)\s*([^\s，。！？；]{1,40})/g,
    pick: (m) => ({ term: m[1], meaning: m[2], confidence: 0.8, pattern: 'quoted' }),
  },
  {
    // ③ 大白饭就是 token / 灰电 = 停电 / 大白饭指的是 token
    re: /([\u4e00-\u9fa5A-Za-z0-9_]{1,10})\s*(?:就是指|指的是|也就是说|就是|意思是|等于|＝|=|即)\s*([^\s，。！？；]{1,40})/g,
    pick: (m) => ({ term: m[1], meaning: m[2], confidence: 0.6, pattern: 'copula' }),
  },
  {
    // ④ 大白饭（token）
    re: /([\u4e00-\u9fa5A-Za-z0-9_]{1,10})\s*[（(]([^（）()]{2,24})[）)]/g,
    pick: (m) => ({ term: m[1], meaning: m[2], confidence: 0.5, pattern: 'paren' }),
  },
]

/**
 * 抽取候选。
 * @returns {{term:string, meaning:string, confidence:number, pattern:string}[]}
 */
export function extractDefinitions(text, { max = 3 } = {}) {
  const s = String(text ?? '')
  if (!s || s.length < 4) return []
  const out = []
  const seen = new Set()

  for (const rule of RULES) {
    rule.re.lastIndex = 0
    let m
    while ((m = rule.re.exec(s)) !== null) {
      const hit = rule.pick(m)
      const term = String(hit.term || '').trim()
      const meaning = String(hit.meaning || '').trim()
      if (!looksLikeTerm(term)) continue
      if (!looksLikeMeaning(meaning)) continue
      if (hit.pattern === 'paren' && BAD_IN_PAREN.test(meaning)) continue
      // 循环定义：意思里就是这个词本身
      if (meaning.toLowerCase() === term.toLowerCase()) continue
      const key = `${term.toLowerCase()}|${meaning.toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ term, meaning, confidence: hit.confidence, pattern: hit.pattern })
      if (out.length >= max) return out
    }
  }
  return out
}

/** 文本里出现了"求解释"的句式（大白饭是啥 / 这啥意思 / 什么梗）。 */
export function hasQuestionCue(text) {
  return /(是啥|是什么|啥意思|什么意思|啥东西|什么梗|啥梗|啥玩意|叫啥|怎么念|啥来头)/.test(String(text ?? ''))
}

/** 文本里出现了"定义"的句式。 */
export function hasDefinitionCue(text) {
  return /(就是|等于|＝|=|指的是|意思是|叫做|叫作|称作|称为)/.test(String(text ?? ''))
}

export const internals = { looksLikeTerm, looksLikeMeaning, STOP_TERMS, RULES }
