// skills/tieba-social/index.js —— 贴吧：看帖 / 回帖 / 点赞（工具层，护栏齐全）
//
// 与 B 站那套的分工完全一致：
//   读 = tieba_read / tieba_threads（拿原料，不发消息）
//   写 = tieba_comment / tieba_like（公开动作，开关 + 额度 + 演练模式 + 流水账）
//
// 为什么不用 www.tieba.baidu.com 的页面：PC 页面对非浏览器 TLS 指纹一律回
// 「贴吧 App 引导页」（实测 11183 字节、零楼层）。走的是客户端接口
// `tiebac.baidu.com` + 签名，见 lib/tieba.js 顶部说明。

import {
  hasBduss, loadBduss, saveBduss,
  normalizeTid, readThread, listThreads, readComments,
  addThreadReply, addSubReply, likePost,
  countToday, lastReplyAt, lastReplyAnyAt, MIN_INTERVAL_SEC, MIN_GAP_SEC,
  listInbox, inboxCounts,
  explainCode, explainWebCode,
  rememberThread, lookupThread,
} from './lib/tieba.js';
import { enrichBlocks } from './lib/enrich.js';
import { createTiebaMediaProvider } from './lib/thread-forward.js';
import {
  searchForums, getUserPosts, getAgreeList, getFansList,
  signForumsAction, forumFollowAction, userFollowAction,
  countTodayAccountWrites, lastAccountWriteAt, appendAccountLog, readAccountLog,
} from './lib/account.js';
import { isFollowRequiredError, isAlreadyFollowedError, countTodayAutoFollows } from './lib/auto-follow.js';

let apiRef = null;

/** 回帖流水附带的正文/帖名（给刷站日汇总写记忆用；查不到标题就只记正文）。 */
function sentMeta(tid, text) {
  const t = lookupThread(tid);
  const out = { text: String(text || '').slice(0, 120) };
  if (t?.title) out.title = t.title;
  if (t?.fname) out.fname = t.fname;
  return out;
}

// 第 5 项：贴吧链接自动响应（media.download provider）。只在 linkMediaForwardEnabled 开启时认领，
// 纯文字帖摘要受 tiebaLinkSummaryEnabled（默认关）约束。
const tiebaLinkProvider = createTiebaMediaProvider({
  log: (...a) => apiRef?.log?.(...a),
});
export const providers = {
  'media.download': (args) => tiebaLinkProvider(args, apiRef),
};

function readSettings() {
  const c = apiRef?.config() || {};
  return {
    enabled: c.enabled !== false,
    // 公开动作默认演练：先只生成不发送，主人看过内容再关
    dryRun: c.dryRun !== false,
    commentEnabled: c.commentEnabled === true,
    likeEnabled: c.likeEnabled === true,
    dailyLimit: Number.isFinite(Number(c.dailyLimit)) ? Math.max(0, Number(c.dailyLimit)) : 20,
    maxChars: Math.max(20, Math.min(1000, Number(c.maxChars) || 200)),
    // 富媒体读帖（2026-12-23）：读 = 零风险动作，默认开；预算硬卡在 enrichBlocks 里
    mediaReadEnabled: c.mediaReadEnabled !== false,
    readImageLimit: Number.isFinite(Number(c.readImageLimit)) ? Math.max(0, Number(c.readImageLimit)) : 6,
    readVoiceLimit: Number.isFinite(Number(c.readVoiceLimit)) ? Math.max(0, Number(c.readVoiceLimit)) : 3,
    readVideoEnabled: c.readVideoEnabled !== false,
    // 第 5 项：链接自动响应（视频转发默认开；纯文字摘要默认关防与模型撞话）
    linkMediaForwardEnabled: c.linkMediaForwardEnabled !== false,
    tiebaLinkSummaryEnabled: c.tiebaLinkSummaryEnabled === true,
    // 第 7 项：账号自助维护写操作（签到/关注/取关/回粉）。默认关 + dryRun 默认开双保险。
    accountWriteEnabled: c.accountWriteEnabled === true,
    accountDailyLimit: Number.isFinite(Number(c.accountDailyLimit)) ? Math.max(0, Number(c.accountDailyLimit)) : 30,
    // 回帖被「未关注/仅本吧会员」拦住时自动关注当前吧并重试一次（独立小开关，只许 follow，不开取关/签到）。
    // 出厂默认关（skill.json），线上由主人 2026-12-25 显式开启。
    autoFollowForumOnReply: c.autoFollowForumOnReply === true,
    autoFollowForumDailyMax: Number.isFinite(Number(c.autoFollowForumDailyMax)) ? Math.max(0, Number(c.autoFollowForumDailyMax)) : 5,
    bduss: String(c.bduss || '').trim(),
  };
}

function cookieOf(settings) {
  // 设置里手填优先（便于临时换号），否则用 data 目录里那份（双写+自愈）
  return settings.bduss || loadBduss();
}

const fail = (m) => ({ content: m, isError: true });

export async function setup(api) {
  apiRef = api;

  // ── tieba_threads：看某个吧的最新帖 ───────────────────────────────
  api.registerTool({
    id: 'tieba_threads',
    name: '看贴吧版块',
    description: '列出某个吧的最新/热门帖子（标题、作者、回复数、tid）。用于「这个吧最近在聊什么」，'
      + '拿到 tid 后可以用 tieba_read 看内容、tieba_comment 回帖。',
    category: 'media',
    icon: '📋',
    parameters: {
      type: 'object',
      properties: {
        fname: { type: 'string', description: '吧名，不带「吧」字，例如「奥斯卡」「地下城与勇士」' },
        page: { type: 'number', description: '页码，默认 1' },
        limit: { type: 'number', description: '取几条，默认 10，最多 30' },
        sort: { type: 'number', description: '1=回复时间（默认）2=发布时间' },
      },
      required: ['fname'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      if (!cookieOf(s)) return fail('没有贴吧登录态：先在设置里填 BDUSS');
      try {
        const r = await listThreads(args?.fname, {
          page: args?.page, rn: Math.min(30, Math.max(3, Number(args?.limit) || 10)), sort: args?.sort,
        });
        const lines = r.threads.map((t, i) => `${i + 1}. ${t.title}${t.isGood ? '（精品）' : ''}`
          + `｜${t.author || '匿名'}｜${t.replyNum} 回复｜tid=${t.tid}`);
        return { content: `【${r.forum.name}吧】第 ${args?.page || 1} 页（${r.threads.length} 条）\n${lines.join('\n')}` };
      } catch (e) {
        return fail(`看版块失败：${e.message}`);
      }
    },
  });

  // ── tieba_read：读帖 ─────────────────────────────────────────────
  api.registerTool({
    id: 'tieba_read',
    name: '看贴吧帖子',
    description: '读一个贴吧帖子的楼层（含楼中楼评论）。tid 可以直接给数字，也可以给 `https://tieba.baidu.com/p/123` 链接。'
      + '楼层里的图片（标 [图#k]）、语音（转写成文字）、小视频（抽帧+听音轨）会自动展开给你；表情会翻译成中文含义。'
      + '**要评论/点赞之前先读** —— 没看过内容就说三道四等于瞎说。',
    category: 'media',
    icon: '📖',
    parameters: {
      type: 'object',
      properties: {
        tid: { type: 'string', description: '帖子 id 或链接' },
        page: { type: 'number', description: '页码，默认 1' },
        limit: { type: 'number', description: '读几层，默认 6，最多 20' },
        comments: { type: 'boolean', description: '是否带楼中楼评论，默认 true' },
      },
      required: ['tid'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      const bduss = cookieOf(s);
      if (!bduss) return fail('没有贴吧登录态：先在设置里填 BDUSS');
      const tid = normalizeTid(args?.tid);
      if (!tid) return fail('认不出这是哪个帖子：给 tid 或 /p/<tid> 链接');
      try {
        const r = await readThread(tid, {
          page: args?.page,
          rn: Math.min(20, Math.max(1, Number(args?.limit) || 6)),
          withComments: args?.comments !== false,
        });
        // 记下标题/吧名：后面 tieba_comment / tieba_reply 的流水与刷站日汇总都要用
        try { rememberThread(r.tid || tid, { title: r.title, fname: r.forum?.name }); } catch { /* 缓存失败不影响读帖 */ }

        // 把楼层和楼中楼拍平成一个有序 blocks 列表喂给 enrichBlocks（共享全局预算和全局图号），
        // 再按原顺序装回每层 —— 这样楼中楼里的图/语音同样能被看到，且图号全场唯一不打架。
        const blocks = [];
        const layout = []; // { kind:'floor', p, textIndex } | { kind:'comments', items:[{c, textIndex}] }
        for (const p of r.posts) {
          const tag = p.floor === 1 ? '1楼（楼主）' : `${p.floor}楼`;
          const ownerLabel = `${tag} ${p.author || '匿名'}`;
          layout.push({ kind: 'floorHead', p, tag, textIndex: blocks.length });
          blocks.push({ label: ownerLabel, text: p.content, images: p.images, voices: p.voices, videos: p.videos });
          const cs = (Array.isArray(p.comments) ? p.comments : []).map((c) => {
            const idx = blocks.length;
            blocks.push({
              label: `${tag}楼中楼里 ${c.author || '匿名'} 的`,
              text: String(c.content || ''),
              images: c.images, voices: c.voices, videos: [],
            });
            return { c, textIndex: idx };
          });
          layout.push({ kind: 'comments', p, items: cs });
        }

        const enriched = await enrichBlocks(blocks, {
          mediaEnabled: s.mediaReadEnabled,
          settings: s,
          bduss,
          apiRef,
          allowVideo: true,
        });

        const head = `【${r.forum.name}吧】「${r.title}」${r.threadAuthor ? `｜楼主 ${r.threadAuthor}` : ''}｜tid=${r.tid}｜共 ${r.totalPage} 页${r.replyNum ? `｜${r.replyNum} 回复` : ''}`;
        const floorTexts = new Map();
        const commentMap = new Map();

        for (const item of layout) {
          if (item.kind === 'floorHead') {
            const p = item.p;
            floorTexts.set(item.p.pid, `· ${item.tag} ${p.author || '匿名'}（pid=${p.pid}｜赞 ${p.agree}｜楼中楼 ${p.replyNum}）\n   ${enriched.texts[item.textIndex].slice(0, 600) || '（无文字，只有图/语音）'}`);
          } else {
            const p = item.p;
            const cs = item.items;
            if (!cs.length) { commentMap.set(p.pid, ''); continue; }
            const more = (p.commentsTotal || 0) > cs.length ? `（共 ${p.commentsTotal} 条楼中楼，只列前 ${cs.length} 条）` : '';
            const lines = cs.map(({ c, textIndex }) =>
              `     └ @${c.author || '匿名'}（spid=${c.pid}）：${(enriched.texts[textIndex] || '').slice(0, 180) || '（非文字内容）'}`
            ).join('\n');
            commentMap.set(p.pid, `\n   ${more ? `${more}\n` : ''}${lines}`);
          }
        }

        const body = r.posts.map((p) => `${floorTexts.get(p.pid) || ''}${commentMap.get(p.pid) || ''}`).join('\n');
        const imgNote = enriched.imageNotes.length
          ? `\n\n【图片位置说明】共附 ${enriched.images.length} 张图，系统会在本条消息后面按顺序发给你；`
            + `正文里的 [图#k] 就是第 k 张：${enriched.imageNotes.join('；')}。`
          : '';

        const fullText = `${head}\n${body}\n`
          + `（回到某层下面当楼中楼用 tieba_reply：pid=楼层pid，spid=楼中楼id（回某条楼中楼时带）；`
          + `要在这帖新起一层用 tieba_comment；给某层点赞用 tieba_like）${imgNote}`;

        if (enriched.images.length) {
          return { content: [{ type: 'text', text: fullText }, ...enriched.images.map((u) => ({ type: 'image_url', image_url: { url: u } }))] };
        }
        return { content: fullText };
      } catch (e) {
        return fail(`读帖失败：${e.message}`);
      }
    },
  });

  // ── tieba_comment：回帖 ──────────────────────────────────────────
  api.registerTool({
    id: 'tieba_comment',
    name: '贴吧回帖',
    description: '在一个贴吧帖子下**新起一层**回复（公开可见）。要接某一层下面的讨论用 tieba_reply（楼中楼），不要用这个。'
      + '**只对刚用 tieba_read 看过的帖子用**。'
      + '写具体的话：对着帖子里某一层、某一句话回应，别说「顶」「支持」「学习了」这种没信息量的。'
      + '有每日上限、同帖 5 分钟间隔；默认演练模式（只生成不发送）。',
    category: 'media',
    icon: '💬',
    parameters: {
      type: 'object',
      properties: {
        tid: { type: 'string', description: '帖子 id 或链接' },
        text: { type: 'string', description: '回复内容，一句话，具体、有信息量' },
      },
      required: ['tid', 'text'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      if (!s.commentEnabled) return fail('「允许回帖」开关是关着的（设置里打开 commentEnabled）');
      const tid = normalizeTid(args?.tid);
      if (!tid) return fail('认不出这是哪个帖子');
      const text = String(args?.text || '').trim();
      if (!text) return fail('回复内容是空的');
      if (text.length > s.maxChars) return fail(`回复太长（${text.length} 字，上限 ${s.maxChars}）`);
      if (s.dailyLimit > 0 && countToday('reply') >= s.dailyLimit) {
        return fail(`今天回帖已到上限 ${s.dailyLimit} 条（贴吧风控，明天再来）`);
      }
      // 跨帖节奏：贴吧风控看的是账号行为频率，不看你回的是不是同一个帖子。
      // 2026-12-12 实测 8 秒连发 10 条（不同 tid）就是这道闸缺失的后果。
      const gap = Math.ceil((MIN_GAP_SEC * 1000 - (Date.now() - lastReplyAnyAt())) / 1000);
      if (lastReplyAnyAt() && gap > 0) {
        return fail(`刚在别的帖说过话，等 ${gap} 秒再来（贴吧对连发敏感，跨帖也算）`);
      }
      const last = lastReplyAt(tid);
      if (last) {
        const wait = Math.ceil((MIN_INTERVAL_SEC * 1000 - (Date.now() - last)) / 1000);
        if (wait > 0) return fail(`这个帖子 ${Math.round(MIN_INTERVAL_SEC / 60)} 分钟内回过，别连发（还要等 ${Math.ceil(wait / 60)} 分钟）`);
      }
      const bduss = cookieOf(s);
      if (s.dryRun) {
        return { content: `演练模式：本来要在 tid=${tid} 回一句「${text}」，没有真的发。要真发就在设置里关掉演练模式。` };
      }
      try {
        const r = await addThreadReply({ tid, content: text, bduss });
        // 流水账（正文/帖名也记下来，刷站日汇总要写进记忆）
        const { appendSent } = await import('./lib/tieba.js');
        appendSent({ kind: 'reply', ok: true, tid, pid: r.pid, len: text.length, ...sentMeta(tid, text) });
        return { content: `回帖成功（pid=${r.pid || '未知'}）。跟群里提一句「去回了个帖」就行，别把回复原文复述一遍。` };
      } catch (e) {
        const af = await autoFollowThenRetry(s, bduss, e, () => addThreadReply({ tid, content: text, bduss }));
        if (af) {
          const { appendSent } = await import('./lib/tieba.js');
          if (af.ok) {
            appendSent({ kind: 'reply', ok: true, tid, pid: af.r.pid, len: text.length, ...sentMeta(tid, text) });
            return { content: `回帖成功（该吧要求关注才能回，已自动关注并重试发出，pid=${af.r.pid || '未知'}）。跟群里提一句「去回了个帖」就行，别把回复原文复述一遍。` };
          }
          appendSent({ kind: 'reply', ok: false, tid, error: String(af.errorText).slice(0, 120) });
          return fail(`回帖失败：${af.errorText}`);
        }
        const { appendSent } = await import('./lib/tieba.js');
        appendSent({ kind: 'reply', ok: false, tid, error: String(e.message).slice(0, 120) });
        return fail(`回帖失败：${e.message}`);
      }
    },
  });

  // ── tieba_reply：楼中楼回复 ──────────────────────────────────────
  api.registerTool({
    id: 'tieba_reply',
    name: '贴吧楼中楼回复',
    description: '回复某个楼层下面的讨论（楼中楼），而不是在帖子里新起一层。**只在真的接得上话时用**：'
      + 'pid 是要回到哪一层（tieba_read 返回里有），spid 是那一层里要接话的那条楼中楼（回整层就不填）。'
      + '内容要接得上对方那句具体的话，别说「同意」「说得好」；会带上「回复 @某某 :」前缀，正文里不用再写。'
      + '与 tieba_comment 共用每日额度与同帖 5 分钟间隔；默认演练模式（只生成不发送）。',
    category: 'media',
    icon: '↩️',
    parameters: {
      type: 'object',
      properties: {
        tid: { type: 'string', description: '帖子 id 或链接' },
        pid: { type: 'string', description: '要回到哪一层（楼层 pid，tieba_read 返回里有）' },
        spid: { type: 'string', description: '可选：那一层里具体要接话的那条楼中楼 id（spid）' },
        replyTo: { type: 'string', description: '可选：被回复者的昵称，会自动加「回复 @某某 :」前缀' },
        text: { type: 'string', description: '回复内容，一句话，接上对方那句具体的话' },
      },
      required: ['tid', 'pid', 'text'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      if (!s.commentEnabled) return fail('「允许回帖」开关是关着的（设置里打开 commentEnabled）');
      const tid = normalizeTid(args?.tid);
      if (!tid) return fail('认不出这是哪个帖子');
      const pid = String(args?.pid || '').trim();
      if (!/^\d{3,}$/.test(pid)) return fail('缺楼层 pid（tieba_read 返回里形如 pid=152656206456）');
      const spid = String(args?.spid || '').trim();
      const text = String(args?.text || '').trim();
      if (!text) return fail('回复内容是空的');
      if (text.length > s.maxChars) return fail(`回复太长（${text.length} 字，上限 ${s.maxChars}）`);
      if (s.dailyLimit > 0 && countToday('reply') >= s.dailyLimit) {
        return fail(`今天回帖（含楼中楼）已到上限 ${s.dailyLimit} 条（贴吧风控，明天再来）`);
      }
      const gap = Math.ceil((MIN_GAP_SEC * 1000 - (Date.now() - lastReplyAnyAt())) / 1000);
      if (lastReplyAnyAt() && gap > 0) {
        return fail(`刚在别的帖说过话，等 ${gap} 秒再来（贴吧对连发敏感，跨帖也算）`);
      }
      const last = lastReplyAt(tid);
      if (last) {
        const wait = Math.ceil((MIN_INTERVAL_SEC * 1000 - (Date.now() - last)) / 1000);
        if (wait > 0) return fail(`这个帖子 ${Math.round(MIN_INTERVAL_SEC / 60)} 分钟内回过，别连发（还要等 ${Math.ceil(wait / 60)} 分钟）`);
      }
      const bduss = cookieOf(s);
      const full = args?.replyTo ? `回复 @${String(args.replyTo).trim()} : ${text}` : text;
      if (s.dryRun) {
        return {
          content: `演练模式：本来要在 tid=${tid} 的 pid=${pid} 那层下发楼中楼「${full}」`
            + `${spid && spid !== '0' ? `（接 spid=${spid}）` : ''}，没有真的发。要真发就在设置里关掉演练模式。`,
        };
      }
      try {
        const r = await addSubReply({ tid, pid, spid, replyTo: args?.replyTo, content: text, bduss });
        const { appendSent } = await import('./lib/tieba.js');
        appendSent({ kind: 'reply', sub: true, ok: true, tid, pid: r.pid, quote: pid, spid: spid || '', len: full.length, ...sentMeta(tid, full) });
        return { content: `楼中楼回复成功（pid=${r.pid || '未知'}，挂在 pid=${pid} 那层下）。跟群里提一句就行，别把原文复述一遍。` };
      } catch (e) {
        const af = await autoFollowThenRetry(s, bduss, e, () => addSubReply({ tid, pid, spid, replyTo: args?.replyTo, content: text, bduss }));
        if (af) {
          const { appendSent } = await import('./lib/tieba.js');
          if (af.ok) {
            appendSent({ kind: 'reply', sub: true, ok: true, tid, pid: af.r.pid, quote: pid, spid: spid || '', len: full.length, ...sentMeta(tid, full) });
            return { content: `楼中楼回复成功（该吧要求关注才能回，已自动关注并重试发出，pid=${af.r.pid || '未知'}）。跟群里提一句就行，别把原文复述一遍。` };
          }
          appendSent({ kind: 'reply', sub: true, ok: false, tid, quote: pid, spid: spid || '', error: String(af.errorText).slice(0, 120) });
          return fail(`楼中楼回复失败：${af.errorText}`);
        }
        const { appendSent } = await import('./lib/tieba.js');
        appendSent({ kind: 'reply', sub: true, ok: false, tid, quote: pid, spid: spid || '', error: String(e.message).slice(0, 120) });
        return fail(`楼中楼回复失败：${e.message}`);
      }
    },
  });

  // ── tieba_like：给楼层点赞 ───────────────────────────────────────
  api.registerTool({
    id: 'tieba_like',
    name: '贴吧楼层点赞',
    description: '给某个帖子里的某一层点赞（pid 从 tieba_read 的返回里拿）。同一层点过一次就别再点。',
    category: 'media',
    icon: '👍',
    parameters: {
      type: 'object',
      properties: {
        tid: { type: 'string', description: '帖子 id 或链接' },
        pid: { type: 'string', description: '楼层的 pid（tieba_read 返回里有）' },
      },
      required: ['tid', 'pid'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      if (!s.likeEnabled) return fail('「允许点赞」开关是关着的（设置里打开 likeEnabled）');
      const tid = normalizeTid(args?.tid);
      const pid = String(args?.pid || '').trim();
      if (!tid || !pid) return fail('缺 tid 或 pid');
      const bduss = cookieOf(s);
      if (s.dryRun) return { content: `演练模式：本来要给 tid=${tid} 的 pid=${pid} 点赞，没有真点。` };
      try {
        await likePost({ tid, pid, bduss });
        const { appendSent } = await import('./lib/tieba.js');
        appendSent({ kind: 'like', ok: true, tid, pid });
        return { content: '点了个赞。' };
      } catch (e) {
        const { appendSent } = await import('./lib/tieba.js');
        appendSent({ kind: 'like', ok: false, tid, pid, error: String(e.message).slice(0, 120) });
        return fail(`点赞失败：${e.message}`);
      }
    },
  });

  // ── tieba_search_forum：搜吧（第 7 项）─────────────────────────────
  api.registerTool({
    id: 'tieba_search_forum',
    name: '贴吧搜吧',
    description: '按关键词搜贴吧（吧名、fid、关注人数、帖子数、简介）。想去一个没去过的地方、或准备签到/关注某个吧之前，先用这个确认准确的吧名。',
    category: 'query',
    icon: '🔍',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（吧名或题材，例如「原神」「游戏」）' },
        limit: { type: 'number', description: '最多返回几个吧，默认 8，最大 30' },
      },
      required: ['query'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      const q = String(args?.query || '').trim();
      if (!q) return fail('缺搜索关键词 query');
      const limit = Math.min(30, Math.max(1, Number(args?.limit) || 8));
      try {
        const list = await searchForums(q, { limit, bduss: cookieOf(s) });
        if (!list.length) return { content: `搜「${q}」没有找到相关贴吧。` };
        const lines = list.map((f, i) =>
          `${i + 1}. ${f.nameShow || f.name}（吧名参数填：${f.name}，fid=${f.fid}）${f.isExact ? '【精确匹配】' : ''}\n`
          + `   关注 ${f.membersLabel}｜帖子 ${f.postsLabel}${f.slogan ? `｜简介：${f.slogan}` : ''}`);
        return { content: `搜「${q}」找到 ${list.length} 个吧：\n` + lines.join('\n') + '\n→ 看某吧最新帖用 tieba_threads(fname=上面的吧名)。' };
      } catch (e) {
        return fail(`搜吧失败：${e.message}`);
      }
    },
  });

  // ── tieba_my_posts：查我的历史发帖/回复（第 7 项）────────────────────
  api.registerTool({
    id: 'tieba_my_posts',
    name: '我的贴吧发帖记录',
    description: '查自己在贴吧历史发过哪些主题帖、回复过哪些楼层（含吧名、标题、帖子 tid、时间和原文摘要）。'
      + '用来回顾自己说过什么，或者回帖前确认「我是不是已经回过这个帖了」，避免重复水帖。',
    category: 'query',
    icon: '🗂',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['all', 'thread', 'reply'], description: 'all=全部（默认）；thread=只看我发的主题帖；reply=只看我的回复' },
        page: { type: 'number', description: '页码，默认 1（每页约 30 条）' },
        limit: { type: 'number', description: '最多展示几条，默认 15，最大 30' },
      },
      required: [],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      const ck = cookieOf(s);
      if (!ck) return fail('没有贴吧登录态：先在设置里填 BDUSS');
      const filter = ['all', 'thread', 'reply'].includes(String(args?.filter)) ? String(args.filter) : 'all';
      const page = Math.max(1, Number(args?.page) || 1);
      const limit = Math.min(30, Math.max(1, Number(args?.limit) || 15));
      try {
        const r = await getUserPosts({ uid: args?.uid ? Number(args.uid) : undefined, page, limit, filter, bduss: ck });
        const label = filter === 'thread' ? '主题帖' : (filter === 'reply' ? '回复' : '发帖与回复');
        if (!r.items.length) return { content: `第 ${page} 页没有找到相关${label}记录（也可能这一页全是另一类，试试 filter="all"）。` };
        const lines = r.items.map((x, i) => {
          const when = x.createTimeMs ? new Date(x.createTimeMs).toLocaleString('zh-CN', { hour12: false }) : '';
          const kindTag = x.isReply ? '回复' : '主题';
          return `${i + 1}. [${kindTag}] ${x.forumName ? x.forumName + '吧' : '未知吧'} · 《${x.title || '（无标题）'}》${when ? ` · ${when}` : ''}\n`
            + `   我说：${(x.text || '（无文字/纯图）').slice(0, 100)}${x.replyTo ? `（回复对象标识：${x.replyTo}）` : ''}\n`
            + `   → tid=${x.tid}，postId=${x.postId || '无'}`;
        });
        return { content: `我的贴吧${label}（uid=${r.uid}，第 ${page} 页，展示 ${r.items.length} 条）：\n` + lines.join('\n') };
      } catch (e) {
        return fail(`读取历史发帖失败：${e.message}`);
      }
    },
  });

  // ── 账号自助维护写操作护栏（第 7 项）────────────────────────────────
  // 严格顺序：① enabled → ② accountWriteEnabled（默认 false）→ ③ 本地参数与 confirm 校验（0 请求）
  //          → ④ dryRun 硬短路（0 网络、不记流水）→ ⑤ BDUSS + 日额度 + 最小间隔 → ⑥ 真调用 → ⑦ 记独立流水
  const ACCOUNT_WRITE_MIN_GAP_MS = 5000;
  function accountWritePrecheck(s, ck) {
    if (!ck) return { error: '没有贴吧登录态：先在设置里填 BDUSS' };
    if (s.accountDailyLimit > 0) {
      const used = countTodayAccountWrites();
      if (used >= s.accountDailyLimit) return { error: `今天账号自助写操作已达上限（${used}/${s.accountDailyLimit}），明天再来，防贴吧风控。` };
    }
    const last = lastAccountWriteAt();
    if (last && Date.now() - last < ACCOUNT_WRITE_MIN_GAP_MS) {
      return { error: `距离上次账号写操作还不到 ${ACCOUNT_WRITE_MIN_GAP_MS / 1000} 秒，歇一下再操作。` };
    }
    return null;
  }

  /**
   * 回帖撞「未关注/仅本吧会员」门槛时：自动关注该帖所属吧一次并重试回复一次。
   * 不适用时返回 null（调用方走原失败分支）。
   * 护栏：只 follow 从不 unfollow；日自动关注上限（默认 5 个）；沿用 5 秒账号写最小间隔（短暂间隔自动等待）；
   * 账号每日写总上限（accountDailyLimit，默认 30）照旧拦截；全程写 account-actions.json 流水。
   */
  async function autoFollowThenRetry(s, ck, err, retryFn) {
    if (!s.autoFollowForumOnReply || !isFollowRequiredError(err)) return null;
    const f = err?.forum || {};
    const forumName = String(f.name || '').trim();
    const forumFid = String(f.fid || '').trim();
    if (!forumName && !forumFid) return { ok: false, errorText: `${err.message}（自动关注取消：拿不到所属吧）` };
    if (s.autoFollowForumDailyMax > 0 && countTodayAutoFollows(readAccountLog()) >= s.autoFollowForumDailyMax) {
      return { ok: false, errorText: `${err.message}（今日自动关注吧已达上限 ${s.autoFollowForumDailyMax}，不再自动关注）` };
    }
    if (!ck) return { ok: false, errorText: `${err.message}（无登录态，无法自动关注）` };
    let pre = accountWritePrecheck(s, ck);
    if (pre && /不到\s*\d+\s*秒/.test(pre.error)) {
      await new Promise((r) => setTimeout(r, 5500));
      pre = accountWritePrecheck(s, ck);
    }
    if (pre) return { ok: false, errorText: `${err.message}（自动关注被频控护栏拦下：${pre.error}）` };

    let note = '';
    try {
      const fr = await forumFollowAction({ action: 'follow', fname: forumName, fid: forumFid, bduss: ck, dryRun: false });
      appendAccountLog({ kind: 'forum_follow', target: fr.fname || forumName || forumFid, ok: true, auto: true });
      note = `已自动关注「${fr.fname || forumName}」吧`;
    } catch (fe) {
      if (isAlreadyFollowedError(fe)) {
        appendAccountLog({ kind: 'forum_follow', target: forumName || forumFid, ok: true, auto: true, note: 'already-followed' });
        note = `该吧「${forumName || forumFid}」本就已关注`;
      } else {
        appendAccountLog({ kind: 'forum_follow', target: forumName || forumFid, ok: false, auto: true, error: String(fe.message).slice(0, 120) });
        return { ok: false, errorText: `${err.message}（尝试自动关注该吧也失败：${fe.message}）` };
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const r = await retryFn();
      return { ok: true, r, note };
    } catch (e2) {
      return { ok: false, errorText: `${note}，但重试回复仍被拒（可能是等级限制/账号风控，不是关注问题）：${e2.message}` };
    }
  }

  // ── tieba_sign：签到（第 7 项写操作）─────────────────────────────────
  api.registerTool({
    id: 'tieba_sign',
    name: '贴吧签到',
    description: '给指定的一个或多个贴吧签到（最多一次 10 个吧，吧名不带「吧」字也行）。'
      + '受 accountWriteEnabled（默认关）与演练模式 dryRun（默认开）双重约束；两个都满足才会真签。',
    category: 'write',
    icon: '📅',
    parameters: {
      type: 'object',
      properties: {
        fname: { type: 'string', description: '单个吧名，例如「奥斯卡」' },
        fnames: { type: 'array', items: { type: 'string' }, description: '多个吧名数组（最多 10 个）；与 fname 二选一或一起传' },
      },
      required: [],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      if (!s.accountWriteEnabled) return fail('账号自助写操作开关 accountWriteEnabled 是关着的（设置里打开后签到才会执行；默认关是防误操作）');
      const rawList = [...(Array.isArray(args?.fnames) ? args.fnames : []), ...(args?.fname ? [args.fname] : [])];
      const fnames = [...new Set(rawList.map((x) => String(x || '').trim()).filter(Boolean))];
      if (!fnames.length) return fail('请给 fname 或 fnames（至少一个吧名）');
      if (fnames.length > 10) return fail(`一次最多签 10 个吧，你给了 ${fnames.length} 个，分批来`);
      if (s.dryRun) return { content: `演练模式：本来要给这 ${fnames.length} 个吧签到（${fnames.join('、')}），没有发出任何网络请求。` };
      const ck = cookieOf(s);
      const pre = accountWritePrecheck(s, ck);
      if (pre) return fail(pre.error);
      try {
        const r = await signForumsAction({ fnames, bduss: ck, dryRun: false });
        for (const item of r.results) {
          appendAccountLog({ kind: 'sign', target: item.fname, ok: item.ok, error: item.error || '' });
        }
        const okList = r.results.filter((x) => x.ok).map((x) => x.fname);
        const badList = r.results.filter((x) => !x.ok).map((x) => `${x.fname}（${x.error}）`);
        const lines = [];
        lines.push(okList.length ? `签到成功 ${okList.length} 个：${okList.join('、')}` : '这次没有签到成功的吧。');
        if (badList.length) lines.push(`未成功 ${badList.length} 个：${badList.join('；')}（注：已签过或接口返回的业务提示也在这里）`);
        if (r.stoppedEarly) lines.push('遇到贴吧「操作太频繁」风控信号，已提前停止后面的签到，不要立刻重试。');
        return { content: lines.join('\n'), isError: !r.ok && !r.stoppedEarly };
      } catch (e) {
        appendAccountLog({ kind: 'sign', target: fnames.join(','), ok: false, error: String(e.message).slice(0, 120) });
        return fail(`签到异常：${e.message}`);
      }
    },
  });

  // ── tieba_forum_follow：关注 / 取关吧（第 7 项写操作）──────────────────
  api.registerTool({
    id: 'tieba_forum_follow',
    name: '关注或取关贴吧',
    description: '关注一个贴吧，或取消关注。关注传 action="follow"；取关是减少已有关注，必须同时传 confirm=true 才会执行（仍受 accountWriteEnabled 与演练模式约束）。',
    category: 'write',
    icon: '⭐',
    parameters: {
      type: 'object',
      properties: {
        fname: { type: 'string', description: '吧名，例如「原神」' },
        action: { type: 'string', enum: ['follow', 'unfollow'], description: 'follow=关注（默认）；unfollow=取消关注' },
        confirm: { type: 'boolean', description: '取关（unfollow）时必须显式传 true 确认' },
      },
      required: ['fname'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      if (!s.accountWriteEnabled) return fail('账号自助写操作开关 accountWriteEnabled 是关着的（设置里打开才会真执行）');
      const fname = String(args?.fname || '').trim();
      if (!fname) return fail('缺吧名 fname');
      const action = args?.action === 'unfollow' ? 'unfollow' : 'follow';
      if (action === 'unfollow' && args?.confirm !== true) {
        return fail(`取关「${fname}吧」需要显式确认：确认要取关请带 confirm=true 重新调用（本次没有执行任何操作）。`);
      }
      if (s.dryRun) {
        return { content: `演练模式：本来要${action === 'follow' ? '关注' : '取消关注'}贴吧「${fname}」，没有发出任何网络请求。` };
      }
      const ck = cookieOf(s);
      const pre = accountWritePrecheck(s, ck);
      if (pre) return fail(pre.error);
      try {
        const r = await forumFollowAction({ action, fname, bduss: ck, dryRun: false });
        appendAccountLog({ kind: 'forum_' + action, target: r.fname || fname, ok: true });
        return { content: `已${action === 'follow' ? '关注' : '取消关注'}贴吧「${r.fname || fname}」（fid=${r.fid}）。` };
      } catch (e) {
        appendAccountLog({ kind: 'forum_' + action, target: fname, ok: false, error: String(e.message).slice(0, 120) });
        return fail(`${action === 'follow' ? '关注' : '取关'}吧失败：${e.message}`);
      }
    },
  });

  // ── tieba_follow_user：关注 / 回粉 / 取关用户（第 7 项写操作）────────────
  api.registerTool({
    id: 'tieba_follow_user',
    name: '关注或取关贴吧用户',
    description: '关注或回粉一个贴吧用户（例如「谁赞了我 / 谁关注了我」里的人）。必须传 ta 的 portrait（头像 id，收件箱结果里已给出），不能只传 uid。'
      + '取关必须带 confirm=true；整体受 accountWriteEnabled 与演练模式约束。',
    category: 'write',
    icon: '🤝',
    parameters: {
      type: 'object',
      properties: {
        portrait: { type: 'string', description: '对方头像 id（portrait），从 tieba_inbox(kind="agree"/"fans") 结果里原样复制' },
        action: { type: 'string', enum: ['follow', 'unfollow'], description: 'follow=关注/回粉（默认）；unfollow=取消关注' },
        confirm: { type: 'boolean', description: '取关（unfollow）时必须显式传 true 确认' },
      },
      required: ['portrait'],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      if (!s.accountWriteEnabled) return fail('账号自助写操作开关 accountWriteEnabled 是关着的（设置里打开才会真执行）');
      const portrait = String(args?.portrait || '').trim();
      if (!portrait) return fail('缺 portrait（贴吧头像 id）');
      const action = args?.action === 'unfollow' ? 'unfollow' : 'follow';
      if (action === 'unfollow' && args?.confirm !== true) {
        return fail(`取关用户 ${portrait} 需要显式确认：确认请带 confirm=true 重新调用（本次未执行）。`);
      }
      if (s.dryRun) {
        return { content: `演练模式：本来要${action === 'follow' ? '关注/回粉' : '取消关注'}用户（portrait=${portrait}），没有发出任何网络请求。` };
      }
      const ck = cookieOf(s);
      const pre = accountWritePrecheck(s, ck);
      if (pre) return fail(pre.error);
      try {
        const r = await userFollowAction({ action, portrait, bduss: ck, dryRun: false });
        appendAccountLog({ kind: 'user_' + action, target: r.portrait, ok: true });
        return { content: `已${action === 'follow' ? '关注/回粉' : '取消关注'}用户（portrait=${r.portrait}）。` };
      } catch (e) {
        appendAccountLog({ kind: 'user_' + action, target: portrait, ok: false, error: String(e.message).slice(0, 120) });
        return fail(`${action === 'follow' ? '关注' : '取关'}用户失败：${e.message}`);
      }
    },
  });

  // ── tieba_inbox：谁回复了我 / 谁 @ 了我 / 谁赞了我 / 谁关注了我 ─────────
  //
  // 2026-12-23 新增。此前贴吧是**纯单向**：能去别人帖子里回话，但别人回它了
  // 它不知道，只能靠下一轮恰好又刷到同一个帖子顺带看到（不保证）。
  //
  // 回答里必须交代清楚一件事：**通知里的两条 id 都是楼中楼 id，不是楼层 pid**。
  // 实测（tid=11321300371）：通知给的是 154284563915 / 154284436147 两条楼中楼，
  // 而它们所属的楼层是 154282532649 —— 拿通知里的 id 当 pid 传给 tieba_reply 会失败。
  // 所以工具这里直接告诉模型"先 tieba_read 定位楼层"，而不是让它自己试错。
  api.registerTool({
    id: 'tieba_inbox',
    name: '贴吧收件箱',
    description: '看贴吧互动动态：**谁回复了我 / 谁 @ 了我 / 谁赞了我 / 谁关注了我**。想跟人接着聊、或想知道有没有人理你时先看这里。'
      + 'kind：reply=回复我的（默认）、at=@我的、both=回复+@、agree=谁赞了我、fans=谁关注了我（粉丝列表+是否已回粉）、all=四类全看。'
      + '**要回某条，必须先用 tieba_read 读那个帖子**（tid 有给），在楼层里找到包含 `postId` 的那一层，'
      + '拿那一层的 pid 去 tieba_reply —— 通知里的 postId 是楼中楼 id，不能直接当楼层 pid 用。'
      + '回粉用 tieba_follow_user（portrait 参数下面给了），受 accountWriteEnabled 和演练模式约束。',
    category: 'query',
    icon: '📥',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['reply', 'at', 'both', 'agree', 'fans', 'all'],
          description: 'reply=回复我的（默认）；at=@我的；both=两者都要；agree=谁赞了我；fans=粉丝列表；all=全部四类',
        },
        limit: { type: 'number', description: '每种最多看几条，默认 8，最大 30' },
      },
      required: [],
    },
    async execute(_ctx, args) {
      const s = readSettings();
      if (!s.enabled) return fail('「贴吧互动」是关着的（设置里打开）');
      const ck = cookieOf(s);
      if (!ck) return fail('没有贴吧登录态：先在设置里填 BDUSS（data/tieba-social/bduss.json）');
      const kind = ['reply', 'at', 'both', 'agree', 'fans', 'all'].includes(String(args?.kind)) ? String(args.kind) : 'reply';
      const limit = Math.min(30, Math.max(1, Number(args?.limit) || 8));

      // agree / fans / all 单独走轻量读取（返回纯文本，不带图片展开，避免粉丝列表触发多余媒体下载）
      if (kind === 'agree' || kind === 'fans' || kind === 'all') {
        const parts = [];
        let counts = null;
        try { counts = await inboxCounts({ bduss: ck }); } catch { /* ignore */ }
        const wantReply = kind === 'all';
        const wantAt = kind === 'all';
        // all 模式下仍把回复和 @ 简版一并带上（用纯文本，不重复拉富媒体图）
        if (wantReply || wantAt) {
          for (const k of (wantReply ? ['reply'] : []).concat(wantAt ? ['at'] : [])) {
            try {
              const r = await listInbox(k, { pn: 1, rn: Math.min(limit, 10), bduss: ck });
              const lines = (r.items || []).slice(0, Math.min(limit, 10)).map((x, i) =>
                `${i + 1}. ${x.from} 在「${x.forum} · ${String(x.title).slice(0, 25)}」：${String(x.text || '').slice(0, 100)}\n   → tid=${x.tid}（tieba_read 后用 tieba_reply）`);
              parts.push(`【${k === 'reply' ? '回复我的' : '@我的'}】${r.items.length} 条：\n${lines.join('\n') || '（无）'}`);
            } catch (e) { parts.push(`读取${k}失败：${e.message}`); }
          }
        }
        if (kind === 'agree' || kind === 'all') {
          try {
            const r = await getAgreeList({ pn: 1, limit, bduss: ck });
            const lines = r.items.map((x, i) => {
              const when = x.timeMs ? new Date(x.timeMs).toLocaleString('zh-CN', { hour12: false }) : '';
              return `${i + 1}. ${x.fromName}（uid=${x.fromUid}${x.portrait ? `，portrait=${x.portrait}` : ''}）赞了 ${x.likedAuthor ? x.likedAuthor + ' 的' : ''}内容`
                + `${when ? `（${when}）` : ''}\n   吧/帖：${x.forumName} · 《${x.threadTitle || '（无标题）'}》｜tid=${x.tid}｜postId=${x.postId}`
                + (x.likedText ? `\n   被赞的话：「${x.likedText}」` : '');
            });
            const note = '\n→ 想回应谁：先 tieba_read <tid> 读帖再决定回不回复（走 tieba_reply 既有护栏，别群发客套话）；想回粉用 ta 的 portrait 调 tieba_follow_user（需开 accountWriteEnabled）。';
            parts.push(`【谁赞了我】最近 ${r.items.length} 条${r.hasMore ? '（还有更多）' : ''}：\n${lines.join('\n\n') || '没有赞的记录。'}${r.items.length ? note : ''}`);
          } catch (e) { parts.push(`【谁赞了我】读取失败：${e.message}`); }
        }
        if (kind === 'fans' || kind === 'all') {
          try {
            const r = await getFansList({ page: 1, bduss: ck });
            const lines = r.items.slice(0, limit).map((u, i) => {
              const state = u.isFriend ? '已互相关注' : (u.followedByMe ? '已关注（未互关？以 has_concerned 为准）' : '尚未回粉');
              return `${i + 1}. ${u.name}（uid=${u.uid}${u.portrait ? `，portrait=${u.portrait}` : ''}）· ${state}`;
            });
            parts.push(`【谁关注了我（粉丝列表）】未读粉丝数 ${counts ? counts.fans : '未知'}｜本页共 ${r.items.length} 人，展示前 ${Math.min(limit, r.items.length)} 人：\n${lines.join('\n') || '暂无粉丝记录。'}`
              + (r.items.length ? '\n→ 回粉用对应行的 portrait 调 tieba_follow_user（action="follow"，受 accountWriteEnabled 和演练模式约束）。' : ''));
          } catch (e) { parts.push(`【谁关注了我】读取失败：${e.message}`); }
        }
        const head = counts
          ? `未读数：回复 ${counts.replyme} · @ ${counts.atme} · 赞 ${counts.agree} · 粉丝 ${counts.fans}（未读数清零不代表历史上没有记录，列表照读）\n\n`
          : '';
        return { content: head + parts.join('\n\n') };
      }

      const wantReply = kind === 'reply' || kind === 'both';
      const wantAt = kind === 'at' || kind === 'both';
      const parts = [];
      let counts = null;
      try { counts = await inboxCounts({ bduss: ck }); } catch { /* 计数拿不到不影响列表 */ }

      const fmt = (x, i, enrichedText) => {
        const when = x.time ? new Date(x.time).toLocaleString('zh-CN', { hour12: false }) : '';
        const head = `${i + 1}. ${x.from} 在「${x.forum} · ${String(x.title).slice(0, 30)}」${when ? ` ${when}` : ''}${x.unread ? ' · 未读' : ''}`;
        const said = `   ta说：${enrichedText || x.text || '（无文字内容）'}`.slice(0, 420);
        const ctx = Array.isArray(x.contextLines) && x.contextLines.length
          ? `\n   上下文（前情→被引的话）：${x.contextLines.map((s) => `「${String(s).slice(0, 80)}」`).join(' ← ')}`
          : (x.quote ? `\n   引用的原话：${x.quote}` : '');
        const next = `\n   → 要回他：tieba_read ${x.tid} 找到含 postId=${x.postId} 的那一层，再用 tieba_reply（pid=那一层的 pid，spid=${x.postId}）`;
        return head + '\n' + said + ctx + next;
      };

      // 先拉全各列表再统一 enrich 一次 —— 否则「回复我的」和「@我的」各自从图#1 编号会撞号。
      const groups = [];
      for (const k of (wantReply ? ['reply'] : []).concat(wantAt ? ['at'] : [])) {
        try {
          const r = await listInbox(k, { pn: 1, rn: limit, bduss: ck });
          groups.push({ k, items: (r.items || []).slice(0, limit), hasMore: r.hasMore, err: '' });
        } catch (e) {
          groups.push({ k, items: [], hasMore: false, err: e.message });
        }
      }
      const flatBlocks = [];
      const blockIdxOf = new Map(); // x -> flatBlocks 下标（不往接口返回对象上挂临时属性）
      for (const g of groups) {
        for (const x of g.items) {
          blockIdxOf.set(x, flatBlocks.length);
          flatBlocks.push({
            label: `收件箱里 ${x.from} 发给你的`,
            text: x.text,
            images: x.images,
            voices: x.voices,
            videos: [],
          });
        }
      }
      // 收件箱只展开 ta 说的图和语音；视频不在这里下载（留给 tieba_read 单独展开）
      const enriched = await enrichBlocks(flatBlocks, {
        mediaEnabled: s.mediaReadEnabled,
        settings: { ...s, readImageLimit: Math.min(s.readImageLimit, 4), readVoiceLimit: Math.min(s.readVoiceLimit, 2) },
        bduss: ck,
        apiRef,
        allowVideo: false,
      });
      for (const g of groups) {
        const title = g.k === 'reply' ? '回复我的' : '@我的';
        if (g.err) { parts.push(`${title}：读取失败 —— ${g.err}`); continue; }
        if (!g.items.length) { parts.push(`${title}：没有记录。`); continue; }
        const shown = g.items.map((x, i) => fmt(x, i, enriched.texts[blockIdxOf.get(x)])).join('\n\n');
        parts.push(`【${title}】${g.items.length} 条${g.hasMore ? '（还有更多）' : ''}：\n${shown}`);
      }

      const head = counts
        ? `未读：回复 ${counts.replyme} · @ ${counts.atme} · 赞 ${counts.agree}（未读数，读过了就是 0，不代表没人理过）\n\n`
        : '';
      const body = head + parts.join('\n\n');
      if (enriched.images.length) {
        const imgNote = `\n\n【图片位置说明】附 ${enriched.images.length} 张图，按系统随后发图的顺序编号：[图#k] 即第 k 张（${enriched.imageNotes.join('；')}）。`;
        return { content: [{ type: 'text', text: body + imgNote }, ...enriched.images.map((u) => ({ type: 'image_url', image_url: { url: u } }))] };
      }
      return { content: body };
    },
  });

  // ── tieba_status：登录态与额度 ───────────────────────────────────
  api.registerTool({
    id: 'tieba_status',
    name: '贴吧互动状态',
    description: '看贴吧互动的开关、登录态有没有、今天回了几个帖、演练模式开没开。',
    category: 'query',
    icon: '📊',
    parameters: { type: 'object', properties: {} },
    async execute(_ctx) {
      const s = readSettings();
      const ck = cookieOf(s);
      return {
        content:
          `开关：${s.enabled ? '开' : '关'}｜允许回帖：${s.commentEnabled ? '开' : '关'}｜允许点赞：${s.likeEnabled ? '开' : '关'}｜演练模式：${s.dryRun ? '开（不真发）' : '关'}\n`
          + `登录态：${ck ? `有 BDUSS（${ck.length} 字节）` : '没有（先在设置里填 BDUSS）'}\n`
          + `今日回帖：${countToday('reply')}/${s.dailyLimit > 0 ? s.dailyLimit : '不限'}｜今日点赞：${countToday('like')}\n`
          + `同帖间隔：${Math.round(MIN_INTERVAL_SEC / 60)} 分钟｜跨帖间隔：${MIN_GAP_SEC} 秒｜单条上限：${s.maxChars} 字\n`
          + `富媒体读帖：${s.mediaReadEnabled ? `开（图≤${s.readImageLimit} / 语音≤${s.readVoiceLimit} / 视频${s.readVideoEnabled ? '≤1' : '关'}）` : '关（纯文字）'}\n`
          + `链接自动下视频发群：${s.linkMediaForwardEnabled ? '开' : '关'}｜纯文字帖自动回摘要：${s.tiebaLinkSummaryEnabled ? '开' : '关'}\n`
          + `账号自助写操作（签到/关注/回粉）：${s.accountWriteEnabled ? '开' : '关（accountWriteEnabled=false）'}｜今日账号写：${countTodayAccountWrites()}/${s.accountDailyLimit || '不限'}（受演练模式约束：${s.dryRun ? '当前演练' : '当前真跑'}）`,
      };
    },
  });

  apiRef.log?.('[tieba-social] 已注册 12 个工具（threads / read / comment / reply / like / search_forum / my_posts / sign / forum_follow / follow_user / inbox / status）+ media.download provider');
}

// 供外部写入凭据（后台/脚本用）：把 BDUSS 落盘（双写）
export { saveBduss, hasBduss, explainCode, explainWebCode };
