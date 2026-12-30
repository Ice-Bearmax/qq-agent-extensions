// bili-frames.js —— 给 B站视频抽画面帧（ffmpeg 直连 CDN 拉指定时间点）
//
// ── 为什么不用 plugins/video-frames 那个能力 ──────────────────────────
// 核心那个 `video.frames` 能力**只吃本地文件路径**，而且注释里写死了理由：
// URL 来自 OneBot 消息段，发送方可控，直接丢给 ffmpeg 等于开一个 SSRF 通道
// （群友发一条"视频链接"就能让宿主去探内网端口）。
// 这里的情况不一样：URL 是我们自己向 B站官方 playurl 接口要来的。
// 所以这里在自己的模块里单独实现，**只放开这一个口子**：
//   · 先由 Node 侧 fetch 跟随重定向拿到最终地址（重定向前的 URL 不可信）
//   · 校验最终地址解析出来的 IP 不是内网/回环（见 urlAllowed）
//   · 再把它交给 ffmpeg，且只做只读的 -frames:v 1
// 仍然不接"任意 URL"：playurl 若哪天返回一个内网地址，这一步会直接报错，
// 而不是让 ffmpeg 去连它。
//
// ── 画质选择 ────────────────────────────────────────────────────────
// 抽帧只是为了知道"画面里有什么"，不需要高清：默认 qn=16（360P），
// 拉几十 KB 到几百 KB 就够了。高清流只会让 -ss 定位更慢。

import dns from 'node:dns';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

// （没有域名白名单：CDN 域名过多且会变，安全性靠下面的 IP 判定）

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 跑外部命令，只看有没有产出文件；超时就杀掉。 */
function run(cmd, args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    } catch {
      return finish(false);
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(false); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); finish(false); });
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0); });
  });
}

/**
 * ffmpeg 定位统一走 src/ffmpeg-locate.js（2026-11-19 §404 合并）。
 *
 * 这里原本自己实现了一套候选路径，只试 `<exeDir>/ffmpeg.exe` 和
 * `<exeDir>/ffmpeg`，**没试 `<exeDir>/bin/ffmpeg.exe`** —— 而打包版实际
 * 就装在 `<安装根>/bin/`（本机 D:/Apps/QQ Agent/bin/ffmpeg.exe）。
 * 于是 findFfmpeg() 恒返回 null，B 站视频抽帧整个不可用。
 *
 * 同一时期 see-screen 也有一份自己的探测，两份都错在同一个假设上。
 * 现在只留一份实现，两个技能都调它，避免再出现"修一处漏一处"。
 *
 * ⚠️ 2026-12-08 §13：这里必须 `import` 再 `export`，**不能**写成
 *    `export { findFfmpeg } from '...'` —— 那种 re-export **不在本地作用域建绑定**，
 *    本文件 163 行 `await findFfmpeg(...)` 会抛 `ReferenceError: findFfmpeg is not defined`，
 *    B站视频抽帧一调就崩（L2 未定义名字检测抓到的真实回归，实测确认）。
 */
import { findFfmpeg, resetFfmpegCache } from '../../src/ffmpeg-locate.js';
export { findFfmpeg, resetFfmpegCache };

/**
 * 这个地址能不能安全丢给 ffmpeg。
 *
 * ⚠️ 白名单**不能**按域名后缀做：2026-10-31 实测 B站 playurl 给出的首个 CDN 是
 * `b-xxxxx.edge.mountaintoys.cn` —— 不是 bilibili.com 也不是 bilivideo.com，
 * 按后缀白名单会把正常视频全判死。真正要防的是"让我这台机器去连内网"，
 * 所以这里按**解析后的 IP** 判定：scheme 必须是 http(s)，且解析出来的地址不能落在
 * 私有/回环/链路本地段。域名长什么样不重要。
 *
 * 残余风险（DNS rebinding）写在注释里备查：ffmpeg 拿到域名后会自己再解析一次，
 * 理论上可以解析到别处。要彻底堵住得先把整段视频落盘再抽帧 —— 那是几十 MB 的
 * 下载，为了一个来自官方接口的 URL 不值得。
 */
export async function urlAllowed(u) {
  let url;
  try { url = new URL(u); } catch { return false; }
  if (!/^https?:$/.test(url.protocol)) return false;
  const h = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost') return false;
  let addrs = [];
  try {
    addrs = await dns.promises.lookup(h, { all: true });
  } catch {
    return false;   // 解析不出来就不要让 ffmpeg 去试
  }
  if (!addrs.length) return false;
  return addrs.every((a) => !isPrivateIp(a.address));
}

/** 私有/回环/链路本地 IP 判定（IPv4 + IPv6）。 */
function isPrivateIp(ip) {
  const s = String(ip || '');
  if (net.isIPv4(s)) {
    if (/^(127|0)\./.test(s)) return true;
    if (/^10\./.test(s)) return true;
    if (/^192\.168\./.test(s)) return true;
    if (/^169\.254\./.test(s)) return true;
    const m = s.match(/^172\.(\d+)\./);
    if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
    return false;
  }
  if (net.isIPv6(s)) {
    const t = s.toLowerCase();
    if (t === '::1') return true;
    if (/^f[cd][0-9a-f]{0,2}:/.test(t)) return true;   // fc00::/7 唯一本地地址
    if (/^fe[89ab][0-9a-f]:/.test(t)) return true;      // fe80::/10 链路本地
    if (/^::ffff:(127|10|192\.168|169\.254)\./.test(t)) return true;
  }
  return false;
}

/**
 * 解析出真实下载地址。
 *
 * B站 CDN 常常 302 到各地节点，我们交给 ffmpeg 的必须是**解析之后**的地址：
 * 否则白名单校验的是首跳域名，而 ffmpeg 被重定向去了哪里没人知道。
 */
async function resolveFinalUrl(u, headers = {}) {
  const res = await fetch(u, {
    method: 'GET',
    headers: { ...headers, Range: 'bytes=0-1' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  const final = res.url || u;
  if (!(await urlAllowed(final))) throw new Error(`视频流地址指向内网或非法位置，已按安全策略拒绝`);
  return final;
}

/**
 * 一个 ffmpeg 源文件 stem：粗略按 data:URL 解一层，剩下的交给 spawn。
 */
function tmpFrame(dir) {
  return path.join(dir, `bili_frame_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.jpg`);
}

/**
 * 抽 N 帧。
 *
 * @param {object} o
 *   client      BiliClient（带登录态）
 *   bvid        视频 BV 号
 *   count       抽几帧（1~12）
 *   maxWidth    缩放到多宽
 *   quality     JPEG 质量 2~31（越小越清晰）
 *   ffmpegPath  可选的手填 ffmpeg 路径
 * @returns {Promise<{frames:Array<{dataUrl:string, sec:number}>, durationSec:number, error?:string}>}
 */
export async function extractFromBvid({
  client,
  bvid,
  count = 2,
  maxWidth = 640,
  quality = 4,
  ffmpegPath = '',
} = {}) {
  const ff = await findFfmpeg(ffmpegPath);
  if (!ff) return { frames: [], durationSec: 0, error: '未找到 ffmpeg，无法抽帧' };

  const stream = await client.videoStream(bvid);
  const segs = Array.isArray(stream?.segments) ? stream.segments : [];
  if (!segs.length) return { frames: [], durationSec: 0, error: '拿不到可下载的视频流（可能需要登录，或视频有特殊限制）' };
  const total = Number(stream.durationSec) || segs.reduce((a, s) => a + (Number(s.durationSec) || 0), 0);
  const n = Math.max(1, Math.min(12, Math.round(Number(count) || 2)));

  // 时间点均匀铺在 5%~95%：开头常是黑场/logo，结尾常是黑场/字幕屏，两端不取。
  const targets = [];
  if (total > 0) {
    for (let i = 0; i < n; i++) {
      targets.push(Number((total * (0.05 + 0.9 * (i / Math.max(1, n - 1)))).toFixed(3)));
    }
  } else {
    for (let i = 0; i < n; i++) targets.push(1 + i * 2);
  }

  const dir = os.tmpdir();
  const headers = { 'User-Agent': UA, Referer: REFERER };
  if (client.cookie) headers.Cookie = client.cookie;

  const out = [];
  for (const t of targets) {
    // 多段视频（长视频会切成多个 durl）：逐段累计时长找到这一帧落在哪一段
    let acc = 0;
    let seg = segs[0];
    let localSec = t;
    for (const s of segs) {
      const d = Number(s.durationSec) || 0;
      if (t < acc + d || s === segs[segs.length - 1]) { seg = s; break; }
      acc += d;
    }
    localSec = Math.max(0, t - acc);

    let dest = '';
    try {
      const realUrl = await resolveFinalUrl(seg.url, headers);
      dest = tmpFrame(dir);
      const ok = await run(ff, [
        '-nostdin', '-loglevel', 'error',
        '-rw_timeout', '20000000',
        '-ss', String(localSec),
        '-user_agent', UA,
        '-referer', REFERER,
        ...(client.cookie ? ['-headers', `Cookie: ${client.cookie}`] : []),
        '-i', realUrl,
        '-frames:v', '1',
        '-vf', `scale='min(${Math.max(160, Math.min(1600, Number(maxWidth) || 640))},iw)':-2`,
        '-q:v', String(Math.max(2, Math.min(31, Number(quality) || 4))),
        dest,
      ], 25000);
      if (!ok || !fs.existsSync(dest)) continue;
      const buf = fs.readFileSync(dest);
      if (!buf.length) continue;
      out.push({ dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`, sec: t });
    } catch {
      // 单帧失败不影响其它帧：某一帧抽不出来就少一张，不要整段崩掉
    } finally {
      try { if (dest && fs.existsSync(dest)) fs.unlinkSync(dest); } catch { /* ignore */ }
    }
  }

  if (!out.length) return { frames: [], durationSec: total, error: '抽帧失败（ffmpeg 没产出可用画面）' };
  return { frames: out, durationSec: total };
}

/** 秒 → 「1分23秒」，让模型能在话里说"第几分出现了什么"。 */
export function humanTime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}分${String(r).padStart(2, '0')}秒` : `${r}秒`;
}

export { sleep };
