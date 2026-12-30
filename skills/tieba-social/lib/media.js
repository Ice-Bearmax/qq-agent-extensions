// 富媒体抓取与转写（贴吧读帖用）—— 2026-12-23
//
// 本文件只做「按预算把图片/语音/视频变成模型能直接看/读的东西」的副作用编排；
// 解析规则在 richtext.js（纯函数），预算扣减在 budget.js（纯函数）。
//
// 两条硬约束（来自 DEV-NOTES 铁律与 §466 实测）：
//   1. 任何单个媒体失败只写一行降级说明，**绝不**让整次读帖失败。
//   2. GIF 不直接塞 image_url：部分 OpenAI 兼容网关收到 GIF base64 会整轮 400。
//      遇到非 jpeg/png/webp 的 image/*（含 gif）直接跳过并文字说明「动图/特殊格式」。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../../src/config.js';
import { safeFetchBinary } from '../../../src/safe-fetch.js';
import { buildVoiceUrl } from './richtext.js';

const TMP_DIR = path.join(DATA_DIR, 'tieba-social', 'tmp');
const MAX_IMG_BYTES = 15 * 1024 * 1024;      // 单张图 15MB 上限
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;    // 单个楼层小视频 50MB 上限（超了多半下不动）

const EMOTION_ZH = {
  HAPPY: '开心', SAD: '难过', ANGRY: '生气',
  FEARFUL: '害怕', DISGUSTED: '嫌弃', SURPRISED: '惊讶',
};

/** SenseVoice 对纯 BGM/噪声常吐出 "." 这类纯标点；没有字母/数字/汉字就不算听到人声。
 *  只在消费侧判断，不改 speech-to-text 公共基线。 */
export function isMeaningfulSpeech(text) {
  return /[\p{L}\p{N}]/u.test(String(text || ''));
}

/** 把安全下载的图片 buffer 转成 data URL。只放行 jpeg/png/webp（gif 跳过，防视觉网关 400）。 */
export async function fetchImageAsDataUrl(url) {
  const u = String(url || '').trim().replace(/^http:\/\//i, 'https://');
  if (!u) return { ok: false, error: '空地址' };
  try {
    const { buffer, contentType } = await safeFetchBinary(u, MAX_IMG_BYTES);
    const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (ct === 'image/gif') return { ok: false, error: 'GIF 动图暂不附帧' };
    if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(ct)) {
      return { ok: false, error: `非位图格式（${ct || '未知'}）` };
    }
    if (!buffer || !buffer.length) return { ok: false, error: '空文件' };
    return { ok: true, dataUrl: `data:${ct === 'image/jpg' ? 'image/jpeg' : ct};base64,${buffer.toString('base64')}` };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 60) };
  }
}

/**
 * 转写一条贴吧语音（走 `media.transcribe-audio` 软依赖）。
 * 直接把语音 URL 交给转写技能：它内部 downloadToTmp 按 `audio/mpeg` 存 `.mp3`，
 * ffmpeg 按文件内容嗅探 AMR-NB（⚠️ 实测保持原始 `#!AMR\n` 头才能正常解，改 AMR-WB 头会解坏），
 * 再走 SenseVoice。带 BDUSS 请求头。
 *
 * @returns {Promise<{ok:boolean, text?:string, error?:string}>}
 */
export async function transcribeTiebaVoice(md5, bduss, apiRef, clipSeconds = 120) {
  const cap = apiRef?.capability;
  if (typeof cap !== 'function' || (apiRef.hasCapability && !apiRef.hasCapability('media.transcribe-audio'))) {
    return { ok: false, error: '未装「语音转文字」技能' };
  }
  try {
    const r = await cap('media.transcribe-audio', {
      input: buildVoiceUrl(md5),
      headers: {
        Cookie: `BDUSS=${bduss}`,
        'User-Agent': 'tieba/12.64.1.1 (iPhone; iOS 16.0)',
      },
      clipSeconds,
      maxSeconds: Math.max(clipSeconds + 30, 150),
    });
    if (!r || r.ok !== true) {
      return { ok: false, error: String(r?.reason || r?.error || '转写返回失败').slice(0, 60) };
    }
    let text = String(r.text || '').trim();
    if (!isMeaningfulSpeech(text)) return { ok: false, error: '没识别出说话声（可能纯背景音）' };
    const extra = [];
    const emo = EMOTION_ZH[String(r.emotion || '').toUpperCase()];
    if (emo) extra.push(`语气${emo}`);
    const evZh = { BGM: '有背景音乐', Laughter: '有笑声', Applause: '有掌声', Cry: '有哭声' };
    for (const ev of (Array.isArray(r.events) ? r.events : [])) {
      if (ev && ev !== 'Speech' && evZh[ev]) extra.push(evZh[ev]);
    }
    if (extra.length) text += `（${extra.join('，')}）`;
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 60) };
  }
}

/** 下载楼层小视频到临时目录（校验 MP4 ftyp 魔数，防下到 HTML 错误页）。 */
export async function downloadVideoToTmp(url) {
  const raw = String(url || '').trim();
  if (!/^https?:\/\//i.test(raw)) return { ok: false, error: '非直链地址' };
  const u = raw.replace(/^http:\/\//i, 'https://');
  try {
    const { buffer } = await safeFetchBinary(u, MAX_VIDEO_BYTES);
    if (!buffer || buffer.length < 1024) return { ok: false, error: '文件太小' };
    // ISO BMFF (mp4/mov) 第 5~8 字节是 'ftyp'
    if (buffer.length < 12 || buffer.toString('ascii', 4, 8) !== 'ftyp') {
      return { ok: false, error: '返回的不是 MP4 文件' };
    }
    fs.mkdirSync(TMP_DIR, { recursive: true });
    const filePath = path.join(TMP_DIR, `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.mp4`);
    fs.writeFileSync(filePath, buffer);
    return { ok: true, filePath };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 60) };
  }
}

export function removeTmpFile(filePath) {
  if (!filePath || !String(filePath).includes(`${path.sep}tieba-social${path.sep}tmp${path.sep}`)) return;
  try { fs.rmSync(filePath, { force: true }); } catch { /* 删不掉留给系统临时清理 */ }
}

/** 用 `video.frames` 能力给本地视频抽帧，返回 data:image 字符串数组（能力内部自己删 jpg）。 */
export async function extractLocalVideoFrames(filePath, count = 3, apiRef) {
  if (typeof apiRef?.capability !== 'function') return [];
  if (apiRef.hasCapability && !apiRef.hasCapability('video.frames')) return [];
  try {
    const r = await apiRef.capability('video.frames', {
      filePath,
      count,
      maxWidth: 640,
      quality: 5,
    });
    return (Array.isArray(r?.frames) ? r.frames : []).filter((s) => typeof s === 'string' && s.startsWith('data:image/'));
  } catch {
    return [];
  }
}

/** 对已下载到本地的视频直接转写音轨（复用本地路径，不重复下载）。 */
export async function transcribeLocalVideoAudio(filePath, apiRef, clipSeconds = 120) {
  if (typeof apiRef?.capability !== 'function') return { ok: false, error: '未装语音转写' };
  if (apiRef.hasCapability && !apiRef.hasCapability('media.transcribe-audio')) return { ok: false, error: '未装语音转写' };
  try {
    const r = await apiRef.capability('media.transcribe-audio', {
      input: filePath,
      clipSeconds,
      maxSeconds: Math.max(clipSeconds + 30, 150),
    });
    if (!r?.ok || !isMeaningfulSpeech(r.text)) {
      return { ok: false, error: String(r?.reason || r?.error || '没识别出人声（静音/纯BGM）').slice(0, 50) };
    }
    return { ok: true, text: String(r.text).trim() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 60) };
  }
}
