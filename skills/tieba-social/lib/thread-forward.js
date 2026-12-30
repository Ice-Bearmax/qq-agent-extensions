// skills/tieba-social/lib/thread-forward.js —— 群友甩贴吧链接自动响应（第 5 项贴吧侧）
//
// 两种行为，分开开关：
//   1. 链接视频转发（linkMediaForwardEnabled，默认开）：读首页楼层，找第一个楼层小视频 mp4 直链下载发 QQ。
//   2. 纯文字帖确定性读帖摘要（tiebaLinkSummaryEnabled，默认关）：
//      群聊里大家讨论同一个帖常会反复贴链接，每次都自动贴摘要会和主模型回复撞车刷屏，所以默认关，按需开启。
//
// 发送铁律同 bili-watch：只走 ctx.sender（带 origin:'model'），检查 blocked / message_id / sent 数量，绝不直接调 onebot。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  enqueueMediaDownload, acquireMediaSlot, downloadUrlToFile, isMp4File, toLocalFileUrl,
} from '../../../src/media-links.js';
import { normalizeTid, readThread, loadBduss } from './tieba.js';

/** 从链接里提取贴吧 tid（只认贴吧域名或带 /p/ 的明确贴吧链接，避免误吞群友其它网站的 /p/xxx）。 */
export function extractTiebaTidFromUrl(raw) {
  const s = String(raw || '').trim();
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    const host = u.hostname.toLowerCase();
    if (host !== 'tieba.baidu.com' && !host.endsWith('.tieba.baidu.com') && host !== 'tieba.com' && !host.endsWith('.tieba.com')) {
      return '';
    }
    const m = u.pathname.match(/\/p\/(\d{5,})/);
    if (m) return m[1];
    if (u.pathname.startsWith('/p/')) {
      const tid = normalizeTid(u.pathname);
      return tid || '';
    }
    return '';
  } catch {
    return '';
  }
}

/** 纯函数：把 readThread 结果压成一段 ≤380 字的群聊摘要（不含链接，链接由调用方拼）。 */
export function formatThreadSummary(r, maxChars = 380) {
  const posts = Array.isArray(r?.posts) ? r.posts : [];
  const forumName = r?.forum?.name ? `${r.forum.name}吧` : '贴吧';
  const head = `【${forumName}】《${String(r?.title || '（无标题）').slice(0, 50)}》（楼主 ${r?.threadAuthor || posts[0]?.author || '匿名'}，${Number(r?.replyNum) || 0} 回复）`;
  const lines = [];
  for (const p of posts.slice(0, 3)) {
    const text = String(p.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!text) continue;
    lines.push(`${p.floor || lines.length + 1}楼：${text}`);
  }
  let out = [head, ...lines].join('\n');
  if (out.length > maxChars) out = out.slice(0, maxChars - 1) + '…';
  return out;
}

/**
 * 构造贴吧的 media.download provider（依赖可注入，便于离线桩测与真链 mock sender 验证）。
 * deps: { settingsOverride, readThreadImpl, fetchImpl, bdussOverride, enqueue, throttleState, sleepImpl, log }
 */
export function createTiebaMediaProvider(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const readImpl = deps.readThreadImpl || ((tid, opts) => readThread(tid, opts));
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = deps.log || (() => {});

  return async function handleTiebaThreadLink(args, apiRef = null) {
    const tid = extractTiebaTidFromUrl(args?.url);
    if (!tid) return { skip: true };
    if (typeof args?.sender !== 'object' || !args.sender) return { skip: true };

    const cfg = deps.settingsOverride ? (deps.settingsOverride() || {}) : (apiRef?.config?.() || {});
    if (cfg.enabled === false || cfg.linkMediaForwardEnabled === false) return { skip: true };

    const chatKey = `${args.kind}:${args.chatId}`;
    const run = async () => {
      const slot = acquireMediaSlot(`tieba:${tid}:${chatKey}`, {
        cooldownMs: Number(cfg.linkCooldownMs) || 6 * 3600 * 1000,
        maxPerHour: Number.isFinite(Number(cfg.linkMaxPerHour)) ? Number(cfg.linkMaxPerHour) : 8,
      }, deps.throttleState || null);
      if (!slot.ok) return { skip: true };

      let workDir = '';
      try {
        // 读首页前 8 层、不带楼中楼：只为拿标题、摘要文字与楼层小视频 URL
        const r = await readImpl(tid, { page: 1, rn: 8, withComments: false });
        const linkUrl = `https://tieba.baidu.com/p/${tid}`;
        const videoUrl = (() => {
          for (const p of (r.posts || [])) {
            for (const v of (p.videos || [])) {
              if (v?.url && /^https?:\/\//i.test(v.url)) return String(v.url).replace(/^http:\/\//i, 'https://');
            }
          }
          return '';
        })();

        if (videoUrl) {
          workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-tieba-dl-'));
          const outFile = path.join(workDir, `tieba_${tid}.mp4`);
          const maxBytes = Math.max(1024 * 1024, Number(cfg.linkMaxBytes) || 45 * 1024 * 1024);
          const bduss = String(cfg.bduss || '').trim() || (deps.bdussOverride || loadBduss());
          const dl = await downloadUrlToFile(videoUrl, outFile, {
            headers: {
              'User-Agent': 'tieba/12.64.1.1 (iPhone; iOS 16.0)',
              Referer: linkUrl,
              ...(bduss ? { Cookie: `BDUSS=${bduss}` } : {}),
            },
            maxBytes,
            fetchImpl,
          });
          if (!isMp4File(dl.filePath)) throw new Error('贴吧视频链接返回的不是 MP4');

          const sent = await args.sender.sendMedia(
            chatKey,
            [{ type: 'video', data: { file: toLocalFileUrl(dl.filePath) } }],
            {
              label: '[贴吧视频]',
              content: `${r.forum?.name || ''}吧《${String(r.title || '').slice(0, 40)}》里的视频（原帖转发）`,
              dedupeKey: `tieba-video:${tid}:${chatKey}`,
              origin: 'model',
            },
          );
          if (sent?.blocked || sent?.message_id == null) {
            return {
              ok: false, platform: 'tieba', title: r.title,
              error: sent?.blocked ? `被闸门拦截：${sent.blocked}` : 'sendMedia 未返回 message_id（结果不确定，不重发）',
            };
          }
          slot.commit(true);
          await sleepImpl(3000);
          return { ok: true, platform: 'tieba', title: r.title, tid, messageId: sent.message_id };
        }

        // 没有楼层小视频：纯文字摘要分支（独立开关，默认关）
        if (cfg.tiebaLinkSummaryEnabled !== true) {
          slot.commit(false);
          return { skip: true }; // 摘要没开 → 不算我们处理，让位给后面的 provider / 模型自然回复
        }
        if (typeof args.sender.sendTextBatch !== 'function') return { skip: true };
        const text = `${formatThreadSummary(r)}\n${linkUrl}`;
        const res = await args.sender.sendTextBatch(chatKey, [text], { origin: 'model' });
        if (res?.blocked || !Array.isArray(res?.sent) || !res.sent.length) {
          return { ok: false, platform: 'tieba', title: r.title, error: res?.blocked ? `被闸门拦截：${res.blocked}` : '摘要发送失败' };
        }
        slot.commit(true);
        return { ok: true, platform: 'tieba', title: r.title, tid, summary: true };
      } catch (e) {
        const msg = String(e?.message || e);
        log(`[tieba-social] 贴吧链接转发失败（tid=${tid}）：${msg}`);
        return { ok: false, platform: 'tieba', title: '', error: msg };
      } finally {
        try { slot.commit(false); } catch { /* ignore */ }
        if (workDir) {
          try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { log(`[tieba-social] 清理临时目录失败：${e.message}`); }
        }
      }
    };

    return enqueueMediaDownload(run, deps.queue || null);
  };
}
