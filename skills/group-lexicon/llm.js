/**
 * 本技能自己的 LLM 调用（技能 API 白名单里没有 LLM 能力，只能自己发请求）。
 *
 * 与 persona-evolution/llm.js 同源：thinking 必须关掉（实测 deepseek-flash 在
 * 思考模式下会把 max_tokens 全烧在 reasoning_content 上，content 为空），
 * key 必须走 resolveApiKey()（手选提供商后 cfg.api.apiKey 是空的）。
 * 这里只保留本技能需要的那一小部分，避免跨技能 import 互相牵连。
 */
import { getConfig } from '../../src/config.js'
import { resolveApiKey } from '../../src/llm.js'

const DEFAULT_TIMEOUT = 25000

export function apiConf() {
  try {
    const c = getConfig()
    const api = c?.api || {}
    return {
      apiKey: String(resolveApiKey(c) || '').trim(),
      baseUrl: String(api.baseUrl ?? '').trim().replace(/\/+$/, ''),
      model: String(api.model ?? '').trim(),
    }
  } catch {
    return { apiKey: '', baseUrl: '', model: '' }
  }
}

export function available() {
  const c = apiConf()
  return Boolean(c.apiKey && c.baseUrl && c.model)
}

function thinkingOffParams(baseUrl, model) {
  const host = (() => {
    try { return new URL(baseUrl).host.toLowerCase() } catch { return String(baseUrl || '').toLowerCase() }
  })()
  const m = String(model || '')
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) return {}
  if (/(dashscope|aliyuncs)\.com$/i.test(host)) return { enable_thinking: false }
  if (/developer\.amd\.com\.cn$/i.test(host)) return { reasoning_effort: 'low' }
  if (/discovery-api\.intern-ai\.org\.cn$/i.test(host)) return { thinking: { type: 'disabled' } }
  if (/bigmodel\.cn$/i.test(host) || /deepseek\.com$/i.test(host) || /(anthropic|claude)\./i.test(host)) {
    return { thinking: { type: 'disabled' } }
  }
  if (/claude/i.test(m)) return { thinking: { type: 'disabled' } }
  if (/^(o[1-9](-|$)|gpt-5)/i.test(m)) return { reasoning_effort: 'minimal' }
  if (/deepseek|glm/i.test(m)) return { thinking: { type: 'disabled' } }
  if (/^(qwen|qwq)/i.test(m)) return { thinking: { type: 'disabled' } }
  return {}
}

function stripThinking(body) {
  const b = { ...body }
  delete b.thinking
  delete b.enable_thinking
  delete b.thinking_budget
  delete b.reasoning_effort
  return b
}

async function chatOnce(messages, { temperature, maxTokens, timeoutMs, fetchImpl }) {
  const t0 = Date.now()
  const c = apiConf()
  if (!c.apiKey || !c.baseUrl || !c.model) {
    return { ok: false, text: '', error: '未配置可用的模型（api.baseUrl / apiKey / model）', retryable: false, ms: 0 }
  }
  const body = { model: c.model, messages, temperature, max_tokens: maxTokens, stream: false }
  Object.assign(body, thinkingOffParams(c.baseUrl, c.model))

  const send = async (payload) => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const r = await fetchImpl(`${c.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.apiKey}` },
        body: JSON.stringify(payload),
        signal: ac.signal,
      })
      return { status: r.status, bodyText: await r.text() }
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    let res = await send(body)
    if ((res.status === 400 || res.status === 422)
      && /thinking|reasoning_effort|enable_thinking/i.test(res.bodyText)) {
      res = await send(stripThinking(body))
    }
    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false, text: '',
        error: `HTTP ${res.status} ${res.bodyText.slice(0, 200)}`,
        retryable: res.status >= 500 || res.status === 429,
        ms: Date.now() - t0,
      }
    }
    let data = null
    try { data = JSON.parse(res.bodyText) } catch { /* 下面报错 */ }
    const text = data?.choices?.[0]?.message?.content
    if (typeof text !== 'string' || !text.trim()) {
      const fr = data?.choices?.[0]?.finish_reason ?? '?'
      return { ok: false, text: '', error: `响应里没有正文（finish_reason=${fr}）`, retryable: true, ms: Date.now() - t0 }
    }
    return { ok: true, text: text.trim(), error: '', retryable: false, ms: Date.now() - t0 }
  } catch (e) {
    const aborted = e?.name === 'AbortError'
    return {
      ok: false, text: '',
      error: aborted ? `超时（${timeoutMs}ms）` : String(e?.message || e).slice(0, 200),
      retryable: true, ms: Date.now() - t0,
    }
  }
}

export async function chat(messages, {
  temperature = 0.3,
  maxTokens = 800,
  timeoutMs = DEFAULT_TIMEOUT,
  fetchImpl = globalThis.fetch,
  retries = 1,
} = {}) {
  const total = Math.max(1, retries + 1)
  let last = null
  for (let i = 0; i < total; i++) {
    const r = await chatOnce(messages, { temperature, maxTokens, timeoutMs, fetchImpl })
    if (r.ok) return r
    last = r
    if (!r.retryable) break
    if (i < total - 1) await new Promise((res) => setTimeout(res, 500 * (i + 1)))
  }
  return { ok: false, text: '', error: last?.error || '未知错误' }
}

/** 从模型输出里抠 JSON（容错：```json 包裹、前后带解释文字）。 */
export function extractJson(text) {
  const s = String(text ?? '')
  const tryParse = (t) => {
    try {
      const v = JSON.parse(t)
      return v && typeof v === 'object' ? v : null
    } catch { return null }
  }
  let o = tryParse(s.trim())
  if (o) return o
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) { o = tryParse(fence[1].trim()); if (o) return o }
  const i = s.indexOf('{')
  const j = s.lastIndexOf('}')
  if (i >= 0 && j > i) { o = tryParse(s.slice(i, j + 1)); if (o) return o }
  const a = s.indexOf('[')
  const b = s.lastIndexOf(']')
  if (a >= 0 && b > a) { o = tryParse(s.slice(a, b + 1)); if (o) return o }
  return null
}

const SYSTEM = `你在帮一个 QQ 群聊机器人整理「这个群自己才用的说法」。
只输出 JSON，不要解释。

判断标准（宁可少，不要凑）：
- 必须是**具体的词 / 短语**（1~12 字），不是一整句话。
- 必须是这个群特有的用法，或者明显不是字面意思（黑话、别称、缩写、谐音、梗、内部代号）。
- 必须能从对话里**明确看出**它指什么。看不出来就不要写。
- 不要收以下：普通网络流行语、普通缩写（如 yyds、u1s1）、人名、群友昵称、单纯的错别字、情绪词。
- 同义词/大小写变体合并成一条。

输出格式：
{"items":[{"term":"词","meaning":"它在群里指什么（≤30字）","confidence":0.0~1.0,"evidence":"原话片段（≤30字）"}]}
没有就输出 {"items":[]}`

/**
 * 让模型从最近对话里抽群内说法。
 * @returns {Promise<{ok:boolean, items:Array, error:string}>}
 */
export async function extractJargonFromChat(lines, { existingTerms = [], fetchImpl, timeoutMs = 40000 } = {}) {
  const transcript = Array.isArray(lines) ? lines.join('\n').slice(0, 4000) : ''
  if (transcript.length < 30) return { ok: false, items: [], error: '样本太少' }

  const known = existingTerms.slice(0, 60).join('、')
  const user = `最近这个群的对话：\n${transcript}\n\n`
    + (known ? `我已经知道的说法（不必重复，除非意思不同）：${known}\n\n` : '')
    + '按上面的标准，抽出还没被记录过的群内说法。只输出 JSON。'

  const r = await chat(
    [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }],
    // max_tokens 给得比正文需要的大很多：实测 amd 的 Qwen3.8-Flash-Next 即使发了
    // reasoning_effort:'low' 也会思考，700 个 token 全被思考吃掉 → finish_reason=length
    // 且 content 为空（和 persona-evolution 踩的是同一个坑）。思考 token 只在真生成时
    // 计费，把上限抬高不会有额外成本。
    { temperature: 0.2, maxTokens: 2400, timeoutMs, fetchImpl },
  )
  if (!r.ok) return { ok: false, items: [], error: r.error }

  const parsed = extractJson(r.text)
  const list = Array.isArray(parsed) ? parsed : (parsed?.items || [])
  const items = []
  for (const it of list) {
    const term = String(it?.term ?? '').trim()
    const meaning = String(it?.meaning ?? '').trim()
    const conf = Number(it?.confidence)
    if (!term || !meaning) continue
    if (term.length > 12 || meaning.length > 60) continue
    if (!Number.isFinite(conf) || conf < 0.6) continue
    items.push({
      term,
      meaning,
      confidence: Math.min(0.9, conf),
      evidence: String(it?.evidence ?? '').slice(0, 60),
    })
    if (items.length >= 6) break
  }
  return { ok: true, items, error: '' }
}

export const internals = { SYSTEM }
