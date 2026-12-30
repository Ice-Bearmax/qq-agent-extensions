// ── 连拍怒气 poke-rage ──────────────────────────────────────────────────────
//
// 需求：被连着拍，拍几下开始微微生气（警告「再拍我要生气了」），再拍就是"气炸"，
//       到时间自己消气。
//
// ── 气炸怎么表现（2026-11-14 二版）────────────────────────────────────────
// **不换人设卡**。一版是气炸时把整张「嘴臭鲸鱼」卡（9000+ 字）整卡顶替上去，
// 主人反馈太重、且卡里那套"宁可漏怼"的刹车与怒气方向相反。二版改成：人设卡不动，
// 只在系统提示末尾注入一段**独立的"生气提示词"**（面板可自由编辑，见 ragePrompt），
// 并支持 {who}/{count} 占位符填真实的人和次数。底线由代码强制追加，改不掉。
//
// ── 与 icebreak（救场）的关系 ─────────────────────────────────────────────
// · icebreak 已经会数「我上一次说话之后被拍了几下」，但两件事让它接不住这个需求：
//   ① countPokes 遇到 self 就 break，我自己回一句计数就归零，攒不起来；
//   ② 它的文案引导是「装傻或卖惨（再拍就掉帧了）」，跟"越拍越气"正好反着。
//   所以本插件**自己计数**（跨轮累计，存在自己的 state.json 里），并在生气期间
//   把那段「此刻」压住 —— 用 priority 40 排到 icebreak 的 rules(46) 之后，让它
//   成为模型读到的最后一段（系统提示末尾本来就是高注意力区）。
//
// ── 三个刻意的设计决定 ────────────────────────────────────────────────────
// ① 不改人设、不持久化任何"生气状态"。
//    每轮 messages 都是核心重新构建的，本插件只在当轮的 promptSections 里多塞一段
//    说明；下一轮不塞就自然恢复正常语气。所以"到点消气"不需要任何动作，也不会把
//    用户配置改坏。
// ② 用**指数衰减的有效拍数**，不用"连续次数"。
//    实测相邻两次拍我间隔 p50 = 64 秒（只有 9 次 <3 秒），严格的"连续"几乎不会
//    发生；真正会让人烦的是"隔一会儿戳一下，戳个没完"。所以每次拍的权重是
//    exp(-Δt/tau)，tau 默认 600 秒：快速连点 7 下 ≈ 6.8，一分钟一下拍 9 次 ≈ 7。
//    两种"烦"都能进来，隔几小时当然早就清零了。
// ③ 阈值按实测调到 7 / 12。
//    store 里 749 条拍我消息、652 段连击，最长只到 8 下（20 秒窗口累计），单轮
//    trigger 里最多合并 4 条拍。按字面"十几下"这个功能永远不会触发 —— 因为每拍
//    一下就会唤醒我回一句，人拍到第 3-4 下就被回复打断了。7/12 是够得着的刻度，
//    tau 调到 30 秒就是"只认疯狂连点"的严格版。
//
// ── 边界（刻意不做的）────────────────────────────────────────────────────
// · 不主动发消息。到点只是下一轮恢复正常语气，不冒一句"算了不气了"。
// · 不调模型。判定全是纯函数，自检可以穷举。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// electron/main.js:98 启动时就写好了这个环境变量；兜底 = plugins/<id>/ 上 4 层 + data/
const DATA_DIR = process.env.QQ_AGENT_DATA_DIR
  || path.resolve(HERE, '..', '..', '..', '..', 'data');

const STATE_FILE = path.join(DATA_DIR, 'poke-rage', 'state.json');

/**
 * 生气提示词默认模板（2026-11-14 二版）。
 *
 * 演进：一版是「狠度三档」（snark/fierce/blast），档位写死在代码里，主人只能选不能改。
 * 主人要的是**一个能自己编辑的框**（"单独做一个提示词框用于生气"），于是删掉三档，
 * 改成一段可编辑模板 —— 面板里直接改，想多狠写多狠。
 *
 * 模板里两个占位符，气炸时替换成真实值：
 *   {who}   = 拍我的人（多人时是「甲、乙等 3 人」）
 *   {count} = 有效拍数
 *
 * ⚠️ 底线**不写在模板里**，由 RAGE_BOUNDARY 常量在渲染时**强制追加**：
 *    模板是主人编辑的自由文本，可能被改没、写歪，甚至写进越线内容。合规是内核级
 *    保证，不能指望每个使用者自己记得维护 —— 所以底线永远由代码贴在最末，
 *    不管模板怎么写都跑不掉（与 persona-overlay 里 sanitizeCardText 同一思路）。
 */
export const RAGE_PROMPT_DEFAULT = [
  '【此刻·真被拍烦了（覆盖上文所有语气说明和「救场」建议）】',
  '{who} 连拍我 {count} 下，耐心用完了。对着拍我的人开骂，别扫射全群。',
  '- 直接骂回去，别只阴阳怪气。可以带脏字（傻逼/滚/有病/贱 这类语气词），一句到两句。',
  '- 例句：「你再拍一下试试」「手欠啊你」「有病吧你」「滚」。',
  '- 别提人设、规则，别说「我是 AI 不该生气」。有人问就说被拍烦了。',
  '- 别把「还会气多久」这类具体时长说出口。',
  '- 上面若让你「装傻/卖惨/卖个萌」，那是没生气时的建议，现在都不适用。'
].join('\n');

/** 代码强制追加的合规底线（不在模板里，改不掉）。 */
export const RAGE_BOUNDARY = '- 底线（这条不可违反）：不扯家人、不嘲长相生理、不带地域和诅咒，火只落在「你这双手、这波操作」上。';

const DEFAULTS = {
  enabled: false,
  mildAt: 7,
  rageAt: 12,
  tauSec: 600,
  // ── 长账（2026-11-16 加）───────────────────────────────────────────────
  // 上面那三项只认「10 分钟尺度」：一次打扰的影响力 10 分钟衰减到 37%，
  // 20 分钟就基本清零。而线上真实骚扰是**小时尺度**的 —— 11-15 那天
  // 「爱琴音的周公」一天拍了 29 下，最快的段是每分钟一下，但更多的是
  // 「戳一下、隔半小时再戳一下」。用 600 秒的尺子量，有效拍数最高只到
  // 4.6，永远到不了 mildAt=7 → 插件装好了、开着、verbose 也开着，
  // 却一次都没触发过（state.json 恒为 {"chats":{}}，日志 0 行）。
  //
  // 所以再挂一个慢通道：tauSlow 默认 4 小时，只负责回答「这个人今天是不是
  // 一直戳我」。两条通道任一达标都算数 —— 快通道治疯狂连点，慢通道治缠着不放。
  // 按 11-15 真实序列回算：周公慢账峰值 12.9（≥11 气炸）、第 10 下时 9.0（≥8 开始烦）；
  // 而「一天被戳 17 下但每次隔一两小时」的 ututututu 峰值只有 6.1 —— 不触发。
  // 5 下的 rinne / 小神话 / 单推夕峰值 3.1 / 2.4 / 2.6 —— 不会误伤偶尔拍一下的人。
  //
  // ⚠️ slowMildAt 必须 **≥ mildAt**。慢账在密集连拍时和快账几乎相等（时间跨度短、
  //    衰减可忽略），阈值比快账低就等于把用户设的「7 下开始烦」偷偷改成 6 下。
  tauSlowSec: 14400,   // 慢通道衰减常数（秒）。0 = 关掉长账，退回只看快通道
  slowMildAt: 8,       // 慢账到多少「开始烦」（必须 ≥ mildAt，见上）
  // 11 而不是 12：均匀 20 分钟一下的等比级数和上限是 1/(1-e^-20/240) ≈ 12.5，
  // 定 12 要拍到 40 下才够得着（30 下只有 11.48）—— 那等于"一小时戳三下戳一整天"
  // 才能炸，太钝。11 对应约 30 下，跟"被同一个人烦了一整天"的体感对得上。
  slowRageAt: 11,      // 慢账到多少「气炸」
  rageSeconds: 180,
  groups: '',
  announce: true,
  trackSpam: true,        // 把「刷屏」也算作打扰（权重 0.5）
  traceAffinity: true,    // 气炸时按本轮真凶扣好感度（软依赖，没装就跳过）
  penaltyBase: 8,         // 单人基础扣分
  penaltyMax: 20,         // 单人扣分上限
  keepGrudge: true,       // 气消后对该人保留 2 小时"余气"（语气淡一层）
  ragePrompt: RAGE_PROMPT_DEFAULT,  // 气炸时注入的提示词（面板可编辑，支持占位符）
  verbose: false
};

const KEEP_MAX = 200;             // state 里最多留多少条打扰事件
const WEIGHT_FLOOR = 0.002;       // 权重低于这个就当作已经衰减掉了
const RESTORE_GRACE_MS = 10 * 60 * 1000;  // 消气后超过这么久才下一轮 → 不再提"刚才"
const GRUDGE_MS = 2 * 60 * 60 * 1000;     // 气消了，对那人的印象还留 2 小时
/**
 * 到点消气时，剩下来的打扰事件最多打几折（2026-11-16 加）。
 *
 * 原来消气是 `pokes = []` —— 快通道里没问题，因为 3 分钟后那些事件本来就衰减完了。
 * 但慢通道的记忆是 4 小时：清了快账、慢账还挂着 12 以上，下一轮判出来又是 rage，
 * 「消气」和「气炸」会每 3 分钟来回跳一次，永远不会真正消。
 * 所以消气时**不清空、只打折**：但打几折不是固定的，而是按目标反推
 * （见 advanceChat ③），上限就是这个 0.35 —— 保证残余量一定落在「开始烦」之下，
 * 同时"这个人今天烦过我"这件事还留着一部分。真人也是这样，气消了不代表忘干净。
 */
const RESTORE_KEEP = 0.35;

let api;

/** 本轮算出来的怒气，按 chatKey 暂存给 promptSections（同步读）。 */
const scenes = new Map();
const SCENE_TTL_MS = 120000;

// ══════════════════════════════════════════════════════════════════════════
// 纯函数（导出给自检）
// ══════════════════════════════════════════════════════════════════════════

/** 这条是不是「拍了我」。与 icebreak 用同一口径（app.js 文案「[拍一拍] 张三(QQ:1) 拍了拍 我」）。 */
export function isPokeMe(text) {
  return /^\[拍一拍\].*拍了拍\s*我\s*$/.test(String(text ?? '').trim());
}

/** 一次打扰的权重：Δt 越大越接近 0。tau = 影响力衰减到 37% 所需时间。 */
export function pokeWeight(dtMs, tauMs) {
  const tau = Math.max(1000, Number(tauMs) || 600000);
  const dt = Math.max(0, Number(dtMs) || 0);
  return Math.exp(-dt / tau);
}

/**
 * 各类打扰事件的基准权重（一次事件 = 几次「等效拍」）。
 *
 * 只有 poke 和 spam 是**实测有流量**的：拍我 751 条；刷屏（60 秒内同一人连发 ≥5 条）
 * 151 次、其中 36 次伴随 @我。
 * 「被骂」实测没有流量 —— 1273 条 @我的消息里只有 3 条含攻击词，还有 1 条是误伤
 * （「@ds 你妈妈呢」）。所以这里不设 insult：为 0.2% 建一套词表，换来 33% 的误报，
 * 不如把判错的风险直接砍掉。真要做的话，加一个键 + 一份词表即可，接口是通的。
 */
export const EVENT_WEIGHT = { poke: 1, spam: 0.5 };

/**
 * 把「数字时间戳」统成事件对象。
 *
 * 兼容数字是为了 v1 的 state.json（pokes 原本是纯时间戳数组）：升级后第一次读
 * 旧文件不能炸，一律当作一次 poke（权重 1，与当时的语义完全等价）。
 */
export function toEvent(e) {
  if (e == null) return null;
  if (typeof e === 'number' || typeof e === 'string') {
    const ts = Number(e);
    return Number.isFinite(ts) && ts > 0 ? { ts, t: 'poke', w: 1 } : null;
  }
  const ts = Number(e.ts);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const t = String(e.t || e.type || 'poke');
  const raw = Number(e.w);
  const w = Number.isFinite(raw) && raw > 0 ? raw : (EVENT_WEIGHT[t] ?? 1);
  return { ts, t, w };
}

/** 有效打扰量 = 窗口内所有事件的「权重 × 衰减」之和。权重 1 的事件连点 N 次 ≈ N。 */
export function effectiveCount(events, now, tauMs) {
  const tau = Math.max(1000, Number(tauMs) || 600000);
  let sum = 0;
  for (const e of (Array.isArray(events) ? events : [])) {
    const ev = toEvent(e);
    if (!ev) continue;
    const w = ev.w * pokeWeight(now - ev.ts, tau);
    if (w >= WEIGHT_FLOOR) sum += w;
  }
  return sum;
}

/** 丢掉已经衰减到可以忽略的事件，顺便限长。保留事件类型和权重（旧的纯数字会升级成 poke）。 */
export function prunePokes(events, now, tauMs) {
  const tau = Math.max(1000, Number(tauMs) || 600000);
  const keepMs = tau * Math.log(1 / WEIGHT_FLOOR); // ln(500) ≈ 6.2 个 tau
  return (Array.isArray(events) ? events : [])
    .map(toEvent)
    .filter((ev) => ev && now - ev.ts <= keepMs)
    .slice(-KEEP_MAX);
}

/**
 * 有效拍数 → 阶段。两条通道，任一达标都算数：
 *
 *   · 快账 `count`      —— tau 默认 600 秒，治「疯狂连点」
 *   · 慢账 `countSlow`  —— tauSlow 默认 4 小时，治「隔一会儿戳一下，戳个没完」
 *
 * 为什么非要两条：线上真实数据里，这两种烦是分开的。11-15 的 29 下里，
 * 密集段（分钟级）快账能到 4.6，但永远够不到 7；而慢账同一时刻已经到 9。
 * 只用快账 = 对着"每分钟戳一下戳了半小时"判不出来。
 *
 * 先四舍五入再比：快速连拍 7 下算出 6.91（最后一下权重是 1，前面几步略小于 1），
 * 直接比会让"设 7 下"实际要拍到第 8 下才有反应，跟用户数的数对不上。
 * rage 一旦进入就由 rageUntil 锁住（否则 count 还在窗口里会立刻重进，永远退不出来）。
 *
 * 向后兼容：不传 countSlow / slowMildAt / slowRageAt 时，行为与 2026-11-16 之前逐字一致。
 * @returns {'calm'|'mild'|'rage'}
 */
export function classify({ count, countSlow, rageUntil, now, mildAt, rageAt, slowMildAt, slowRageAt }) {
  if (Number(rageUntil) > now) return 'rage';
  const rage = Math.max(1, Number(rageAt) || 12);
  const mild = Math.max(1, Number(mildAt) || 7);
  const n = Math.round(Number(count) || 0);
  if (n >= rage) return 'rage';
  if (n >= mild) return 'mild';

  // 慢通道：没配阈值就等于没开（老调用方只看快账）
  const slowRage = Math.max(1, Number(slowRageAt) || 0);
  const slowMild = Math.max(1, Number(slowMildAt) || 0);
  if (slowRage > 1 || slowMild > 1) {
    const s = Math.round(Number(countSlow) || 0);
    if (slowRage > 1 && s >= slowRage) return 'rage';
    if (slowMild > 1 && s >= slowMild) return 'mild';
  }
  return 'calm';
}

/** 「张三、李四」——文案里给模型看是谁在拍。 */
export function fmtWho(who, max = 2) {
  const list = Object.entries(who && typeof who === 'object' ? who : {})
    .filter(([k, v]) => k && Number(v) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([k]) => k);
  if (!list.length) return '';
  if (list.length <= max) return list.join('、');
  return `${list.slice(0, max).join('、')}等 ${list.length} 人`;
}

/**
 * 还没过期的印象（按分量降序）。
 * 这是情绪的第二层：怒气值已经掉到 calm 了，但对具体某个人的别扭感还在。
 */
export function activeGrudge(grudge, now) {
  return Object.entries(grudge && typeof grudge === 'object' ? grudge : {})
    .filter(([, g]) => g && now - Number(g.at || 0) <= GRUDGE_MS)
    .sort((a, b) => Number(b[1]?.w || 0) - Number(a[1]?.w || 0))
    .map(([id, g]) => ({ id, name: String(g.name || id), at: Number(g.at) || 0, w: Number(g.w) || 0 }));
}

// ── 提示词文案 ────────────────────────────────────────────────────────────

/**
 * 刚进入 mild：这一轮必须把「我要生气了」说出来。
 * 只警告一次 —— warned 标记存在 state 里，后面不再念。
 */
export function buildMildFirst({ count, who, announce = true }) {
  const n = Math.max(1, Math.round(count));
  const head = who ? `${who} ` : '有人';
  const lines = [
    `【此刻·有点烦了（这条压过上面关于「被连拍」的任何说法）】`,
    `这个群刚刚连着拍了我 ${n} 下（${head.trim()}）。这不是新话题，是催，而且没完没了。`,
    ''
  ];
  if (announce) {
    lines.push(
      // ⚠️ 这里**故意不给可直接照抄的短句**（2026-11-14）：原文案写「类似
      //    「再拍我要生气了」「手别停不下来」「够了啊」」，实测 4 天内这三句被
      //    逐字抄了 29 次（「够了啊」最多）—— 模型对着最短的那条抄。
      //    改成一件事 + 一个说话方向，让每一轮都得自己组织语言。
      '- 这一轮只做一件事：明确表态你已经烦了 —— 但要用**你自己的话**说，把「谁拍的、拍了几下、'
      + '你正在干嘛被打断」说进去，一句到两句。别发一个感叹词敷衍（「够了」「？」这种不算表态）。'
      + '只发这一条，别配表情包、别撒娇、别问「要我说啥」。'
    );
  } else {
    lines.push('- 这一轮语气收一收：比平时短、硬一点，别卖萌别哄人。');
  }
  lines.push(
    '- 别用「装傻/卖惨/再拍就掉帧了」那套 —— 那些是还没被拍烦的时候用的。',
    '- 别提「愤怒值」「怒气」「设定」这类词，对群友来说你就是单纯被拍烦了。'
  );
  return lines.join('\n');
}

/** 已经在 mild 里又被拍：别重复那句预警，给行为建议。 */
export function buildMildAgain({ count, added, who }) {
  const n = Math.max(1, Math.round(count));
  const k = Math.max(1, Math.round(added || 1));
  const head = who ? `${who} ` : '又有人';
  return [
    '【此刻·还没完（这条压过上面关于「被连拍」的任何说法）】',
    `${head.trim()} 又拍了 ${k} 下，累计 ${n} 下。你已经警告过了 —— 这一轮别再重复那句预警。`,
    '',
    '- 要么顶一句回去（短、硬，但得是你自己的话，不是又把「够了」重复一遍），要么只回一个字，要么干脆不回。别每一下都发言。',
    '- 别卖萌、别哄、别问「要我说啥」。'
  ].join('\n');
}

/**
 * 把可编辑模板渲染成这一轮真正注入的生气提示词。
 *
 * · 模板为空/非字符串 → 用默认模板兜底（清空输入框不该让功能失效）；
 * · 占位符替换后若一行都没了 → 仍用默认模板（防止用户删空整段只剩底线）；
 * · 底线永远追加在最末，模板怎么改都越不过它。
 *
 * @param {{prompt?:string, count?:number, who?:string}} opts
 */
export function renderRagePrompt({ prompt, count, who } = {}) {
  const n = Math.max(1, Math.round(Number(count) || 1));
  const head = String(who ?? '').trim() || '群里的人';
  let raw = typeof prompt === 'string' ? prompt.trim() : '';
  if (!raw) raw = RAGE_PROMPT_DEFAULT;
  let body = raw.replaceAll('{who}', head).replaceAll('{count}', String(n)).trim();
  if (!body) body = RAGE_PROMPT_DEFAULT.replaceAll('{who}', head).replaceAll('{count}', String(n));
  return [body, RAGE_BOUNDARY].join('\n');
}

/**
 * 气炸时注入的这段。名字保留 `buildRage`（回放脚本 / 自检都在用），
 * 内部改成调用 renderRagePrompt —— 传 `prompt` 就用主人的模板，不传就用默认。
 *
 * @param {{count?:number, who?:string, prompt?:string}} opts
 */
export function buildRage({ count, who, prompt } = {}) {
  return renderRagePrompt({ prompt, count, who });
}

/** 刚消气：只提一轮，别主动翻旧账。 */
export function buildRestore() {
  return [
    '【此刻·算了（上一条的怒气已经过期）】',
    '刚才被拍的事过去了，用平时的语气说话。别主动提自己刚生过气，有人问就说「忘了」。'
  ].join('\n');
}

/**
 * 余气未消：气已经消了，但本轮说话的人正好是刚才把我拍到炸毛的那个。
 *
 * 这是「情绪留下来痕迹」在提示词侧的表现 —— 不是还在生气（那会骂人），
 * 只是没那么热络。分寸就在这条线上：淡一层，但不翻脸、不冷暴力。
 */
export function buildGrudge({ names }) {
  const who = (Array.isArray(names) ? names : []).filter(Boolean).slice(0, 2).join('、');
  if (!who) return '';
  return [
    '【此刻·还没完全缓过来（这条压过上面关于「被连拍」的任何说法）】',
    `${who} 刚才把我拍到炸毛过。这会儿气已经消了，但看到 TA 说话还是有点别扭。`,
    '- 语气淡一层就行：别主动卖萌、别上赶着接话、别用「宝」「亲爱的」这类热络称呼。',
    '- 别翻旧账，也别说「你刚才拍我」「我还没消气」—— 气确实消了，只是没那么热乎。',
    '- 也别冷暴力：正常回答问题，只是不带额外的殷勤。'
  ].join('\n');
}

/**
 * 印象里有没有「本轮正在跟我说话的这个人」。
 * QQ 号和昵称都比对 —— triggerEntries 里偶尔只有其一。
 */
export function grudgeNames(hit) {
  const list = Array.isArray(hit?.grudge) ? hit.grudge : [];
  if (!list.length) return [];
  const ids = new Set((hit.triggerIds || []).map(String));
  const names = new Set((hit.triggerNames || []).map(String));
  const out = [];
  for (const g of list) {
    const hitId = g.id && ids.has(String(g.id));
    const hitName = g.name && names.has(String(g.name));
    if (hitId || hitName) out.push(g.name || String(g.id));
    if (out.length >= 2) break;
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════════════
// 状态文件
// ══════════════════════════════════════════════════════════════════════════

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') throw new Error('bad');
    if (!raw.chats || typeof raw.chats !== 'object') raw.chats = {};
    return raw;
  } catch {
    return { chats: {} };
  }
}

function saveState(st) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), 'utf8');
  } catch (error) {
    api?.warn?.('怒气血量写入失败：%s', error?.message ?? error);
  }
}

/**
 * 只读快照：给「心情」页的「怒气与余气」板块用（2026-11-01）。
 *
 * 为什么走 preview 动作而不是新开 HTTP 路由：
 * ① 内核已经有一套「configSchema 里 type:'action' → POST /api/skills/<id>/test」
 *    机制（emotion 的 previewEmotion 就是这么干的），复用它零新代码；
 * ② 这样能拿到**已生效的配置**（settings 参数由内核合并后传进来），
 *    前端不必自己再猜 mildAt/rageAt 的默认值。
 *
 * ⚠️ 纯只读：不 prune 数组、不写回文件。预览手感应该是"看一眼"，不是"顺手清理"。
 *    真要清理是 advanceChat 在真实运行时做的。
 *
 * @param {object} settings 内核合并后的配置（缺字段时按插件默认值兜底）
 */
export function previewPokeRage(settings = {}) {
  const s = { ...DEFAULTS, ...(settings || {}) };
  const now = Date.now();
  const tauMs = Math.max(5, Number(s.tauSec) || 600) * 1000;
  const tauSlowMs = Math.max(5, Number(s.tauSlowSec) || 0) * 1000;
  const mildAt = Math.max(1, Number(s.mildAt) || 7);
  const rageAt = Math.max(1, Number(s.rageAt) || 12);
  const slowMildAt = Math.max(2, Number(s.slowMildAt) || 0);
  const slowRageAt = Math.max(slowMildAt + 1, Number(s.slowRageAt) || 0);
  const st = loadState();

  const chats = Object.entries(st.chats || {}).map(([chatKey, c]) => {
    const ch = c && typeof c === 'object' ? c : {};
    const events = Array.isArray(ch.pokes) ? ch.pokes : [];
    // 有效拍数用指数衰减，和真实判定同一个函数 —— 前端显示的数必须能对上
    // 「为什么这一轮算 mild」，不能另写一套近似算法。
    const count = effectiveCount(events, now, tauMs);
    // 慢账（长账）：与真实判定同一口径。只显示快账会让面板说"平静"、
    // 实际下一轮就气炸 —— 预览和判定必须同源。
    const countSlow = effectiveCount(events, now, tauSlowMs);
    const rageUntil = Number(ch.rageUntil) || 0;
    const level = classify({ count, countSlow, rageUntil, now, mildAt, rageAt, slowMildAt, slowRageAt });
    const actors = Object.entries(ch.actors || {})
      .map(([uid, a]) => ({
        uid,
        name: String(a?.name || uid),
        n: Number(a?.n) || 0,
        w: Math.round((Number(a?.w) || 0) * 10) / 10,
        lastAt: Number(a?.lastAt) || 0
      }))
      .filter((a) => a.n > 0)
      .sort((a, b) => b.w - a.w);
    const grudges = s.keepGrudge === false ? [] : activeGrudge(ch.grudge, now).map((g) => ({
      id: g.id,
      name: g.name,
      w: Math.round(g.w * 10) / 10,
      at: g.at,
      // 余气还能撑多久（前端的倒计时直接用它，不自己算，免得和后端 GRUDGE_MS 不一致）
      leftMs: Math.max(0, GRUDGE_MS - (now - g.at))
    }));
    return {
      chatKey,
      level,                      // calm | mild | rage
      count: Math.round(count * 10) / 10,
      // 慢账（4 小时尺度）：面板要能看出"快账 2.6 但慢账已经 9"这种状态，
      // 否则用户看到"平静"却突然被骂，会以为是 bug。
      countSlow: Math.round(countSlow * 10) / 10,
      rageLeftMs: Math.max(0, rageUntil - now),
      lastTs: Number(ch.lastTs) || 0,
      totalPokes: events.length,
      actors,
      grudges
    };
  }).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));

  // 全局摘要：有没有任何一个群正在气头上 / 有余气
  const raging = chats.filter((c) => c.level === 'rage').length;
  const mild = chats.filter((c) => c.level === 'mild').length;
  const grudges = chats.reduce((n, c) => n + c.grudges.length, 0);

  return {
    ok: true,
    state: {
      enabled: s.enabled !== false,
      // 阈值一起返回：前端要画「7 下开始烦 / 12 下炸」的刻度条
      mildAt,
      rageAt,
      tauSec: Math.max(5, Number(s.tauSec) || 600),
      // 慢账（长账）刻度：与快账并列，前端要能同时画两条
      slowMildAt,
      slowRageAt,
      tauSlowSec: Math.max(5, Number(s.tauSlowSec) || 0),
      rageSeconds: Number(s.rageSeconds) || 180,
      grudgeHours: Math.round(GRUDGE_MS / 3600000),
      keepGrudge: s.keepGrudge !== false,
      // 气炸时注入的那段提示词（面板可编辑）一起回给前端，方便在预览里核对
      ragePrompt: typeof s.ragePrompt === 'string' ? s.ragePrompt : RAGE_PROMPT_DEFAULT,
      summary: { chats: chats.length, raging, mild, grudges },
      chats
    },
    message: raging
      ? `有 ${raging} 个群正在气头上`
      : (mild ? `${mild} 个群有点烦了` : '现在都挺平静')
  };
}

function freshChat() {
  return {
    pokes: [],            // 打扰事件 [{ts, t, w}]（v1 是纯时间戳，读到会自动升级）
    lastTs: 0,
    level: 'calm',
    warned: false,
    rageUntil: 0,
    who: {},              // 名字 → 加权次数（只给文案用）
    actors: {},           // userId → {name, n, w, lastAt}（给好感度扣分用）
    grudge: {},           // userId|name → {name, at, w}：气消了还留着的印象
    restoreAt: 0
  };
}

// ══════════════════════════════════════════════════════════════════════════
// 状态机
// ══════════════════════════════════════════════════════════════════════════

function allowChat(cfg, chatKey, chatId) {
  const allow = String(cfg.groups ?? '').split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!allow.length) return true;
  return allow.includes(String(chatId ?? '')) || allow.includes(chatKey);
}

/**
 * 纯状态推演：吃上一轮的会话状态 + 本轮新事件，吐新状态和结论。
 * 抽成纯函数是为了自检能穷举（tick 只负责读写文件，不掺业务判断）。
 *
 * 事件格式 `{ts, t?, w?, who?, id?}`；只给 `{ts, who}` 等价于一次 poke（v1 调用方无需改动）。
 *
 * @param {object} prevChat 上一轮存下来的会话状态（可为空）
 * @param {Array<{ts:number, t?:string, w?:number, who?:string, id?:string}>} newEvents 本轮新事件
 * @returns {{chat:object, result:{level,count,added,addedHeat,firstMild,who,actors,roundActors,grudge,leftMin,restore,enteredRage}}}
 */
export function advanceChat(prevChat, newEvents, cfg, now) {
  const conf = { ...DEFAULTS, ...(cfg || {}) };
  const c = { ...freshChat(), ...(prevChat || {}) };
  if (!Array.isArray(c.pokes)) c.pokes = [];
  if (!c.who || typeof c.who !== 'object') c.who = {};
  if (!c.actors || typeof c.actors !== 'object') c.actors = {};
  if (!c.grudge || typeof c.grudge !== 'object') c.grudge = {};

  const tau = Math.max(5, Number(conf.tauSec) || 600) * 1000;
  const mildAt = Math.max(1, Number(conf.mildAt) || 7);
  const rageAt = Math.max(mildAt + 1, Number(conf.rageAt) || 12);
  const holdMs = Math.max(0, Number(conf.rageSeconds) || 180) * 1000;
  // 慢通道（长账）：tauSlowSec=0 表示关掉，此时把 tau 设成 5 秒 ——
  // effectiveCount 里 exp(-Δt/5s) 下超过半分钟的事件权重就低于 WEIGHT_FLOOR，
  // 慢账恒等于「刚拍的那一下」，永远够不到 slowMildAt（≥2），等于关掉。
  // 这样不用在判定里再加一个开关分支，也不会让 slowMildAt 的分支形同虚设。
  const tauSlow = Math.max(5, Number(conf.tauSlowSec) || 0) * 1000;
  const slowMildAt = Math.max(2, Number(conf.slowMildAt) || 0);
  const slowRageAt = Math.max(slowMildAt + 1, Number(conf.slowRageAt) || 0);
  // 修剪窗口按**慢**的那条算：只留 10 分钟的话，慢账连数据都没有（这正是原来失效的根因之一）
  const keepMs = Math.max(tau, tauSlow) * Math.log(1 / WEIGHT_FLOOR);

  // ① 吸收新事件（只认比上一条更晚的，防重试/重放重复计数）
  let added = 0;
  let addedHeat = 0;
  // 本轮新吸收的拍一拍真凶（userId → {name, n, w}）：好感度扣分只认这份名单，
  // 不再用跨小时累计的 c.actors 连坐之前拍过的人（2026-12-25 审计：看海等被连坐扣穿）。
  const roundActors = {};
  for (const raw of (Array.isArray(newEvents) ? newEvents : [])) {
    const ev = toEvent(raw);
    if (!ev || ev.ts <= Number(c.lastTs || 0)) continue;
    c.pokes.push({ ts: ev.ts, t: ev.t, w: ev.w });
    c.lastTs = ev.ts;
    added += 1;
    addedHeat += ev.w;

    const who = String(raw?.who || '').trim().slice(0, 12);
    if (who) c.who[who] = (Number(c.who[who]) || 0) + ev.w;

    // actors 按 userId 记 —— 供面板展示与余怒印象参考，好感度扣分改走 roundActors
    const id = String(raw?.id || '').replace(/[^\d]/g, '');
    if (id) {
      const prev = c.actors[id];
      const a = prev && typeof prev === 'object' ? prev : { name: who || id, n: 0, w: 0 };
      if (who) a.name = who;
      a.n = (Number(a.n) || 0) + 1;
      a.w = (Number(a.w) || 0) + ev.w;
      a.lastAt = ev.ts;
      c.actors[id] = a;

      if (ev.t === 'poke') {
        const ra = roundActors[id] || { name: who || id, n: 0, w: 0 };
        if (who) ra.name = who;
        ra.n = (Number(ra.n) || 0) + 1;
        ra.w = (Number(ra.w) || 0) + ev.w;
        roundActors[id] = ra;
      }
    }
  }

  // ② 修剪 + 算有效拍数（快账 + 慢账）
  // 修剪窗口是 keepMs（按慢的那条算），不再是 tau —— 只留 10 分钟就等于慢账没数据。
  c.pokes = prunePokes(c.pokes, now, Math.max(tau, tauSlow));
  let count = effectiveCount(c.pokes, now, tau);
  let countSlow = effectiveCount(c.pokes, now, tauSlow);

  // ③ 到点消气：**不清空**，只把剩下的账打折（2026-11-16 改）。
  // 原来清空在快通道里没问题（3 分钟后那些事件本来就衰减完了），但慢账的记忆是 4 小时：
  // 清了快账、慢账还挂着 12+，下一轮判出来又是 rage → 「消气」和「气炸」每 3 分钟
  // 来回跳一次，永远消不掉。打折 0.35 后 12.9 → 4.5，退出烦的区间，
  // 但"这人今天烦过我"还留一半 —— 再戳两下马上又烦，这才是真人的样子。
  let restore = false;
  const wasRage = String(c.level) === 'rage';
  const prevUntil = Number(c.rageUntil || 0);
  if (wasRage && prevUntil > 0 && prevUntil <= now) {
    // 打折系数：把慢账压到「开始烦」的 40%（8 × 0.4 = 3.2），而不是固定乘 0.35。
    // 固定系数的问题是压迫量不够 —— 慢账 12.9 乘 0.35 还有 4.5，
    // 刚消气又挨三下就弹回 7.4，立刻重新「烦」，读起来像情绪卡住了。
    // 按目标反推系数能保证无论炸之前攒了多少，消气后都稳稳落在烦的下面。
    const targetSlow = slowMildAt * 0.4;
    const k = countSlow > 0 ? Math.min(RESTORE_KEEP, targetSlow / countSlow) : 0;
    c.pokes = c.pokes
      .map(toEvent)
      .filter(Boolean)
      .map((e) => ({ ...e, w: (Number(e.w) || 1) * k }));
    c.rageUntil = 0;
    c.warned = false;
    c.who = {};
    c.actors = {}; // 消气清账：连拍累计榜一并清空，防止下一波炸毛把旧账翻出来连坐
    // 打折后必须重算 —— 否则这一轮仍按旧怒气判成 mild，"算了"的文案被盖掉，
    // 表现就是"说好气消了却还在烦"。
    count = effectiveCount(c.pokes, now, tau);
    countSlow = effectiveCount(c.pokes, now, tauSlow);
    // 隔太久了就别再提"刚才" —— 三小时后冒一句"算了"很怪
    restore = now - prevUntil < RESTORE_GRACE_MS;
  }

  // ④ 判定（快慢两条通道任一达标即升级）
  let firstMild = false;
  const level = classify({
    count, countSlow, rageUntil: c.rageUntil, now,
    mildAt, rageAt, slowMildAt, slowRageAt
  });
  const enteredRage = level === 'rage' && !wasRage;

  if (level === 'rage') {
    if (enteredRage) {
      c.rageUntil = now + holdMs;
    } else if (added > 0) {
      // 骂着还在拍 → 顺延
      c.rageUntil = Math.max(Number(c.rageUntil) || 0, now + holdMs);
    }
    c.warned = true;
  } else if (level === 'mild') {
    if (!c.warned) {
      // 这一轮要求它把「我要生气了」说出来 —— 只给一次机会，后面不再念同一句
      firstMild = true;
      c.warned = true;
    }
  } else {
    // 掉回平静：气散一半以上才允许下个周期重新警告，避免在阈值附近反复念同一句。
    // 慢账也要一起掉出半区才重置 —— 只看快账会让"慢账 11、快账 0"时反复重念预警。
    if (count < mildAt * 0.5 && countSlow < slowMildAt * 0.5) {
      c.warned = false;
      c.who = {};
    }
  }

  // ⑤ 气炸那一刻，给当事人记一笔印象。
  //    这是"情绪留下痕迹"的短期层：怒气值会掉回 calm，但 2 小时内看到他还是有点别扭。
  //    长期层（真扣好感度）在钩子里做 —— 那要碰磁盘和别的插件，不能放在纯函数里。
  if (enteredRage) {
    for (const [id, a] of Object.entries(c.actors)) {
      if (!a || Number(a.w) <= 0) continue;
      c.grudge[id] = { name: String(a.name || id).slice(0, 12), at: now, w: Number(a.w) || 1 };
    }
  }

  // ⑥ 清理过期数据，别让 state 无限长（keepMs 已在函数开头按慢通道算好）
  for (const [id, a] of Object.entries(c.actors)) {
    if (!a || now - Number(a.lastAt || 0) > keepMs) delete c.actors[id];
  }
  for (const [id, g] of Object.entries(c.grudge)) {
    if (!g || now - Number(g.at || 0) > GRUDGE_MS) delete c.grudge[id];
  }

  if (restore) c.restoreAt = now;
  c.level = level;

  return {
    chat: c,
    result: {
      level,
      count,
      countSlow,
      // 文案里该说「拍了我几下」：两条通道取大的那个。
      // 只用快账的话，被慢账催到气炸时会对着摆了 20 下的那人说"你连拍我 3 下"。
      poked: Math.max(count, countSlow),
      added,
      addedHeat,
      firstMild,
      who: c.who,
      actors: c.actors,
      roundActors,
      grudge: activeGrudge(c.grudge, now),
      leftMin: Math.max(0, (Number(c.rageUntil) - now) / 60000),
      restore,
      enteredRage
    }
  };
}

/**
 * 单人扣分：基础分 × 参与权重倍数，夹在 [base, cap]。
 * 抽成纯函数是为了自检能穷举边界（cap 不能让一次爆发把老熟人扣穿）。
 */
export function penaltyFor(w, cfg) {
  const base = Math.max(1, Number(cfg?.penaltyBase) || 8);
  const cap = Math.max(base, Number(cfg?.penaltyMax) || 20);
  return Math.min(cap, Math.round(base * Math.min(2.5, Number(w) || 1)));
}

/**
 * 本轮该扣好感度的真凶名单（只取 result.roundActors，绝不取累计榜 result.actors）。
 * 抽成纯函数供自检直接验证「不连坐旧人」。
 */
export function pickTraceActors(result, limit = 3) {
  const max = Math.max(0, Math.round(Number(limit) || 0));
  if (!max) return [];
  return Object.entries(result?.roundActors || {})
    .filter(([, a]) => a && Number(a.w) > 0)
    .sort((a, b) => Number(b[1].w) - Number(a[1].w))
    .slice(0, max);
}

/**
 * 把「气炸」这个事留痕：按本轮真凶扣好感度。
 *
 * 软依赖：没装群友好感度 / 被关掉 / 这个人还不在成员表里，一律静默跳过 ——
 * 情绪层不能因为痕迹层缺席就不工作（跟 requires 的硬依赖语义是两回事）。
 */
export async function applyTraces(chatKey, result, cfg) {
  if (cfg.traceAffinity === false) return;
  if (typeof api?.capability !== 'function') return;

  const actors = pickTraceActors(result, 3);   // 只扣本轮拍一拍的前 3 名，不连坐历史累计榜

  for (const [id, a] of actors) {
    const delta = penaltyFor(a.w, cfg);
    let r;
    try {
      r = await api.capability('affinity.penalize', {
        chatKey, userId: id, delta, reason: `被拍到炸毛（${a.n} 下）`
      });
    } catch { r = undefined; }

    if (r?.ok) {
      api?.log?.('[%s] 留痕：%s 好感度 -%d（%d → %d）',
        chatKey, a.name || id, r.loss, r.before, r.after);
    } else if (cfg.verbose && r && r.reason !== 'not-loaded') {
      api?.log?.('[%s] 留痕跳过（%s）：%s', chatKey, a.name || id, String(r.reason || 'unknown'));
    }
  }
}

/**
 * 读写状态文件 + 推演 + 留痕。
 * @returns {Promise<object>} advanceChat 的 result
 */
async function tick(chatKey, newEvents, cfg, now) {
  const st = loadState();
  const { chat, result } = advanceChat(st.chats[chatKey], newEvents, cfg, now);
  st.chats[chatKey] = chat;

  // 只留还在衰减窗口里的会话，别让 state 无限长。
  // ⚠️ 修剪窗口必须按**慢**通道算（2026-11-16 修）：原来传 tau（600 秒），
  // 隔 10 分钟就把 pokes 剪光、把整个 chats 条目删掉 → 慢账永远没有数据，
  // 而且 state.json 恒为 {"chats":{}}，看起来像"插件没工作"。
  const tau = Math.max(
    Math.max(5, Number(cfg.tauSec) || 600),
    Math.max(5, Number(cfg.tauSlowSec) || 0)
  ) * 1000;
  const slowMildAt = Math.max(2, Number(cfg.slowMildAt) || 0);
  for (const [k, v] of Object.entries(st.chats)) {
    if (!v || typeof v !== 'object') { delete st.chats[k]; continue; }
    const pokes = prunePokes(v.pokes, now, tau);
    const grudge = Object.keys(v.grudge || {}).length;
    // 慢账还有一半以上 / 还在生气 → 这个会话不能删（删了就等于"忘了他今天骚扰过我"）
    const slow = effectiveCount(pokes, now, tau);
    const keep = pokes.length > 0 && (slow >= slowMildAt * 0.5 || String(v.level) !== 'calm');
    if (!grudge && String(v.level) === 'calm' && Number(v.rageUntil || 0) <= now && !keep) delete st.chats[k];
    else v.pokes = pokes;
  }
  saveState(st);

  // 刚气炸那一刻才留痕：rage 期间一直顺延，不能每轮都扣
  if (result.enteredRage) await applyTraces(chatKey, result, cfg);

  if (cfg.verbose) {
    if (result.enteredRage) {
      api?.log?.('[%s] 气炸：有效打扰量 %.1f ≥ %d → 注入生气提示词，还剩 %.1f 分钟',
        chatKey, result.count, Number(cfg.rageAt) || 12, result.leftMin);
    } else if (result.firstMild) {
      api?.log?.('[%s] 开始烦：有效打扰量 %.1f ≥ %d', chatKey, result.count, Number(cfg.mildAt) || 7);
    } else if (result.restore) {
      api?.log?.('[%s] 气消了，恢复平时语气（对他的印象还留 %d 分钟）',
        chatKey, Math.round(GRUDGE_MS / 60000));
    }
  }
  return result;
}

// ══════════════════════════════════════════════════════════════════════════
// 钩子
// ══════════════════════════════════════════════════════════════════════════

const SPAM_WINDOW_MS = 60_000;
const SPAM_MIN_MSGS = 5;

/**
 * 从消息流里识别刷屏：同一人 60 秒内连发 ≥5 条算一次「打扰」（同一段只记一次）。
 *
 * 权重只有 0.5 —— 群里正常聊得快也会触发（实测 151 次事件、36 次伴随 @我），
 * 所以它只该是"轻轻加一点"，不该单独把人气炸。
 */
export function detectSpam(messages, lastTs = 0, now = Date.now()) {
  const byUser = new Map();
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || m.self || m.isPoke || !m.ts) continue;
    const ts = Number(m.ts);
    if (!Number.isFinite(ts) || ts <= Number(lastTs) || ts > now) continue;
    const id = String(m.senderId || '').replace(/[^\d]/g, '') || String(m.senderName || '');
    if (!id) continue;
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id).push({ ts, id, who: String(m.senderName || id).trim() });
  }

  const out = [];
  for (const arr of byUser.values()) {
    arr.sort((a, b) => a.ts - b.ts);
    for (let i = 0; i < arr.length; i += 1) {
      let j = i;
      while (j + 1 < arr.length && arr[j + 1].ts - arr[i].ts <= SPAM_WINDOW_MS) j += 1;
      if (j - i + 1 >= SPAM_MIN_MSGS) {
        out.push({ ts: arr[i].ts, t: 'spam', who: arr[i].who, id: arr[i].id, n: j - i + 1 });
        i = j;   // 同一段刷屏只记一个事件
      }
    }
  }
  return out;
}

export const hooks = {
  /** 这一轮先把情绪算出来，暂存给 promptSections（同步读）。 */
  async 'before-context'(ctx = {}) {
    try {
      const cfg = { ...DEFAULTS, ...(api?.config?.() || {}) };
      scenes.delete(String(ctx.chatKey || ''));   // 先清，异常时不会拿上一轮的旧场景
      if (cfg.enabled !== true) return;

      const chatKey = String(ctx.chatKey || '');
      if (!chatKey) return;
      // 只做群聊：私聊拍一拍的语义不同（而且没有"群里催"这回事）
      if (String(ctx.kind || '') && String(ctx.kind) !== 'group') return;
      if (!allowChat(cfg, chatKey, ctx.chatId)) return;

      const now = Date.now();
      const messages = ctx.store?.recent?.(chatKey, { limit: 200 }) || [];

      // 从消息流里捞事件，而不是认 triggerEntries —— 核心对拍有合并
      // （实测单轮 trigger 里最多 4 条），合并掉的那几条在这里能补回来。
      const lastTs = Number(loadState().chats?.[chatKey]?.lastTs || 0);
      const events = [];
      for (const m of messages) {
        if (!m || m.self || !m.isPoke) continue;
        const ts = Number(m.ts);
        if (!Number.isFinite(ts) || ts <= lastTs) continue;
        if (!isPokeMe(m.text)) continue;   // 只算「拍我」，拍别人的不算
        events.push({
          ts,
          t: 'poke',
          who: String(m.senderName || m.senderId || '').trim(),
          id: String(m.senderId || '').replace(/[^\d]/g, '')
        });
      }
      if (cfg.trackSpam !== false) events.push(...detectSpam(messages, lastTs, now));
      // 必须按时间排序：advanceChat 的「只认更晚的」防重放检查依赖递增顺序
      events.sort((a, b) => a.ts - b.ts);

      const r = await tick(chatKey, events, cfg, now);
      const hasGrudge = Array.isArray(r.grudge) && r.grudge.length > 0;
      if (r.level === 'calm' && !r.restore && !hasGrudge) return;

      // promptSections 拿到的 context 里没有 triggerEntries（skillContext 不带它），
      // 所以把这轮"是谁在跟我说话"先存进场景，供"余气未消"时比对。
      const trig = Array.isArray(ctx.triggerEntries) ? ctx.triggerEntries : [];
      const triggerIds = trig.map((m) => String(m?.senderId || '').replace(/[^\d]/g, '')).filter(Boolean);
      const triggerNames = trig.map((m) => String(m?.senderName || '').trim()).filter(Boolean);

      scenes.set(chatKey, { ...r, at: now, cfgLevel: r.level, triggerIds, triggerNames });
      if (cfg.verbose && r.level !== 'calm') {
        api?.log?.('[%s] 打扰量 %.1f（本轮 +%.1f，%d 个事件）→ %s',
          chatKey, r.count, r.addedHeat, r.added, r.level);
      }
    } catch (error) {
      // 任何异常都放行：宁可不生气，也不能让回复发不出去
      api?.warn?.('连拍怒气判定失败（已放行）：%s', error?.message ?? error);
    }
  }
};

/**
 * 提示词片段。priority 40 = 排在 icebreak 的 rules(46) 之后 ——
 * 系统提示是 priority 降序拼的，最低的落在最末，也就是模型读到的最后一段。
 * 这样"装傻卖惨"那些建议虽然在，但会被最后这段压住。
 */
export function promptSections(context = {}) {
  const cfg = { ...DEFAULTS, ...(api?.config?.() || {}) };
  if (cfg.enabled !== true) return [];

  const chatKey = String(context.chatKey || '');
  const hit = scenes.get(chatKey);
  if (!hit) return [];
  if (Date.now() - Number(hit.at || 0) > SCENE_TTL_MS) return [];

  const out = [];

  // 新的状态优先于"刚消气"：消气那轮又挨了拍，该说新的而不是翻篇
  if (hit.level === 'mild') {
    const content = hit.firstMild
      ? buildMildFirst({ count: hit.poked ?? hit.count, who: fmtWho(hit.who), announce: cfg.announce !== false })
      : buildMildAgain({ count: hit.poked ?? hit.count, added: hit.added, who: fmtWho(hit.who) });
    out.push({ id: 'poke-rage-mild', title: '', content, priority: 40 });
  } else if (hit.level === 'rage') {
    out.push({
      id: 'poke-rage-rage',
      title: '',
      content: buildRage({ count: hit.poked ?? hit.count, who: fmtWho(hit.who), prompt: cfg.ragePrompt }),
      priority: 40
    });
  } else if (hit.restore) {
    out.push({ id: 'poke-rage-restore', title: '', content: buildRestore(), priority: 41 });
  } else if (cfg.keepGrudge !== false) {
    // 气已经消了（level=calm），但这轮说话的人正好是刚把我拍到炸毛的那个
    const names = grudgeNames(hit);
    if (names.length) {
      out.push({ id: 'poke-rage-grudge', title: '', content: buildGrudge({ names }), priority: 42 });
    }
  }
  return out;
}

export function setup(skillApi) {
  api = skillApi;
}

export function dispose() {
  scenes.clear();
  api = null;
}

export function available() {
  return { ok: true };
}

/** 自检入口：纯函数，不碰磁盘、不碰网络。 */
export const internals = {
  isPokeMe, pokeWeight, effectiveCount, prunePokes, classify, fmtWho, advanceChat,
  buildMildFirst, buildMildAgain, buildRage, buildRestore, buildGrudge, grudgeNames,
  toEvent, detectSpam, activeGrudge, EVENT_WEIGHT, GRUDGE_MS, penaltyFor, pickTraceActors, applyTraces,
  renderRagePrompt, RAGE_PROMPT_DEFAULT, RAGE_BOUNDARY,
  DEFAULTS
};
