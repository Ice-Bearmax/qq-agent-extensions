// DSH 派活（dsh-bridge）—— LLM 型技能
//
// ── 这个技能做什么 ────────────────────────────────────────────────────────
// 让机器人把「需要在本机实际动手的活」派给正在运行的 DSH（DeepSeek Harness）：
//   · 列 DSH 里有哪些会话（dsh_list）
//   · 读某个会话最近发生了什么（dsh_read）
//   · 往某个会话发一条指令，交给 DSH 去做（dsh_send）
//   · 派完约一次「自己回来看结果」（dsh_wait → 到点系统唤醒，见 src/delayed-wake.js）
//
// 纯逻辑与 HTTP 在 src/dsh-bridge.js，只读取证在 src/dsh-verification.js，
// 任务账在 src/dsh-task-state.js。这一层只做三件事：
//   ① 注册 11 个工具；② 每轮注入用法提示；③ **主人闸门**。
//
// ── 为什么有主人闸门（照抄 see-screen 的纪律）──────────────────────────────
// DSH 会话能真实执行命令、改文件。若群友一句「帮我跑个脚本」就能经她转到 DSH，
// 那等于给整个群开了本机执行入口 —— 这正是原系统刻意不给 agent 加 bash 的原因
// （DEV-NOTES §167）。所以：非主人一律不转发，只澄清。
// 判定用全局 config 的主人号码（ownerQq），与 see-screen 完全同一套。
//
// ── 为什么没有「新建会话」这个工具 ────────────────────────────────────────
// 主人 2026-11-11 选定「只派活、不开新会话」。边界就落在**能力面**上：本技能不注册
// create 工具，src/dsh-bridge.js 也不实现。DSH 侧同样配了 allowCreate:false 兜底。
// 于是她只能往主人已经开好的会话里说话，不能自己起一个新任务。

import fs from 'node:fs';
import path from 'node:path';

import { getConfig, DATA_DIR } from '../../src/config.js';
import { getSkillConfig } from '../../src/skills/config.js';
import { isOwner, resolveOwners } from '../../src/identity.js';
import { scheduleDelayedWake } from '../../src/delayed-wake.js';
import {
  upsertDshTask, recordDshTaskEvidence, recordDshTaskReview,
  recordDshTaskVerification, renderDshTaskContext, listDshTasks, OBSERVED_OBJECTIVE
} from '../../src/dsh-task-state.js';
import { collectVerification, renderVerification } from '../../src/dsh-verification.js';
import {
  listSessions, readSession, sendToSession, renderSessions, renderEvents,
  extractArtifacts, extractCompletionClaim, readArtifact, isArchivedSession, preflightSend, checkSessionFailed,
  looksSameInstruction, evaluateDispatchLog, listSessionArtifacts, isSubAgentSession,
  listApprovals, decideApproval, renderApprovals,
  listModels, switchModel, renderModels,
  createSession
} from '../../src/dsh-bridge.js';

const SKILL_ID = 'dsh-bridge';

const DEFAULTS = {
  enabled: true,
  maxSessionsInList: 12,
  defaultEvents: 30
};

let log = () => {};
let warn = () => {};

function cfg() {
  try {
    const c = getSkillConfig(SKILL_ID);
    return { ...DEFAULTS, ...(c && typeof c === 'object' ? c : {}) };
  } catch {
    return { ...DEFAULTS };
  }
}

function err(content) { return { content, isError: true }; }
function ok(content) { return { content }; }

// ── 派活台账（2026-11-12，§290）────────────────────────────────────────────
// 为什么不用 DSH 事件来判重复：一个长 turn 能产生上百条事件，readSession 最多回 100 条，
// 刚发的那条 user/message 很容易被挤出窗口 —— 闸门就形同虚设（真机实测：同一句再发一次
// 被放行了）。所以本地另记一本账，只记「她往哪个会话、什么时候、发了什么」，跨重启保留。
const DISPATCH_LOG = path.join(DATA_DIR, 'dsh-dispatch.json');
const DISPATCH_WINDOW_MS = 30 * 60_000;

function readDispatchLog() {
  try {
    const j = JSON.parse(fs.readFileSync(DISPATCH_LOG, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function recordDispatch(sessionId, text, requestId) {
  try {
    const all = readDispatchLog();
    const list = Array.isArray(all[sessionId]) ? all[sessionId] : [];
    list.push({ at: Date.now(), text: String(text ?? '').slice(0, 160), requestId: String(requestId || '') });
    all[sessionId] = list.slice(-12);
    fs.mkdirSync(path.dirname(DISPATCH_LOG), { recursive: true });
    fs.writeFileSync(DISPATCH_LOG, JSON.stringify(all, null, 1));
  } catch { /* 台账写不进去绝不能拖垮派活 */ }
}

/** 本地台账判重复/高频。返回 null 放行，或 {kind, count?, lastText?}。 */
function checkDispatchLog(sessionId, text) {
  const all = readDispatchLog();
  const list = Array.isArray(all[sessionId]) ? all[sessionId] : [];
  return evaluateDispatchLog(list, text, { windowMs: DISPATCH_WINDOW_MS });
}

/**
 * 取本次调用的发起者 QQ 号。
 * 与 see-screen 的 getCallerId 同一套取法：**最后一条非机器人自己的消息**的发送者。
 * 不按「整批里任一条是主人」算 —— 那在 2026-09-21 出过一次实际越权。
 */
function getCallerId(ctx) {
  try {
    const msgs = ctx?.store?.recent?.(ctx?.chatKey, { limit: 40, includeSelf: true }) ?? [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (m && !m.self && m.senderId) return String(m.senderId);
    }
  } catch { /* 拿不到身份 → 由调用方按"未知"从严处理 */ }
  return null;
}

/**
 * 主人闸门。返回 null = 放行；返回对象 = 应当直接把这个回执给模型。
 *
 * 三种情形分开处理（identity.js 明确要求区分）：
 *   · 名单为空且拿不到身份 → 拒绝（不知道谁是主人，宁可不放行）
 *   · 名单为空但能确认身份 → 放行（没配主人名单 = 这套闸门没启用，别把功能锁死）
 *   · 名单非空且发起者不是主人 → 拒绝
 *
 * ── readOnly 这个参数是为什么（2026-11-13 真机）────────────────────────
 * 原来十把工具共用一道闸门，闸门取的是"最后一条非自己的消息"是谁发的。
 * 实测：主人说「让 DSH 去做 X」→ 群友接一句「哈哈哈」→ 三分钟后她按约回来
 * 调 dsh_read，闸门读到的是群友那句 → 回执「指挥 DSH 只能由主人发起」。
 * **"派完必回访"这条核心流程，群一活跃就断。**
 *
 * 但读类不能直接对所有人放开 —— dsh_read 读的是主人的本机会话全文，
 * 群友让机器人读一遍就等于偷看主人的机器。所以只开一扇门：
 * **这一轮是她自己约的回访**（ctx.wakeCause === 'dsh'，由 orchestrator 注入，
 * 群友伪造不了）。这时"最后一条消息是谁发的"本来就毫无意义。
 * 写类动作（派活 / 批审批 / 换模型）在回访里照样要主人身份。
 */
export function ownerGate(ctx, { getConfigImpl = getConfig, readOnly = false } = {}) {
  const g = getConfigImpl() || {};

  // ── 私聊闸门（2026-11-19 §402）───────────────────────────────────────
  // 主人要求「DSH 派活只在私聊中生效」。
  //
  // 为什么：DSH 会话能在本机真执行命令、改文件。群聊里哪怕主人本人发话，
  // 全程也有旁人围观 —— 群友能看到主人让机器人干什么、看到 DSH 读回来的
  // 本机会话内容（dsh_read 返回的是主人的会话全文）。私聊才是"只有主人
  // 和机器人"的场合，这条边界比"谁发的"更靠外一层。
  //
  // 放在 ownerGate 最前面，所有十一个工具（含只读）一起受限 —— 不是只挡写类。
  // 回访（wakeCause==='dsh'）也挡：回访是在群里被唤醒的，同样有旁人看着。
  //
  // ⚠️ 回执里不写"群里不能说"这种暗示，避免模型在群里复述本机细节来"解释为什么不行"。
  const chatKey = String(ctx?.chatKey ?? '');
  if (!chatKey.startsWith('private:')) {
    return err('DSH 派活只在私聊里用。'
      + '群里有旁人在，本机的活和会话内容不适合在这儿说 —— 让主人私聊我。'
      + '群里我能做的（查资料、发消息、看图、写日记这些）照样能做。');
  }

  const { ids: ownerIds } = resolveOwners(g);
  const callerId = getCallerId(ctx);
  const ownerKnown = ownerIds.length > 0;
  const callerIsOwner = callerId ? isOwner(g, callerId) : false;

  if (readOnly && String(ctx?.wakeCause || '') === 'dsh') return null;

  if (!ownerKnown && !callerId) {
    return err('⚠️ 没法确认是谁在让我指挥 DSH，已拒绝（DSH 会话能在本机执行命令、改文件）。'
      + '如果确实是主人本人，请在配置里设好主人号码，或稍后再试。');
  }
  if (ownerKnown && !callerIsOwner) {
    return err('⚠️ 指挥 DSH 只能由主人发起 —— DSH 会话会在我的电脑上真执行命令、改文件，'
      + '不能让群里任何人都能借我的手在本机动手。\n'
      + '· 如果你是主人：用你自己的号跟我说话即可。\n'
      + '· 如果你想让我做点什么：直接跟我说，我能做的（查资料、发消息、看图、写日记…）照样帮你，'
      + '但"在本机跑命令/改文件"这类得主人来。');
  }
  return null;
}

function gate(ctx, { readOnly }) {
  const c = cfg();
  if (c.enabled !== true) {
    return ok('DSH 派活这一层现在是关的（技能设置里的总开关）。要找主人开一下。');
  }
  return ownerGate(ctx, { readOnly });
}

/** 写类工具的前置：开关 + 主人闸门（严格，回访也不例外）。 */
function preflight(ctx) {
  return gate(ctx, { readOnly: false });
}

/** 只读工具的前置：开关 + 主人闸门（她自己约的回访放行）。 */
function preflightRead(ctx) {
  return gate(ctx, { readOnly: true });
}

/** 技能加载时注册工具。 */
export function setup(api) {
  log = api?.log || (() => {});
  warn = api?.warn || (() => {});
  const c = cfg();

  api.registerTool({
    id: 'dsh_list',
    name: 'DSH·看看有哪些会话',
    description:
      '列出本机正在运行的 DSH（DeepSeek Harness）里的会话：会话 id、标题、忙不忙、工作目录。'
      + '什么时候用：主人让你「看看 DSH 那边有什么/进展到哪了」，或者你要派活但还不知道往哪个会话发。'
      + '只能列主人已经开好的会话，你不能新建会话。DSH 没在运行时会明确告诉你，那不是出错。',
    category: 'system',
    icon: '🖥️',
    requiresVision: false,
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(ctx) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const r = await listSessions();
      if (!r.ok) return ok(`看不了 DSH 会话：${r.reason}`);
      const text = renderSessions(r.items, {
        limit: Math.max(1, Number(cfg().maxSessionsInList) || 12),
        archived: r.archived
      });
      // 只报"能派活的"数量：接口把子代理记录也算进 items，按总数报会和列表对不上。
      const usable = r.items.filter((s) => !isSubAgentSession(s)).length;
      return ok(`DSH 里的会话（可派活 ${usable} 个）：\n${text}\n\n要派活就用 dsh_send 带上会话 id。`);
    }
  });

  api.registerTool({
    id: 'dsh_read',
    name: 'DSH·读会话进展',
    description:
      '读某个 DSH 会话最近发生的事（它做了什么、回了什么）。'
      + '派了活想知道进展时用。'
      + 'sessionId 必须是从 dsh_list 拿到的准确 id（形如 session-xxxx-…），别自己编。'
      + '默认只看正文，工具调用/心跳会折叠；要原文带 includeNoise=true。'
      + '读到【诊断·别再重试】必须照做：如实告诉主人原因，别再催、别再约 dsh_wait。',
    category: 'system',
    icon: '📄',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 id，从 dsh_list 拿。' },
        limit: { type: 'number', description: '读最近多少条，1–100，默认 30。' },
        includeNoise: { type: 'boolean', description: '是否连工具调用/心跳一起看，默认 false。' }
      },
      required: ['sessionId']
    },
    async execute(ctx, args) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const limit = Number(args?.limit) || Number(cfg().defaultEvents) || 30;
      const r = await readSession(args?.sessionId, { limit });
      if (!r.ok) return ok(`读不了这个会话：${r.reason}`);
      const text = renderEvents(r.events, { limit, includeNoise: args?.includeNoise === true });
      const claim = extractCompletionClaim(r.events);
      const task = recordDshTaskEvidence(ctx?.chatKey, args?.sessionId, text, {
        completionClaim: claim
      });
      const hint = extractArtifacts(r.events).length
        ? '\n（它落盘了产物文件 —— 结尾有清单；要看内容/转给主人用 dsh_artifact。）'
        : '';
      const claimHint = claim
        ? `\n检测到 DSH 的完成主张：「${claim.text}」。⚠️ 这只是它的自我报告，不算证据。`
          + '下一步固定两步：① dsh_verify（代码去采客观证据）→ ② dsh_review（带 evidenceId 逐项验收）。'
          + '在 verdict=pass 之前不许向主人说「搞定了」，发送会被硬闸拦下。'
        : '';
      const taskHint = task
        ? '\n已把本次读取作为该会话任务的最新证据保存。注意：只代表观察到的局部进展，不能据此推断总目标完成。'
        : '';
      const arch = isArchivedSession(args?.sessionId);
      const archNote = arch.archived
        ? '\n⚠️ 这个会话在 DSH 里**已归档**：界面看不到它，往里面发的活会直接 blocked。'
          + '别把它当成"在干活"，如实告诉主人，并建议换一个未归档的会话。'
        : '';
      return ok(`会话 ${args?.sessionId} 最近 ${r.events.length} 条事件：\n${text}${hint}${claimHint}${taskHint}${archNote}`);
    }
  });

  api.registerTool({
    id: 'dsh_artifact',
    name: 'DSH·读产物文件',
    description:
      '读一个 DSH 落盘的产物文件（dsh_read 结尾【落盘的产物文件】清单里的路径）。'
      + '什么时候用：DSH 说它写了报告/生成了图/录了音频，主人要内容或要转发时。'
      + '文本类（md/txt/json/html/代码）直接回正文；图片回视觉帧（你能看也能转发）；'
      + '音频/视频只报大小与格式，听不了 —— 要转给主人时跟她说文件在哪。'
      + 'sessionId 和 path 都必须来自 dsh_read（同一个会话），路径一字不差；'
      + '**只认那个会话清单里出现过的路径**，别的路径（哪怕在 DSH 目录里）一律拒绝。',
    category: 'system',
    icon: '📎',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '这个产物是哪个会话产出的（和 dsh_read 用同一个 id，从 dsh_list 拿）。' },
        path: { type: 'string', description: '文件绝对路径（从 dsh_read 结尾的产物清单里抄，别自己编）。' },
        maxChars: { type: 'number', description: '文本最多回多少字，默认 3000，上限 8000。' }
      },
      required: ['sessionId', 'path']
    },
    async execute(ctx, args) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const sessionId = String(args?.sessionId || '').trim();
      const wantPath = String(args?.path || '').trim();
      if (!sessionId) {
        return ok('没读成：得告诉我是哪个会话产出的（sessionId）。先 dsh_read 那个会话，'
          + '清单在回执结尾，路径和它一起抄过来。');
      }
      if (!wantPath) return ok('没给文件路径。路径要从 dsh_read 结尾的产物清单里抄。');
      const listed = await listSessionArtifacts(sessionId);
      if (!listed.ok) {
        return ok(`看不了这个会话的产物清单：${listed.reason}\n（连清单都读不到，说明 DSH 那边现在读不了这个会话 —— 先解决这个，再谈读文件。）`);
      }
      return readArtifact(wantPath, {
        maxChars: Number(args?.maxChars) || 3000,
        allowedPaths: listed.paths,
        sessionId
      });
    }
  });

  api.registerTool({
    id: 'dsh_send',
    name: 'DSH·派活过去',
    description:
      '把一条指令发到 DSH 会话里（派活）。主人说「让 DSH 去做 X」「交给 DSH」时用。'
      + 'DSH 会带审批地执行命令、改文件 —— 这是主人专属能力，且只能往**已有**会话发，不能新建会话。'
      + '发完不会立刻出结果：过一会儿用 dsh_read 看，别原地等。'
      + '**上一轮失败、或这条与刚发过的几乎一样时会被拒发** —— 被拒说明重发没用，'
      + '按返回里说的做（看原因 / 换模型 / 告诉主人），不要再换句话催一遍。'
      + '单条上限 4096 字节（中文约 1300 字），长了要拆。',
    category: 'system',
    icon: '📤',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标会话 id，从 dsh_list 拿。' },
        text: { type: 'string', description: '要派给 DSH 的指令，写清楚要做什么。上限 4096 字节。' }
      },
      required: ['sessionId', 'text']
    },
    async execute(ctx, args) {
      const blocked = preflight(ctx);
      if (blocked) return blocked;

      // ⚠️ 2026-11-12 真机：归档会话在 DSH 界面里看不到，发过去那一轮还会直接 blocked。
      //    桥接接口一律 200，所以必须在发之前自己拦一道，否则就是"报成功、主人看不见、活没干"。
      const arch = isArchivedSession(args?.sessionId);
      if (arch.archived) {
        const list = await listSessions();
        const visible = list.ok
          ? (list.items || []).filter((s) => {
            const id = String(s?.sessionId || s?.id || '');
            return id && id !== String(args?.sessionId) && !(list.archived && list.archived.has(id));
          }).map((s) => `${s?.sessionId || s?.id}（${s?.projections?.values?.title || s?.title || '没标题'}）`)
          : [];
        return ok(`没派出去：会话 ${args?.sessionId} 在 DSH 里是**已归档**的 —— `
          + '界面列表看不到它，发进去那一轮也会直接 blocked，活不会真的干。'
          + (visible.length
            ? `\n可用的（未归档）会话：\n- ${visible.join('\n- ')}\n换成其中一个再发。`
            : '\n现在没有可用的未归档会话，得让主人先在 DSH 界面里恢复或新开一个。'));
      }

      // 本地台账先判一道（不依赖 DSH 事件窗口，长 turn 也挤不掉）
      const logged = checkDispatchLog(args?.sessionId, args?.text);
      if (logged?.kind === 'duplicate') {
        return ok(`没派出去：这条和你刚发过的几乎一样 ——「${logged.lastText}…」。\n`
          + 'DSH 那边不是没收到，是收到了没跑成。同一句话再发一遍不会让结果不同，'
          + '先 dsh_read 看清楚失败原因，或者直接把情况告诉主人。');
      }
      if (logged?.kind === 'too-frequent') {
        return ok(`没派出去：半小时内你已经往这个会话发过 ${logged.count} 条了（最后一条是「${logged.lastText}…」）。\n`
          + '正常派活不会这么密集 —— 这多半是在催。催不会让它跑得更快，'
          + '先 dsh_read 看清它到底卡在哪，再决定是等、是修、还是如实告诉主人。');
      }

      const pre = await preflightSend(args?.sessionId, args?.text);
      if (!pre.ok) {
        if (pre.kind === 'session-failed') {
          return ok(`没派出去：会话 ${args?.sessionId} 的**上一轮就是失败的**，原因：\n${pre.errorMsg}\n\n`
            + '重发同一条、再催一遍、再等五分钟，都不会改变这个结果 —— 失败发生在 DSH 调模型这一步，'
            + '指令根本没被读懂。别再发，也别约回访。\n'
            + '该做的是如实告诉主人：这个会话的模型渠道不可用（没配 API key 或 provider 不可路由），'
            + '要么在 DSH 的 Models 页配好，要么用 dsh_models + dsh_switch_model 给它换一个能跑的模型。');
        }
        if (pre.kind === 'too-frequent') {
          return ok(`没派出去：半小时内你已经往这个会话发过 ${pre.count} 条了（最后一条是「${pre.lastText}…」）。\n`
            + '正常派活不会这么密集 —— 这多半是在催。催不会让它跑得更快，'
            + '先 dsh_read 看清它到底卡在哪，再决定是等、是修、还是如实告诉主人。');
        }
        return ok(`没派出去：这条和你刚发过的几乎一样 ——「${pre.lastText}…」。\n`
          + 'DSH 那边不是没收到，是收到了没跑成。同一句话再发一遍不会让结果不同，'
          + '先 dsh_read 看清楚失败原因，或者直接把情况告诉主人。');
      }

      const r = await sendToSession(args?.sessionId, args?.text);
      if (!r.ok) return ok(`没派出去：${r.reason}`);
      recordDispatch(args?.sessionId, args?.text, r.requestId);
      const task = upsertDshTask(ctx?.chatKey, args?.sessionId, args?.text);
      const taskContext = task ? renderDshTaskContext(ctx?.chatKey) : '';
      return ok(`已经把这条发给 DSH 会话 ${args?.sessionId} 了（受理号 ${r.requestId || '未返回'}）。`
        + (taskContext ? `\n已保存该会话的总任务上下文：\n${taskContext}` : '')
        + 'DSH 那边要我做的事它自己会做，不会马上回结果 —— 过一会儿用 dsh_read 去看它做到哪了。');
    }
  });

  api.registerTool({
    id: 'dsh_wait',
    name: 'DSH·约个时间回来看',
    description:
      '派完活排一次「自己回来看」：minutes 分钟后系统唤醒你一轮，届时调 dsh_read 看进展，'
      + '办完跟主人说一声，没办完也别说没事。\n'
      + '**每次 dsh_send 成功后都要用**（默认 3~5 分钟，久活最多 30 分钟）。'
      + '不用 = 派完就忘 = 主人问「结果呢」你答不上。\n'
      + '例外：dsh_read 报「凭据/配置错误、别再重试」时不要再约。\n'
      + '它不是闹钟、不会自动发文本 —— 到点叫醒的是你，说不说由你看完 dsh_read 后定。',
    category: 'system',
    icon: '⏳',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要回来看的 DSH 会话 id（和 dsh_send 一致）。' },
        minutes: { type: 'number', description: '几分钟后回来。小活 3~5，大活 10~30。默认 3，上限 30。' },
        task: { type: 'string', description: '一句话记住派的是什么活（回访时的由头）。' }
      },
      required: ['sessionId']
    },
    async execute(ctx, args) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const sessionId = String(args?.sessionId || '').trim();
      if (!sessionId) return ok('没排成：得告诉我要回头看哪个会话（sessionId）。');

      // §290：会话上一轮就是失败态时，不许再约回访 —— 那只会变成
      // 「约 5 分钟 → 到点看见报错 → 再催一次 → 再约」的死循环。
      // 2026-11-13 补：id 本身不可寻址（子代理记录的裸 uuid）或会话不存在（404）
      // 时同样不许约 —— 那条循环更死，因为等多久都不会变成可读。
      const health = await checkSessionFailed(sessionId);
      if (health.unaddressable || health.missing) {
        return ok(`没约：${health.reason}\n\n`
          + '这个 id 不是能读的会话，约了回访到点只会读到同样的错，'
          + '然后你又想再约一次 —— 那就是个死循环。先用 dsh_list 拿一个正常的 session-xxx id 再派活。');
      }
      if (health.failed) {
        return ok(`没约：会话 ${sessionId} 的上一轮是失败的 ——\n${health.errorMsg}\n\n`
          + '再过 5 分钟回来看，看到的还是这条错误，不会自己变好。'
          + '现在就把原因如实告诉主人（模型渠道不可用 / 没配 key），'
          + '或者用 dsh_models + dsh_switch_model 换个能跑的模型再试。别再排回访。');
      }

      const minutes = Math.min(30, Math.max(1, Number(args?.minutes) || 3));
      const task = String(args?.task || '').trim().slice(0, 100);
      const taskContext = renderDshTaskContext(ctx?.chatKey);
      const intentText = `你约在这会儿回来看 DSH 的进展：会话 ${sessionId}`
        + (task ? `，最近一次动作是「${task}」` : '')
        + (taskContext ? `。\n${taskContext}\n` : '。')
        + '现在**必须真调 `dsh_read`（sessionId 就用这个）看它做到哪了**，然后先做独立验收，再按证据逐项对照总任务：\n'
        + '· DSH 的“搞定了/turn completed”只是待审查主张；先调 `dsh_review`，没有独立证据不得报完成；\n'
        + '· 只有全部目标都有证据且 dsh_review=pass 时才能说整体完成；单个子项完成或 turn completed 不等于总任务完成；\n'
        + '· 仍有未完成项 → 明确列出已完成、进行中/未完成、阻塞和下一步，告知主人并用 dsh_wait 再约；\n'
        + '· 出错了 → 如实告诉主人错误原因；若 dsh_read 标了【诊断·别再重试】，按它做，不要再约 dsh_wait。\n'
        + '不许只回自己一句"我再去看看"就完事 —— 那正是这次要修的毛病。'
        + '（主人没催你，是你自己答应过要回来看的。）';
      const r = scheduleDelayedWake(ctx?.chatKey, minutes * 60_000, { sessionId, task, taskContext, intentText });
      if (!r) return ok('回访没排上（调度层没就绪）。你可以稍后主动用 dsh_read 去看，但别忘了看。');
      return ok(`约好了：${Math.round(r.delayMs / 60000)} 分钟后系统会唤醒你回来看 ${sessionId} 的进展`
        + `（不是自动发消息，到点你自己读、自己决定怎么说）。现在可以安心跟主人说"跑完我告诉你"。`);
    }
  });

  // ── §297：只读取证（给她一小块 Harness 的「验证靠证据」能力，但不给执行权）──
  // 以前「独立验收」只是把模型自己填的 verdict 记进账本，证据还是 DSH 的自述。
  // 这个工具由**代码**去采客观事实：turn/end 运行时状态、作业退出码、产物文件
  // 是否真的落盘（fs.stat）。全程只读，没有 exec / 写文件 / 新建会话。
  api.registerTool({
    id: 'dsh_verify',
    name: 'DSH·只读取证',
    description:
      '独立取证：由代码直接去读 DSH 会话的运行时状态（这一轮到底成没成、作业退出码），'
      + '并真去磁盘核对它说写出来的产物文件在不在、多大、什么时候改的。'
      + '返回的【独立取证单】是客观事实，不是 DSH 的自我报告；上面会写明「允许 pass」还是「证据不足」。'
      + 'DSH 说「搞定了」之后、向主人报完成之前，必须先调这个，再拿取证单编号去调 dsh_review。',
    category: 'system',
    icon: '🔍',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要取证的 DSH 会话 id（从 dsh_list / dsh_read 拿）。' }
      },
      required: ['sessionId']
    },
    async execute(ctx, args) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const sessionId = String(args?.sessionId || '').trim();
      if (!sessionId) return err('没给会话 id；先用 dsh_list 拿准确 id。');
      const facts = await collectVerification(sessionId, {
        readSessionImpl: (sid, opts) => readSession(sid, { limit: opts?.limit || 100 })
      });
      recordDshTaskVerification(ctx?.chatKey, sessionId, facts);
      const text = renderVerification(facts);
      let next = facts.judgement.canPass
        ? `\n\n证据齐备：现在调 dsh_review，带 evidenceId="${facts.id}" 和逐项说明，才能判 pass。`
        : '\n\n证据不足：dsh_review 只能记 partial / blocked / failed，'
          + '如实把缺什么、下一步做什么告诉主人，不许说「搞定了」。';
      // 观察账（没通过 dsh_send 派过活）没有总目标，代码会给 pass 再降级一次，
      // 不如在这里就讲清楚，省一轮模型往返。
      try {
        const mine = listDshTasks(ctx?.chatKey).find((t) => t.sessionId === sessionId);
        if (mine?.objective === OBSERVED_OBJECTIVE) {
          next += '\n\n⚠️ 这个会话没有登记过总目标（不是通过 dsh_send 派活的），'
            + '所以本次最多只能记 partial：能核产物、能看这轮成没成，但无法判定「总任务完成」。'
            + '要完整验收，请让主人用 dsh_send 重新派一次明确目标。';
        }
      } catch { /* 查询失败不影响取证结论 */ }
      return ok(text + next);
    }
  });

  api.registerTool({
    id: 'dsh_review',
    name: 'DSH·独立验收任务',
      description:
      '把 DSH 的完成主张变成她自己的审查记录：逐项对照总目标、补充指令和【独立取证单】，'
      + '给出 pass（全部通过）/ partial（部分通过）/ blocked（有阻塞）/ failed（验收失败）。'
      + '⚠️ 判 pass 前必须先调 dsh_verify 拿到 evidenceId，并把它原样传进来；'
      + '代码会校验取证单是否存在、是否过期、客观证据是否齐备，不满足会**自动降级为 partial**。'
      + '只有 verdict=pass 且所有目标有证据时，后续才能向主人报总任务完成。',
    category: 'system',
    icon: '🧾',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要验收的 DSH 会话 id（从 dsh_list 拿）。' },
        verdict: { type: 'string', enum: ['pass', 'partial', 'blocked', 'failed'], description: '独立验收结论。判 pass 必须先有 dsh_verify 的取证单。' },
        note: { type: 'string', description: '审查理由：逐项说明证据、未完成项、阻塞和下一步。' },
        evidenceId: { type: 'string', description: 'dsh_verify 回执里【独立取证单 v-xxxx】的编号。判 pass 时必填；代码会核对。' },
        checklist: {
          type: 'array',
          description: '可选：逐项状态，用于把验收结果回填任务账。',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              status: { type: 'string', enum: ['unverified', 'in_progress', 'done', 'blocked'] },
              evidence: { type: 'string' }
            },
            required: ['title', 'status']
          }
        }
      },
      required: ['sessionId', 'verdict', 'note']
    },
    async execute(ctx, args) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const sessionId = String(args?.sessionId || '').trim();
      const verdict = String(args?.verdict || '').trim();
      const note = String(args?.note || '').trim();
      if (!sessionId || !verdict || !note) {
        return err('独立验收没记上：必须同时给 sessionId、verdict（pass/partial/blocked/failed）和验收理由 note。');
      }
      const task = recordDshTaskReview(ctx?.chatKey, sessionId, verdict, note, {
        checklist: Array.isArray(args?.checklist) ? args.checklist : null,
        evidenceId: String(args?.evidenceId || '').trim()
      });
      if (!task) return err('没找到这个会话的 DSH 任务账；先用 dsh_read 看进展，确认 sessionId 后再验收。');
      const actual = task.review?.verdict || verdict;
      const downgraded = verdict === 'pass' && actual !== 'pass';
      const context = renderDshTaskContext(ctx?.chatKey);
      return ok(`已把这次独立验收记入任务账（verdict=${actual}${downgraded ? '，代码已从 pass 自动降级' : ''}）。\n${context}`
        + '\n注意：验收记录是给后续追问用的；只有全部目标有证据且 verdict=pass 才能向主人报总任务完成。');
    }
  });

  api.registerTool({
    id: 'dsh_approvals',
    name: 'DSH·看有哪些在等我批',
    description:
      '列出 DSH 里正在等批准的请求（它想跑提权命令 / 写工作区外文件，被安全闸拦住了）。'
      + '什么时候用：派了活之后 DSH 半天没动静、或者你怀疑它卡住了；主人说「它怎么不动了」。'
      + '每条会告诉你：卡在哪个工具、它想干什么、在哪个会话、还有多少秒会自动交回界面。'
      + '没有请求 ≠ 没问题，只是当前没在等批。桥接没开这个能力时会明确告诉你。',
    category: 'system',
    icon: '🔐',
    requiresVision: false,
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(ctx) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const r = await listApprovals();
      if (!r.ok) return ok(`看不了待批请求：${r.reason}`);
      if (!r.items.length) {
        return ok('现在没有等批的请求。DSH 那边没卡在审批上（要么在跑，要么早跑完了）。');
      }
      return ok(`有 ${r.items.length} 个请求在等批：\n${renderApprovals(r.items, { timeoutMs: r.timeoutMs })}\n\n`
        + '放行用 dsh_approve（decision=allow），拒绝用 decision=deny。'
        + '**放行前先看清楚它要干什么** —— 这是提权执行，不是普通操作。'
        + '拿不准就先别批，问主人一句「DSH 想执行 X，放行吗」。');
    }
  });

  api.registerTool({
    id: 'dsh_approve',
    name: 'DSH·批准/拒绝一个请求',
    description:
      '对 dsh_approvals 里列出的某个请求做出决定：allow 放行这次执行，deny 拒绝。'
      + '这是提权操作（DSH 会以本机权限真跑命令、真改文件），所以：'
      + '① approvalId 必须来自 dsh_approvals 的清单，别自己编；'
      + '② 只能一次性放行这一条（没有"以后都同意"），下次还得再批；'
      + '③ 主人没明确说"同意/放行"时，先问一句再批，别替主人决定。',
    category: 'system',
    icon: '✅',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        approvalId: { type: 'string', description: '待批请求的 id（从 dsh_approvals 清单里抄，形如 apr-…）。' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'allow = 放行这一次；deny = 拒绝。' }
      },
      required: ['approvalId', 'decision']
    },
    async execute(ctx, args) {
      const blocked = preflight(ctx);
      if (blocked) return blocked;
      const r = await decideApproval(args?.approvalId, args?.decision);
      if (!r.ok) return ok(`没批成：${r.reason}`);
      // 桥接回的 outcome 不只有 allowed-once（实测还有 allowed / denied / 省略），
      // 原来"不是 allowed-once 就打印成拒绝了"会把放行说成拒绝，主人当场就懵。
      const outcome = String(r.outcome || '').trim();
      const what = /deny|denied|reject/i.test(outcome)
        ? '拒绝了'
        : outcome
          ? `放行了（${outcome === 'allowed-once' ? '只这一次' : outcome}）`
          : `已按「${args?.decision === 'deny' ? '拒绝' : '放行'}」提交`;
      return ok(`已${what}：${r.approval?.toolName ?? '?'} @ 会话 ${r.approval?.sessionId ?? '?'}。`
        + 'DSH 那边会接着往下跑（或就此停下）—— 过一会儿用 dsh_read 看它到哪了。');
    }
  });

  // ── 换模型：DSH 的 API 报错时，她得能自己换个能用的（2026-11-11）──
  api.registerTool({
    id: 'dsh_models',
    name: 'DSH·看能用哪些模型',
    description:
      '列出 DSH 当前可路由的模型（按 provider 分组），以及哪些 provider 自己报错了读不出目录。'
      + '什么时候用：DSH 报 API 错误、模型不可用、或者你想给它换个模型之前先看看有什么。'
      + '末尾会把报错的 provider 单独列出来 —— 那就是"为什么不能用"的答案。',
    category: 'system',
    icon: '🧠',
    requiresVision: false,
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(ctx) {
      const blocked = preflightRead(ctx);
      if (blocked) return blocked;
      const r = await listModels();
      if (!r.ok) return ok(`看不到模型目录：${r.reason}`);
      return ok(`DSH 可用的模型：\n${renderModels(r)}\n\n`
        + '要给哪个会话换模型，用 dsh_switch_model（provider + model 照上面抄）。'
        + '**换模型只影响那一个会话**，不会改全局默认。');
    }
  });

  api.registerTool({
    id: 'dsh_switch_model',
    name: 'DSH·给会话换模型',
    description:
      '把某个 DSH 会话换到另一个模型（会话报 API 错误/不可用时救活它）。'
      + 'provider 和 model 必须来自 dsh_models 的目录，别自己编。只影响该会话，不改全局默认。',
    category: 'system',
    icon: '🔁',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要换模型的会话 id（从 dsh_list 拿）。' },
        provider: { type: 'string', description: 'provider id（从 dsh_models 目录里抄，如 ofm）。' },
        model: { type: 'string', description: '模型 id（从 dsh_models 目录里抄，如 combo:glm）。' },
        reasoningEffort: { type: 'string', description: '可选：推理档位（off/low/medium/high），不填就用模型默认。' }
      },
      required: ['sessionId', 'provider', 'model']
    },
    async execute(ctx, args) {
      const blocked = preflight(ctx);
      if (blocked) return blocked;
      const r = await switchModel(args?.sessionId, {
        provider: args?.provider,
        model: args?.model,
        reasoningEffort: args?.reasoningEffort
      });
      if (!r.ok) return ok(`没换成：${r.reason}`);
      const sel = r.selected ?? {};
      return ok(`会话 ${args?.sessionId} 已经换到 ${sel.provider}/${sel.model}`
        + `${sel.reasoningEffort ? `（推理档 ${sel.reasoningEffort}）` : ''}。`
        + '它下一轮就用新模型了。要我往里派条活试试能不能跑通吗？');
    }
  });

  // ── 受控新建会话（2026-11-19 主人松绑）────────────────────────────────
  // 2026-11-11 定「不开新会话」；现在放开为「主人明确要求时可以建」。三条约束：
  //   ① 写类闸门（主人身份）照旧 —— 这是最重的写动作之一；
  //   ② cwd/title 必填（模块层拦），cwd 还要过 DSH 桥接的 cwdAllowlist；
  //   ③ **不做自动兜底**：dsh_send 失败时模型不许"建个新会话再试一遍"，
  //      那会把"会话选错了"滚成"会话越开越多"。create 只能由主人的明确指令触发。
  api.registerTool({
    id: 'dsh_create',
    name: 'DSH·新建一个会话',
    description:
      '在 DSH 里新建一个带标题的会话（受控能力）。'
      + '**只有主人明确说「开个新会话去干 X」时才能用** —— 主人没提"新建"，你就不能自己建，'
      + '更不许在 dsh_send 失败后拿它当重试手段（失败要先看原因，不是再开个会话）。'
      + 'cwd 必须是主人指定的项目/目录（DSH 侧有目录白名单，不在白名单会被拒绝）；'
      + 'title 必填，起个主人认得出来的名字。'
      + '建完返回会话 id，要派活就用 dsh_send 往里发。',
    category: 'system',
    icon: '🆕',
    requiresVision: false,
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '工作目录绝对路径（主人指定的项目目录；DSH 侧有白名单限制）。' },
        title: { type: 'string', description: '会话标题，必须起一个主人认得出的名字（如「修登录 bug」），上限 120 字。' }
      },
      required: ['cwd', 'title']
    },
    async execute(ctx, args) {
      const blocked = preflight(ctx);
      if (blocked) return blocked;
      const r = await createSession({ cwd: args?.cwd, title: args?.title });
      if (!r.ok) return ok(`没建成：${r.reason}`);
      return ok(`建好了：会话 ${r.sessionId}（标题「${r.title}」，目录 ${r.cwd}）。`
        + `要派活就 dsh_send 往 ${r.sessionId} 里发，发完记得 dsh_wait 约回访。`);
    }
  });

  log(`DSH 派活已加载（${SKILL_ID}）：12 个工具（list/read/verify/review/send/wait/artifact + approvals/approve + models/switch + create 受控）；`
    + `写类仅主人可触发（开关 ${c.enabled === true ? '开' : '关'}）`);
}

/**
 * 每轮注入的用法提示。放低优先级，避免稀释系统提示。
 *
 * 2026-11-11（§270）瘦身：原来这段 549 字 + skill.json 里的【DSH 派活的边界】
 * 312 字，两段有三处逐字级重复（不能新建会话 / 只有主人 / 派完必约回访）。
 * 能力边界那两条**已经在 dsh_send/dsh_list 的工具描述里**（schema 每轮都发），
 * 提示词段只留 schema 表达不了的东西：**跨工具的下一步动作**（send 成功→立刻 wait）
 * 和**状态语义**（「DSH 没在运行」是正常不是故障）。边界段随之删除。
 */
export function promptSections(context) {
  try {
    const c = cfg();
    if (c.enabled !== true) return [];
    // 2026-11-19 §402：只在私聊注入这段。群里连"有那么一套工具"都不提，
    // 免得模型在群里解释「我有工具但不能用」——那本身就把本机细节漏出去了。
    // 闸门在 ownerGate 里也挡着，这里是第二道（省 token + 不诱发无效调用）。
    if (!String(context?.chatKey ?? '').startsWith('private:')) return [];
    const out = [{
      id: 'dsh-bridge-usage',
      title: 'DSH 派活',
      priority: 24,
      // 这个段来自动态通道，但内容是固定使用规则，不是当轮数据 →
      // 显式 dynamic:false；真正的任务状态另有一段 dynamic:true（dsh-task-context）。
      dynamic: false,
      content:
        '【DSH 派活（仅私聊）】这套工具只在你和主人私聊时使用，群里不碰。\n'
        + 'DSH 那边的事你有十二个工具：dsh_list（有哪些会话）、dsh_send（派活）、'
        + 'dsh_wait（约回访）、dsh_read（看进展）、dsh_verify（代码只读取证）、dsh_review（独立验收）、'
        + 'dsh_artifact（读它落盘的产物文件）、'
        + 'dsh_approvals（看有哪些请求卡在等批）、dsh_approve（批或拒）、'
        + 'dsh_models（它现在能用哪些模型）、dsh_switch_model（给某个会话换模型）、'
        + 'dsh_create（主人明确要求时新建会话——不许拿来当派活失败的兜底）。\n'
        + '1) **派活必约回访**：dsh_send 成功后的下一步永远是 dsh_wait（小活 3~5 分钟，'
        + '大活 10~30 分钟），并跟主人说"跑完我告诉你"。总目标跨轮保存在任务账里；后续催办/补充不能覆盖原目标。\n'
        + '2) 到点回来固定四步：dsh_read 看进展 → **dsh_verify 取客观证据** → '
        + 'dsh_review 带 evidenceId 逐项验收 → 才能下结论。'
        + '⚠️ DSH 的「搞定了」只是自述，不算证据；dsh_verify 由代码去核 turn/end 状态、作业退出码、'
        + '产物文件是不是真落盘。判 pass 必须先有取证单且代码判定通过，否则会被自动降级。'
        + '逐项列出已完成、未完成/进行中、阻塞和下一步；只有 verdict=pass 才能报整体完成；'
        + '出错如实说；不许只说一句"我再去看看"就收尾。'
        + '它写了文件（清单在 dsh_read 结尾）而主人关心内容时，用 dsh_artifact 读回来转述/转发。\n'
        + '3) 工具说「DSH 没在运行」就是字面意思（桥接只在 DSH 开着时存在），不是坏了，'
        + '如实告诉主人"开起来我再派"。\n'
        + '4) **它半天不动先看是不是卡在审批**：DSH 要跑提权命令时会停下来等人点同意。'
        + '用 dsh_approvals 看，有就拿那条的 id 用 dsh_approve 批或拒。'
        + '这是"放行一条提权执行"，主人没明确说过同意就先问她一句，别替她决定。'
        + '现在有后台监听：它一卡审批你会自动收到带审批号的提醒，照着批就行，不用瞎猜卡住原因。\n'
        + '5) **它报 API 错/模型不可用**：先 dsh_models 看哪些还能用，再用 dsh_switch_model 把那个会话'
        + '换到能用的模型上，然后重新派活。别再回主人一句"它的 API 坏了"就完事。\n'
        + '6) **转达主人对 ask_user_question 卡片的回答**：DSH 弹出的选择题卡片（比如「确认删除」）'
        + '只有主人能在 DSH 界面上点，你批不了（ask_user_question 不走审批通道，外部应答是 owner-only）。'
        + '主人给过答案时，可以往会话 POST 一条消息转达（DSH 的收件箱机制会送到），但要写明「这是转达，不是主人手打」，'
        + '并且**别指望它立刻往下走** —— 卡片不解除，会话就卡着。最可靠的做法是直接告诉主人"在 DSH 界面上点 X"。'
    }];
    // 当轮动态段：仅在本 chat 有未结 DSH 任务时出现。任务账跨轮、跨重启持久保存，
    // 不是把一个短 task 短语存进延迟回访就了事 —— 主人追问「修到哪了」时它就在上下文里。
    const taskContext = renderDshTaskContext(context?.chatKey);
    if (taskContext) {
      out.push({
        id: 'dsh-task-context',
        title: 'DSH 未结任务',
        priority: 25,
        content: taskContext
      });
    }
    return out;
  } catch (error) {
    warn('dsh-bridge promptSections 失败', error);
    return [];
  }
}

/** 可用性：descriptor 不存在属于正常状态（DSH 没开），因此始终算可用。 */
export function available() {
  return { ok: true };
}

export const internals = { getCallerId, cfg };
