// 贴吧富媒体片段解析（纯函数，零网络、零 fs）—— 2026-12-23
//
// 背景：客户端接口 `content` 数组里每个元素的 `type` 含义不同，
// 旧实现只拼 `x.text || ''`，导致：
//   · type=3 图片：text 是空串 → 整层图凭空消失，吧友发梗图机器人对着空气回话
//   · type=2 表情：text 是 `image_emoticon68` → 英文乱码直接喂给模型（真含义在 `c`）
//   · type=5 视频：text 是 movideo 网页地址 → 看不出这是视频
//   · type=10 语音：text 是空串 → 完全听不见吧友发了语音
//   · type=4 @人：text 是被 @ 的名字
//
// 实测字段结构（2026-12-23 用线上 BDUSS 拉「语音」吧 / 奥斯卡吧验证）：
//   type 2: { type:2, text:"image_emoticon68", c:"你懂的" }
//   type 3: { type:3, text:"", cdnSrc:"http://tiebapic.baidu.com/...", bigCdnSrc:"...", originSrc:"...", bsize:"560,746" }
//   type 4: { type:4, text:"吃人品的猫♤", uid:"621266096" }
//   type 5: { type:5, link:"http://tb-video.bdstatic.com/...mp4?...&tbau=...", text:"http://tieba.baidu.com/mo/q/movideo/page?...",
//             src:"http://tiebapic.baidu.com/...jpg...", duringTime:9, width:640, height:480 }
//             ⚠️ mp4 直链在 `link`（带 tbau 签名 query），`text` 是跳转页；`duringTime` 单位是**秒**（9 秒）。
//   type 10: { type:10, text:"", voiceMd5:"593ab012c9c78c05f910b01152779777_832089165", duringTime:24000 }
//             ⚠️ `voiceMd5` 下划线后的数字后缀不能截（aiotieba#202）；`duringTime` 单位是**毫秒**（24000=24秒）。

const IMG_TYPES = new Set([3]);
const EMOTE_TYPES = new Set([2]);
const VOICE_TYPES = new Set([10]);
const VIDEO_TYPES = new Set([5]);

function pickImageUrl(x) {
  const candidates = [x?.bigCdnSrc, x?.originSrc, x?.cdnSrc, x?.src, x?.text];
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (/^https?:\/\//i.test(s)) return s;
  }
  return '';
}

/** 把连续出现的同一种占位符合并：[图片][图片][图片] → [图片×3]，读起来不占地方。 */
export function collapsePlaceholders(text, tag) {
  const s = String(text || '');
  const re = new RegExp(`(?:\\[${tag}\\]){2,}`, 'g');
  return s.replace(re, (m) => {
    const n = m.split(`[${tag}]`).length - 1;
    return `[${tag}×${n}]`;
  });
}

/**
 * 解析一层（或一条楼中楼/收件箱）的 content 片段数组。
 * @returns {{ text: string, images: string[], voices: Array<{md5:string, seconds:number}>, videos: Array<{url:string, cover:string, seconds:number}> }}
 */
export function parseContentItems(items) {
  const list = Array.isArray(items) ? items : [];
  const images = [];
  const voices = [];
  const videos = [];
  let text = '';

  for (const raw of list) {
    const x = raw && typeof raw === 'object' ? raw : {};
    const t = Number(x.type);
    const rawText = String(x.text || '');

    if (EMOTE_TYPES.has(t)) {
      const meaning = String(x.c || '').trim();
      if (meaning) text += `[表情:${meaning}]`;
      else if (/^image_emoticon/i.test(rawText) || !rawText) text += '[表情]';
      else text += `[表情:${rawText}]`;
      continue;
    }

    if (IMG_TYPES.has(t)) {
      const u = pickImageUrl(x);
      if (u) { images.push(u); text += '[图片]'; }
      else text += '[图片:地址缺失]';
      continue;
    }

    if (VOICE_TYPES.has(t)) {
      const md5 = String(x.voiceMd5 || '').trim();
      const ms = Number(x.duringTime) || 0;
      const seconds = ms > 0 ? Math.round(ms / 1000) : 0;
      if (md5) {
        voices.push({ md5, seconds });
        text += `[语音${seconds > 0 ? ` ${seconds}″` : ''}]`;
      } else {
        text += '[语音:参数缺失]';
      }
      continue;
    }

    if (VIDEO_TYPES.has(t)) {
      // mp4 直链优先取 link；没有 link 再退到 text（movideo 页地址）
      const link = String(x.link || '').trim();
      const fallback = /^https?:\/\//i.test(rawText) ? rawText.trim() : '';
      const url = /^https?:\/\//i.test(link) ? link : fallback;
      const seconds = Math.max(0, Math.round(Number(x.duringTime) || 0));
      if (url) {
        videos.push({ url, cover: String(x.src || x.cdnSrc || '').trim(), seconds });
        text += `[视频${seconds > 0 ? ` ${seconds}″` : ''}]`;
      } else {
        text += '[视频:地址缺失]';
      }
      continue;
    }

    // type 0（文字）/ type 4（@人）以及未知类型：先保证文字不丢
    if (rawText && !/^image_emoticon/i.test(rawText)) {
      text += rawText;
    } else if (!rawText) {
      // 有些新版本图/表情包没写标准 type，但带了 cdnSrc —— 兜底收进图片，别丢
      const u = (x.cdnSrc || x.bigCdnSrc) ? pickImageUrl(x) : '';
      if (u) { images.push(u); text += '[图片]'; }
    }
  }

  const clean = collapsePlaceholders(collapsePlaceholders(collapsePlaceholders(text, '图片'), '语音'), '视频')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text: clean, images, voices, videos };
}

/**
 * 贴吧语音下载地址（客户端端点，需要带 BDUSS Cookie）。
 * ⚠️ md5 必须完整传（含 `_832089165` 这种后缀），不能截成 32 位。
 */
export function buildVoiceUrl(md5) {
  const v = String(md5 || '').trim();
  if (!v) return '';
  return `https://tiebac.baidu.com/c/p/voice?voice_md5=${encodeURIComponent(v)}&play_from=pb_voice_play`;
}

/** 把一行富媒体片段压成单行短文本（给上下文链用）。 */
function oneLineSummary(contentField, maxLen = 120) {
  const p = Array.isArray(contentField)
    ? parseContentItems(contentField)
    : { text: String(contentField || '') };
  const s = p.text.replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

/**
 * 解析收件箱 `new_floor_info`（对话链）。
 *
 * 实测结构：数组最后一条 = 对方这条本身（content 是富媒体片段数组）；
 * 前面的条目是上下文（content 形如 ["名字", ": ", "回复 @某某 : …"]，其中 type:4 的 text 不带 @ 或带 @）。
 *
 * 比旧的 `x.content`（纯文本，图片表情全丢）与 `x.quote_content`（单句、混入「回复 xx :」前缀）可靠得多。
 */
export function parseInboxChain(chain, fallbackText = '', fallbackQuote = '') {
  const list = Array.isArray(chain) ? chain.filter((c) => c && typeof c === 'object') : [];
  if (!list.length) {
    const text = String(fallbackText || '').trim();
    const quote = String(fallbackQuote || '').trim();
    return { text, quote, contextLines: quote ? [quote] : [], images: [], voices: [], videos: [] };
  }
  const last = list[list.length - 1];
  const main = Array.isArray(last.content)
    ? parseContentItems(last.content)
    : { text: String(last.content || '').trim(), images: [], voices: [], videos: [] };

  // 前情最多取最近 3 条（太长会淹没收件箱主体）
  const prevRaw = list.slice(0, -1).slice(-3);
  const contextLines = [];
  for (const item of prevRaw) {
    let s = oneLineSummary(item.content, 140);
    if (!s) continue;
    // 形如「用户名 : 内容」的前情，保留「用户名：内容」的可读形式
    const m = s.match(/^([^:：]{1,30})\s*[:：]\s*(.*)$/);
    if (m && m[2]) s = `${m[1].trim()}：${m[2].trim()}`;
    contextLines.push(s);
  }

  const text = main.text || String(fallbackText || '').trim();
  return {
    text,
    quote: contextLines.length ? contextLines[contextLines.length - 1] : String(fallbackQuote || '').trim(),
    contextLines,
    images: main.images,
    voices: main.voices,
    videos: main.videos,
  };
}
