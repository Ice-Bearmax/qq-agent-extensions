/**
 * 演化学到的「分寸」：条件触发的行为条目。
 *
 * ── 为什么不再只靠性格数值 ──
 * 原来的演化是一组 0~100 的维度分（warmth / sharpness / …），注入时翻成
 * "可以更直接、适当毒舌"这类泛化指令。问题有两个：
 *   ① **不可解释**：分数动了 3 点，没人说得清是因为哪句话；
 *   ② **会和主人写的人设打架**：卡里写"被夸会嘴硬"，泛化指令说"更亲和"，
 *      模型只能猜，表现为同一个人两副面孔。
 * 现在改成：演化只能提**条件 + 做法**，说得出"什么时候、该怎么样"才留得下。
 *
 * ── 两道闸 ──
 *   1. **累计命中**：同一条观察至少要出现 2 次才注入（minHits=2）。一次性的
 *      偶然行为不该变成性格 —— 那正是人格漂移的起点。
 *   2. **主人优先**：同条件的条目由 src/persona-layers.js 的 mergeBeliefs 处理，
 *      主人手写的那条永远盖过学到的。
 *
 * 存储位置：<data>/persona-evolution/beliefs.json（和 state.json 同目录）。
 * 提示词每轮都会来读，所以在内存里缓存，写盘才更新缓存。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../../src/config.js'

const DIR = path.join(DATA_DIR, 'persona-evolution')
const FILE = path.join(DIR, 'beliefs.json')

/** 单个会话最多记多少条。学到的分寸是"补丁"，不是第二本人设。 */
const MAX_PER_CHAT = 12
/** 注入门槛：观察到几次才算数。 */
const MIN_HITS = 2
/** 条数超过上限时，先淘汰这个天数内没再出现的（越久越可能是过时的观察）。 */
const STALE_DAYS = 45

let cache = null

function ensureDir() {
  try {
    fs.mkdirSync(DIR, { recursive: true })
  } catch { /* 已存在 */ }
}

function load() {
  if (cache) return cache
  let data = { version: 1, chats: {} }
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    if (raw && typeof raw === 'object' && raw.chats && typeof raw.chats === 'object') {
      data = { version: 1, chats: raw.chats }
    }
  } catch {
    // 文件不存在 / 坏了：从空开始。学到的分寸丢了不影响主流程，
    // 但绝不能因为读不出来就让提示词组装炸掉。
  }
  cache = data
  return cache
}

function save() {
  const data = load()
  ensureDir()
  const tmp = `${FILE}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmp, FILE)
  } catch {
    // 写盘失败只影响"下次还能不能记住"，本轮已经生效，不抛
  }
}

/** 条件 / 做法的规范化：去空白、去句末标点、限长。 */
function clean(text, max) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/^[-*·•\s]+/, '')
    .replace(/[。！!？?，,；;：:]+$/, '')
    .trim()
    .slice(0, max)
}

function keyOf(when, doText) {
  const n = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '')
  return `${n(when)}|${n(doText)}`
}

/**
 * 记一批观察。
 *
 * @param {string} chatKey
 * @param {Array<{when:string, do:string}>} proposals 模型给的候选（0~2 条）
 * @returns {{added:number, bumped:number}}
 *   added = 新条目；bumped = 已有条目又出现一次（累计命中）
 */
export function learnBeliefs(chatKey, proposals = []) {
  const k = String(chatKey ?? '').trim()
  if (!k || !Array.isArray(proposals) || !proposals.length) return { added: 0, bumped: 0 }
  const data = load()
  const list = data.chats[k] || (data.chats[k] = [])
  const now = Date.now()
  let added = 0
  let bumped = 0

  for (const p of proposals) {
    const when = clean(p?.when, 30)
    const doText = clean(p?.do, 50)
    if (when.length < 2 || doText.length < 2) continue
    const key = keyOf(when, doText)
    const hit = list.find((b) => keyOf(b.when, b.do) === key)
    if (hit) {
      hit.hits = Math.max(1, Number(hit.hits) || 1) + 1
      hit.lastAt = now
      bumped += 1
    } else {
      // 同条件不同做法：不合并，让两条各自累计 ——
      // 哪条先到门槛、哪条更常出现，由 hits 决定，而不是由"后写覆盖先写"决定。
      list.push({ when, do: doText, hits: 1, firstAt: now, lastAt: now })
      added += 1
    }
  }

  // 超上限：先扔"很久没再出现"的，再扔命中次数最少的
  if (list.length > MAX_PER_CHAT) {
    const stale = now - STALE_DAYS * 86400000
    list.sort((a, b) => {
      const aStale = (Number(a.lastAt) || 0) < stale ? 1 : 0
      const bStale = (Number(b.lastAt) || 0) < stale ? 1 : 0
      if (aStale !== bStale) return bStale - aStale            // 过时的先淘汰
      const h = (Number(a.hits) || 0) - (Number(b.hits) || 0)
      if (h !== 0) return h                                     // 命中少的先淘汰
      return (Number(a.lastAt) || 0) - (Number(b.lastAt) || 0)   // 更久没出现的先淘汰
    })
    data.chats[k] = list.slice(list.length - MAX_PER_CHAT)
  }

  save()
  return { added, bumped }
}

/**
 * 取"够格注入"的条目，形状与 persona-layers 的信念一致。
 *
 * weight 随命中次数上升但封顶 0.85 —— 学到的永远压不过主人手写的那条
 * （默认 0.6~0.9）。
 */
export function learnedBeliefs(chatKey) {
  const k = String(chatKey ?? '').trim()
  if (!k) return []
  const list = load().chats[k] || []
  return list
    .filter((b) => (Number(b.hits) || 0) >= MIN_HITS)
    .map((b) => ({
      when: b.when,
      do: b.do,
      weight: Math.min(0.85, 0.45 + 0.15 * (Number(b.hits) || 0)),
      source: 'learned',
      hits: Number(b.hits) || 0,
    }))
}

/** 全量（含未达门槛的），给排查/UI 用。 */
export function listBeliefs(chatKey) {
  const k = String(chatKey ?? '').trim()
  if (!k) return []
  return (load().chats[k] || []).map((b) => ({ ...b }))
}

/** 测试/重置用：清空某个会话的观察。 */
export function clearBeliefs(chatKey) {
  const k = String(chatKey ?? '').trim()
  const data = load()
  if (k && data.chats[k]) {
    delete data.chats[k]
    save()
    return true
  }
  return false
}

/** 仅测试用：丢掉内存缓存，强制下次重读（自检会改 env 指向临时目录）。 */
export function reloadBeliefs() {
  cache = null
}

export const internals = { FILE, MAX_PER_CHAT, MIN_HITS, STALE_DAYS, keyOf, clean }
