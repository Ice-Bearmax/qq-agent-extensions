/**
 * 群内说法（黑话 / 别称）持久化。
 *
 * 为什么单独存一份，不塞进 semantic-cards：
 *   semantic-cards 存的是「事件 / 计划 / 事实」，按关键词整句匹配后注入；
 *   这里存的是**词 → 意思的映射**，用法完全不同 —— 一个词可能在任何句子里出现，
 *   要做的是"让模型看懂这个词"，不是"回忆这件事"。混在一起两边都会变脏。
 *
 * 存储：<data>/group-lexicon/lexicon.json
 *   放 data 而不是技能目录：技能目录在 app 包里，升级会被覆盖。
 *   写入走 tmp + rename，并留 .bak（损坏时回退），与 persona-evolution 同款。
 *
 * 数据结构：
 *   chats[chatKey].terms[termKey] = {
 *     term, aliases[], meaning, confidence, hits, source, evidence,
 *     learnedFrom,   // 谁教的（"名字(QQ号)"，2026-11-09 B6 起记录；旧条目缺省）
 *     learnedAt,     // 学到的毫秒时间戳（同上；旧条目缺省按 firstSeen 算）
 *     firstSeen, lastUsed, history[]   // 被覆盖的旧义，最多 3 条
 *   }
 * chats[chatKey].blocked = [termKey...]  // 「别学这个词」黑名单（B6）：
 *   主人/群友说"别学这个词"后写入；已学的同时删词条。黑名单里的词：
 *   upsertTerm 拒绝写入（learn 工具会得到明确回执），列入不报错。按群生效。
 */
import fs from 'node:fs'
import path from 'node:path'

import { DATA_DIR } from '../../src/config.js'

const DIR = path.join(DATA_DIR, 'group-lexicon')
const FILE = path.join(DIR, 'lexicon.json')
const TMP = path.join(DIR, 'lexicon.json.tmp')
const BAK = path.join(DIR, 'lexicon.json.bak')

/** 单群词条上限：黑话本来就少，300 已经远超真实需要，超了按最近使用淘汰。 */
export const MAX_TERMS_PER_CHAT = 300
/** 群数上限，防止长期乱跑把文件撑大。 */
export const MAX_CHATS = 120

const TERM_MAX = 12
const MEANING_MAX = 60

function ensureDir() {
  try { fs.mkdirSync(DIR, { recursive: true }) } catch { /* 已存在 */ }
}

const EMPTY = () => ({ version: 1, chats: {} })

let _cache = null

export function load() {
  if (_cache) return _cache
  ensureDir()
  for (const f of [FILE, BAK]) {
    try {
      const raw = fs.readFileSync(f, 'utf8')
      const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
      if (parsed && typeof parsed === 'object') {
        _cache = {
          version: 1,
          chats: parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
        }
        return _cache
      }
    } catch { /* 试下一个 */ }
  }
  _cache = EMPTY()
  return _cache
}

export function save() {
  const st = load()
  ensureDir()
  try {
    fs.writeFileSync(TMP, JSON.stringify(st, null, 1), 'utf8')
    try { fs.copyFileSync(FILE, BAK) } catch { /* 首次没有旧文件 */ }
    fs.renameSync(TMP, FILE)
    return true
  } catch {
    return false
  }
}

export function reload() {
  _cache = null
  return load()
}

/** chatKey 归一：去掉多余空白，超长丢弃（防脏 key 把文件撑爆）。 */
export function chatKeyOf(v) {
  const s = String(v ?? '').trim()
  if (!s || s.length > 120) return ''
  return s.replace(/\s+/g, ' ')
}

/** 词的归一化键：英文/数字不分大小写，中文原样；同时去掉包裹的引号括号。 */
export function termKeyOf(v) {
  const s = String(v ?? '')
    .replace(/^[「『“"'（(【\[]+|[」』”"'）)】\]]+$/g, '')
    .trim()
  if (!s || s.length > TERM_MAX) return ''
  if (/[\s，。！？；：!?;:,.]/.test(s)) return ''
  return s.toLowerCase()
}

function clampConf(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0.6
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100))
}

export function getChat(chatKey, { create = false } = {}) {
  const ck = chatKeyOf(chatKey)
  if (!ck) return null
  const st = load()
  let c = st.chats[ck]
  if (!c && create) {
    c = { terms: {}, updatedAt: Date.now() }
    st.chats[ck] = c
    pruneChats(st)
  }
  return c || null
}

/**
 * 写入 / 更新一个词条。返回 { action, entry }。
 *
 * 冲突策略（刻意保守）：
 *   · 同一个词、同一个意思 → hits+1，置信度取较大值（反复出现就是真的）
 *   · 同一个词、不同意思 → 只有新证据明显更强（conf 高 0.1 以上）才覆盖，
 *     旧义压进 history。否则丢弃 —— 群里一句玩笑不该把已确认的词改掉。
 */
export function upsertTerm(chatKey, { term, meaning, confidence = 0.6, source = 'heuristic', evidence = '', aliases = [], learnedFrom = '', learnedAt = 0 } = {}) {
  const ck = chatKeyOf(chatKey)
  const tk = termKeyOf(term)
  const m = String(meaning ?? '').replace(/\s+/g, ' ').trim().slice(0, MEANING_MAX)
  if (!ck || !tk || !m) return { action: 'skip', entry: null }
  // 意思不能就是词本身（"大白饭就是大白饭"这种循环定义一律丢）
  if (termKeyOf(m) === tk) return { action: 'skip', entry: null }
  if (m.length < 2) return { action: 'skip', entry: null }
  // 「别学这个词」黑名单（B6）：主人明确否定过的词，任何路径都不再学。
  // 黑名单里的旧词条已在拉黑时删除，这里防的是"拉黑之后又听到"。
  if (isBlocked(chatKey, term)) return { action: 'blocked', entry: null }

  const st = load()
  const chat = getChat(ck, { create: true })
  const now = Date.now()
  const conf = clampConf(confidence)
  const existing = chat.terms[tk]
  // 谁教的 / 什么时候学的（B6）：新条目记调用方给的，缺省落 now；
  // 巩固旧条目（reinforced）时**不覆盖**首次来源 —— 谁第一次教的就是谁教的。
  const from = String(learnedFrom ?? '').trim().slice(0, 60)
  const at = Number(learnedAt) > 0 ? Number(learnedAt) : now

  if (!existing) {
    const entry = {
      term: String(term).trim().slice(0, TERM_MAX),
      aliases: Array.isArray(aliases) ? aliases.map(String).slice(0, 6) : [],
      meaning: m,
      confidence: conf,
      hits: 1,
      source,
      evidence: String(evidence ?? '').slice(0, 120),
      learnedFrom: from,
      learnedAt: at,
      firstSeen: now,
      lastUsed: now,
      history: [],
    }
    chat.terms[tk] = entry
    chat.updatedAt = now
    pruneChat(chat)
    save()
    return { action: 'added', entry }
  }

  const same = termKeyOf(existing.meaning) === termKeyOf(m)
    || String(existing.meaning).includes(m) || m.includes(String(existing.meaning))
  if (same) {
    existing.hits = (existing.hits || 1) + 1
    existing.confidence = Math.max(Number(existing.confidence) || 0, conf)
    existing.lastUsed = now
    if (evidence) existing.evidence = String(evidence).slice(0, 120)
    if (Array.isArray(aliases) && aliases.length) {
      existing.aliases = [...new Set([...(existing.aliases || []), ...aliases.map(String)])].slice(0, 6)
    }
    // 首次来源缺失的旧条目（B6 之前学的）补记，已有则不动
    if (!existing.learnedFrom && from) existing.learnedFrom = from
    if (!Number(existing.learnedAt) > 0) existing.learnedAt = at
    chat.updatedAt = now
    save()
    return { action: 'reinforced', entry: existing }
  }

  // 冲突：只有新证据更强才覆盖
  if (conf < (Number(existing.confidence) || 0) + 0.1) {
    return { action: 'conflict-ignored', entry: existing }
  }
  existing.history = [...(existing.history || []), { meaning: existing.meaning, at: now }].slice(-3)
  existing.meaning = m
  existing.confidence = conf
  existing.source = source
  existing.hits = 1
  existing.evidence = String(evidence ?? '').slice(0, 120)
  // 覆盖 = 新的一次"教学"：来源与时间跟着这次更新走
  existing.learnedFrom = from || existing.learnedFrom
  existing.learnedAt = at
  existing.lastUsed = now
  chat.updatedAt = now
  st.chats[ck] = chat
  save()
  return { action: 'updated', entry: existing }
}

export function removeTerm(chatKey, term) {
  const ck = chatKeyOf(chatKey)
  const tk = termKeyOf(term)
  if (!ck || !tk) return false
  const chat = getChat(ck)
  if (!chat?.terms?.[tk]) return false
  delete chat.terms[tk]
  chat.updatedAt = Date.now()
  save()
  return true
}

// ── 「别学这个词」黑名单（B6，2026-11-09）────────────────────────────────

/** 该群是否拉黑了这个词。 */
export function isBlocked(chatKey, term) {
  const chat = getChat(chatKey)
  const tk = termKeyOf(term)
  if (!chat || !tk) return false
  return Array.isArray(chat.blocked) && chat.blocked.includes(tk)
}

/**
 * 拉黑一个词：进黑名单 + 删掉已学的词条（如果有）。
 * 返回 { blocked:boolean, removed:boolean }。
 */
export function blockTerm(chatKey, term) {
  const ck = chatKeyOf(chatKey)
  const tk = termKeyOf(term)
  if (!ck || !tk) return { blocked: false, removed: false }
  const chat = getChat(ck, { create: true })
  if (!Array.isArray(chat.blocked)) chat.blocked = []
  const blocked = !chat.blocked.includes(tk)
  if (blocked) chat.blocked.push(tk)
  const removed = removeTerm(ck, term)
  chat.updatedAt = Date.now()
  save()
  return { blocked, removed }
}

/** 解除拉黑（允许再学）。返回是否真的解了。 */
export function unblockTerm(chatKey, term) {
  const ck = chatKeyOf(chatKey)
  const tk = termKeyOf(term)
  if (!ck || !tk) return false
  const chat = getChat(ck)
  if (!chat || !Array.isArray(chat.blocked) || !chat.blocked.includes(tk)) return false
  chat.blocked = chat.blocked.filter((x) => x !== tk)
  chat.updatedAt = Date.now()
  save()
  return true
}

/** 该群的黑名单词条原文（管理页/排查用）。 */
export function listBlocked(chatKey) {
  const chat = getChat(chatKey)
  if (!chat || !Array.isArray(chat.blocked)) return []
  return chat.blocked
}

/** 注入时记一次"用到了"，让活跃的词排前面、冷门的自然沉底。 */
export function touchTerm(chatKey, term) {
  const chat = getChat(chatKey)
  const tk = termKeyOf(term)
  if (!chat?.terms?.[tk]) return
  chat.terms[tk].lastUsed = Date.now()
}

/**
 * 取该群可用词条（按注入门限过滤）。
 *
 * 门限：confidence >= 0.7（明确的定义句 / 模型确认）**或** hits >= 2（反复出现）。
 * 只被启发式抓到一次的 0.6 候选不注入 —— 群里"我就是不想去"这类句子
 * 太容易被误抽成"我 = 不想去"，宁可不学，也别教错。
 *
 * ⚠️ 2026-11-16（§351）**hits 兜底必须只对 model 来源开放**。
 * 真机实测：lexicon.json 36 条里 35 条是 heuristic 垃圾，但绝大多数 conf=0.6 被门限挡住 ——
 * 唯独「trackid」= web_pegasus_0.router-… 和「pm_id_from」= 333.1007.tianma…
 * 因为**出现过两次（hits=2）绕过了门限，真的进了提示词**。
 * 也就是说：heuristic 误抽只要重复两次就会自动"转正"，这比一次误抽危险得多
 * —— URL 参数、断句残片恰好是最容易在同一个群里反复出现的。
 *
 * 现在：hits 兜底只对 `source === 'model'` 生效（模型明确确认过的才认重复）。
 * heuristic 候选必须 conf >= 0.7 才注入，而 heuristic 规则里只有 ①（把 X 叫 Y，0.85）
 * 和 ②（「X」就是 Y，0.8）能达到 —— 那两条恰恰是最可靠的定义句式。
 */
export function listUsable(chatKey, { minConf = 0.7, minHits = 2, limit = 200 } = {}) {
  const chat = getChat(chatKey)
  if (!chat?.terms) return []
  return Object.values(chat.terms)
    .filter((t) => {
      if (Number(t.confidence) >= minConf) return true
      // 重复兜底只认模型确认过的来源
      return t.source === 'model' && (Number(t.hits) || 1) >= minHits
    })
    .sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0))
    .slice(0, limit)
}

/** 全部词条（含未达门限的候选），给「查看/清理」用。 */
export function listAll(chatKey, limit = 300) {
  const chat = getChat(chatKey)
  if (!chat?.terms) return []
  return Object.values(chat.terms)
    .sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0))
    .slice(0, limit)
}

export function stats() {
  const st = load()
  let terms = 0
  for (const c of Object.values(st.chats)) terms += Object.keys(c?.terms || {}).length
  return { chats: Object.keys(st.chats).length, terms }
}

function pruneChat(chat) {
  const keys = Object.keys(chat.terms || {})
  if (keys.length <= MAX_TERMS_PER_CHAT) return
  const sorted = keys.sort((a, b) => (chat.terms[b].lastUsed || 0) - (chat.terms[a].lastUsed || 0))
  for (const k of sorted.slice(MAX_TERMS_PER_CHAT)) delete chat.terms[k]
}

function pruneChats(st) {
  const keys = Object.keys(st.chats)
  if (keys.length <= MAX_CHATS) return
  const sorted = keys.sort((a, b) => (st.chats[b].updatedAt || 0) - (st.chats[a].updatedAt || 0))
  for (const k of sorted.slice(MAX_CHATS)) delete st.chats[k]
}

export const internals = { DIR, FILE, TERM_MAX, MEANING_MAX, clampConf, pruneChat, pruneChats }