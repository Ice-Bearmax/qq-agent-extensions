// bili-api.js —— 纯 Node 实现的 B 站数据层（零外部依赖）。
//
// 复刻 dsh-bili-subagent 内置 bilibili-mcp 的核心能力：
//   搜索 / 视频信息 / 字幕 / 评论 / 登录态（扫码 + 手动 cookie）。
// 不引入任何 npm 包：WBI 签名自己实现，网络用全局 fetch，字幕 gzip 用 zlib。
//
// 设计边界：
//   · 本模块只管「拿数据」，不碰 QQAgent 的发送/提示词（那层在 index.js）。
//   · 登录态是一个 cookie 字符串，由调用方负责持久化到 DATA_DIR（不进 git）。

import crypto from 'node:crypto';
import zlib from 'node:zlib';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

// WBI 重排表（B 站官方固定表，用于把 img_key+sub_key 混成 32 位 mixinKey）
const MIXIN_TABLE = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9,
  42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1,
  60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

/** CDN 有多条线路：主 URL 抽不动时换 backup_url（B站自己给的备选就在同一批域名里）。 */
function pickUrl(s) {
  return s?.url || (Array.isArray(s?.backup_url) ? s.backup_url.find(Boolean) : '') || '';
}

function getMixinKey(orig) {
  let s = '';
  for (const i of MIXIN_TABLE) if (i < orig.length) s += orig[i];
  return s.slice(0, 32);
}

function wbiSign(params, mixinKey) {
  const wts = Math.floor(Date.now() / 1000);
  const merged = { ...params, wts };
  // 参数按 key 升序排序后拼成 query，末尾接 mixinKey 做 MD5
  const query = Object.keys(merged)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(merged[k])}`)
    .join('&');
  return { ...merged, w_rid: md5(query + mixinKey) };
}

/** 把「12.3万」「1.2亿」这类中文计数转成数字。 */
export function parseCount(text) {
  if (text === undefined || text === null) return 0;
  const s = String(text).trim();
  const m = s.match(/([\d.]+)\s*(亿|万)?/);
  if (!m) {
    const n = Number(s.replace(/[^\d]/g, ''));
    return Number.isFinite(n) ? n : 0;
  }
  let n = parseFloat(m[1]) || 0;
  if (m[2] === '万') n *= 1e4;
  else if (m[2] === '亿') n *= 1e8;
  return Math.round(n);
}

/** 去掉 B 站返回里常见的 <em> 高亮标签。 */
function stripTags(s) {
  return String(s ?? '').replace(/<[^>]+>/g, '').trim();
}

/**
 * 交给模型的链接**一律用 BV 形式**。
 *
 * 不用 B站自己给的 `arcurl`（现在是 /video/av1174…）或 `short_link_v2`（b23.tv/xxxx）：
 * 这两种链接里都抠不出 BV 号，模型想"细看这个视频"时就会把 av 号/短链当 bvid 传下去，
 * 接口回 -400。链接里带着 BV 号，模型才取得出来。
 */
function bvUrl(bvid) {
  return `https://www.bilibili.com/video/${bvid}`;
}

/**
 * 关键词是不是「要榜单」而不是「要搜索」。
 * 只认纯榜单词 —— 「热门歌曲」这种要搜内容的不算，仍然走搜索。
 */
export function isHotRankKeyword(keyword) {
  const k = String(keyword || '').trim();
  if (!k) return false;
  return /^(今日|今日份)?(热门|热榜|排行榜|热门榜|热门视频|B站热门|b站热门|推荐)$/.test(k);
}

/** 给视频列表套「最低播放量 / 最低发布天数」两道门槛，并截断到 limit。 */
function applyThresholds(list, { minPlay = 0, minDays = 0, limit = 10 } = {}) {
  const out = [];
  for (const v of list) {
    if (v.play < minPlay) continue;
    if (minDays > 0 && v.ageDays < minDays) continue;
    out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

export class BiliClient {
  constructor({ cookie = '' } = {}) {
    this.cookie = cookie || '';
    this._wbiKeys = null;
  }

  setCookie(c) {
    this.cookie = c || '';
  }

  isLoggedIn() {
    return /SESSDATA=/.test(this.cookie);
  }

  _headers(extra = {}) {
    const h = {
      'User-Agent': UA,
      Referer: REFERER,
      Accept: 'application/json, text/plain, */*',
      ...extra,
    };
    if (this.cookie) h.Cookie = this.cookie;
    return h;
  }

  async _getWbiKeys() {
    if (this._wbiKeys && Date.now() - this._wbiKeys.ts < 10 * 60 * 1000) {
      return this._wbiKeys;
    }
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: this._headers(),
      signal: AbortSignal.timeout(15000),
    });
    const j = await res.json().catch(() => ({}));
    const img = j?.data?.wbi_img?.img_url || '';
    const sub = j?.data?.wbi_img?.sub_url || '';
    const imgKey = img.split('/').pop().split('.')[0] || '';
    const subKey = sub.split('/').pop().split('.')[0] || '';
    this._wbiKeys = { imgKey, subKey, mixinKey: getMixinKey(imgKey + subKey), ts: Date.now() };
    return this._wbiKeys;
  }

  async _request(apiPath, params = {}, { wbi = true, host = 'https://api.bilibili.com' } = {}) {
    const q = new URLSearchParams();
    if (wbi) {
      const keys = await this._getWbiKeys();
      const signed = wbiSign(params, keys.mixinKey);
      for (const [k, v] of Object.entries(signed)) q.set(k, String(v));
    } else {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) q.set(k, String(v));
      }
    }
    const url = host + apiPath + '?' + q.toString();
    const res = await fetch(url, { headers: this._headers(), signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error('B站接口返回非 JSON：' + text.slice(0, 120));
    }
    if (j.code && j.code !== 0) {
      // -101 未登录 / -404 无权限 / -412 风控 / -400 参数错
      if (j.code === -101) throw new Error('B站未登录或登录态已失效，请重新扫码登录');
      throw new Error(`B站接口错误 code=${j.code}：${j.message || ''}`);
    }
    return j.data;
  }

  /**
   * 视频搜索（带门槛筛选，复刻 dsh 的两道硬门槛）。
   *
   * 关键词命中「热门榜」语义时走官方榜单，不走搜索 —— 见 popularVideos() 的注释。
   * 判定刻意收得很窄：只有「今日热门 / 热门 / 排行榜」这类纯榜单词才算，
   * 像「热门歌曲」这种是要搜内容的，仍然走搜索。
   *
   * @returns {Promise<Array>} 已过滤的视频对象
   */
  async searchVideos(keyword, { minPlay = 0, minDays = 0, order = 'totalrank', limit = 10 } = {}) {
    if (isHotRankKeyword(keyword)) {
      const hot = await this.popularVideos({ limit: Math.max(limit * 2, 20) });
      return applyThresholds(hot, { minPlay, minDays, limit });
    }
    const data = await this._request('/x/web-interface/wbi/search/all/v2', {
      keyword,
      search_type: 'video',
      order,
      page: 1,
    });
    const buckets = Array.isArray(data?.result) ? data.result : [];
    const videoBucket = buckets.find((b) => b?.result_type === 'video');
    const items = Array.isArray(videoBucket?.data) ? videoBucket.data : [];
    const now = Date.now() / 1000;
    const out = [];
    for (const it of items) {
      // 搜索结果里偶尔有 bvid 为空的条目（付费课程/合集/直播切片之类）。
      // 不过滤的话 bvUrl() 会拼出 `https://www.bilibili.com/video/` 这种空号链接，
      // 模型拿去调 bili_watch / bili_info 直接 -400（2026-11-23 自检实测第三条就是它）。
      if (!it?.bvid) continue;
      const play = parseCount(it.play);
      const pubdate = Number(it.pubdate) || 0;
      const ageDays = pubdate ? (now - pubdate) / 86400 : 0;
      if (play < minPlay) continue;
      if (minDays > 0 && ageDays < minDays) continue;
      out.push({
        bvid: it.bvid,
        aid: it.aid,
        title: stripTags(it.title),
        author: it.author || '',
        play,
        danmaku: parseCount(it.video_review),
        pubdate,
        ageDays: Math.round(ageDays * 10) / 10,
        description: stripTags(it.description || '').slice(0, 200),
        // 时长保留原始 "3:45"/"1:02:03" 形式：点歌按视频取音频时要据此排除
        // 合集片段（几十秒）和超长直播回放。
        duration: it.duration ?? '',
        url: bvUrl(it.bvid),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * 官方热门榜（不走搜索）。
   *
   * 为什么需要它：默认关键词「今日热门」被当成普通搜索词丢进 /wbi/search/all/v2，
   * 搜出来的是标题里带「今日热门」四个字的彩票广告（实测 444 / 401 播放的福彩3D），
   * 而同一时刻官方热门榜是 BLG vs TES（179 万）、野生动物摄影（316 万）。
   * 「今日热门」这类词本来就该走榜单，不该走搜索。
   *
   * 走 /x/web-interface/popular —— 和 hot-trend-tracker 插件同一个接口，无需登录。
   */
  async popularVideos({ limit = 10 } = {}) {
    const q = new URLSearchParams({ ps: String(Math.min(Math.max(limit, 1), 50)), pn: '1' });
    const res = await fetch('https://api.bilibili.com/x/web-interface/popular?' + q.toString(), {
      headers: this._headers(),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error('热门榜返回非 JSON：' + text.slice(0, 120));
    }
    if (j.code && j.code !== 0) throw new Error(`热门榜接口错误 code=${j.code}：${j.message || ''}`);
    const list = Array.isArray(j?.data?.list) ? j.data.list : [];
    const now = Date.now() / 1000;
    // 同上：榜单里也可能混进没 bvid 的条目，过滤掉别拼空号链接
    return list.filter((it) => it?.bvid).slice(0, limit).map((it) => {
      const pubdate = Number(it.pubdate) || 0;
      const ageDays = pubdate ? (now - pubdate) / 86400 : 0;
      return {
        bvid: it.bvid,
        aid: it.aid,
        title: stripTags(it.title),
        author: it.owner?.name || '',
        play: Number(it.stat?.view) || 0,
        danmaku: Number(it.stat?.danmaku) || 0,
        pubdate,
        ageDays: Math.round(ageDays * 10) / 10,
        description: stripTags(it.desc || '').slice(0, 200),
        url: bvUrl(it.bvid),
        hot: true,
      };
    });
  }

  /**
   * 把「BV 号 / av 号 / 纯 aid / 含它们的任意链接」统一成 BV 号。
   *
   * 2026-10-31 实测踩到的坑：搜索接口现在返回的 `arcurl` 是 **av 形式**
   * （http://www.bilibili.com/video/av117478696946118），热门榜给的 `short_link_v2`
   * 是 b23.tv 短链。模型从链接里抠出来的就是 av 号，直接拿去查接口 →
   * `code=-400 请求错误`。真会话里已经发生过：想细看视频却只能回一句
   * "接口报错，没法细看"（07:33 那次，抽帧和字幕全挂）。
   *
   * 所以两处一起收口：这里兼容 av 号，同时把给模型的链接统一成 BV 链接（见下面 url）。
   */
  async resolveBvid(input) {
    const s = String(input ?? '').trim();
    const bv = s.match(/BV[A-Za-z0-9]{10}/);
    if (bv) return bv[0];
    let aid = '';
    const av = s.match(/(?:\bav|(?:aid=))(\d{3,})/i);
    if (av) aid = av[1];
    else if (/^\d{3,}$/.test(s)) aid = s;
    if (aid) {
      const d = await this._request('/x/web-interface/view', { aid });
      if (d && d.bvid) return d.bvid;
      throw new Error(`av${aid} 查不到对应的 BV 号`);
    }
    throw new Error(`认不出这是哪个视频：${s.slice(0, 40)}（要 BV 号或 av 号）`);
  }

  /**
   * 视频信息（标题/UP/播放量/发布时间）。 */
  async videoInfo(bvid) {
    const id = await this.resolveBvid(bvid);
    const d = await this._request('/x/web-interface/view', { bvid: id });
    return {
      bvid: d.bvid,
      aid: d.aid,
      cid: d.cid,
      title: stripTags(d.title),
      author: d.owner?.name || '',
      mid: d.owner?.mid || 0,
      play: Number(d.stat?.view) || 0,
      danmaku: Number(d.stat?.danmaku) || 0,
      // 2026-12-04：补时长（秒）。qq-ai-sing 要判「音源至少要 70 秒才够切一段副歌」，
      // 原来拿不到时长，直传 URL 这条路径就没法做最低长度校验。取第一个分 P 的时长。
      duration: Number(d.pages?.[0]?.duration) || Number(d.duration) || 0,
      pubdate: Number(d.pubdate) || 0,
      desc: stripTags(d.desc || '').slice(0, 300),
    };
  }

  /**
   * 字幕列表（含 AI 字幕识别）。
   *
   * ⚠️ 字段名是 `subtitles`（复数），不是 `subtitle.list`。
   * 2026-10-30 实测：`/x/player/wbi/v2` 返回的是
   *   subtitle: { allow_submit, lan, lan_doc, subtitles: [...], subtitle_position, ... }
   * 旧代码读 `d.subtitle.list` —— 这个键根本不存在，于是永远返回空数组，
   * 上游 bili_digest 的「看点」那一段永远是空的，看起来像"这些视频都没字幕"。
   * 两种写法都兼容，防止 B站哪天再改回去。
   *
   * 另外 `need_login_subtitle: true` 说明未登录时拿不到字幕轨，
   * 这时不要谎报"没字幕"，要告诉调用方是登录态问题。
   */
  async subtitles(bvid) {
    const info = await this.videoInfo(bvid);
    const d = await this._request('/x/player/wbi/v2', { bvid: info.bvid, cid: info.cid });
    const sub = d?.subtitle || {};
    const list = Array.isArray(sub.subtitles)
      ? sub.subtitles
      : Array.isArray(sub.list)
        ? sub.list
        : [];
    const tracks = list.map((s) => ({
      lan: s.lan,
      lanDoc: s.lan_doc,
      isAi: Number(s.ai_type) > 0,
      url: s.subtitle_url,
    }));
    // 未登录时 B站直接不给轨（need_login_subtitle=true），和"真没字幕"要区分开
    tracks.needLogin = Boolean(d?.need_login_subtitle) && !this.isLoggedIn();
    return tracks;
  }

  /** 下载并解压某条字幕正文（gzip，B 站字幕是压缩 JSON）。 */
  async subtitleText(url) {
    const u = url.startsWith('//') ? 'https:' + url : url;
    const res = await fetch(u, { headers: this._headers(), signal: AbortSignal.timeout(20000) });
    const buf = Buffer.from(await res.arrayBuffer());
    let json;
    try {
      json = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
    } catch {
      json = JSON.parse(buf.toString('utf8'));
    }
    const body = Array.isArray(json?.body) ? json.body : [];
    return body
      .map((b) => String(b.content || ''))
      .filter(Boolean)
      .join('\n')
      .slice(0, 6000);
  }

  /**
   * 可下载的视频流（供 ffmpeg 抽画面用）。
   *
   * 用 MP4（fnval=1）而不是 DASH：durl 是整段文件，ffmpeg 能直接 `-ss` 定位；
   * DASH 要自己拼音视频轨，这里用不上。
   * 画质刻意选最低档（默认 qn=16，360P）—— 抽帧只为了知道"画面里有什么"，
   * 高清流只会让下载和 seek 变慢，对"看出在讲什么"毫无帮助。
   *
   * @returns {Promise<{bvid:string, cid:number, durationSec:number, segments:Array<{url:string, durationSec:number}>}>}
   */
  async videoStream(bvid, { qn = 16 } = {}) {
    const info = await this.videoInfo(bvid);
    const base = { bvid: info.bvid, cid: info.cid, fnval: 1, fourk: 0, otype: 'json', platform: 'pc' };
    // 先按想要的画质要一次；那一档不存在时（老视频只有更低清晰度）再不指定qn要一次。
    let d = null;
    try {
      d = await this._request('/x/player/playurl', { ...base, qn }, { wbi: false });
    } catch { d = null; }
    if (!d || !Array.isArray(d.durl) || !d.durl.length) {
      d = await this._request('/x/player/playurl', base, { wbi: false });
    }
    const durSec = (Number(d?.timelength) || 0) / 1000;
    let segments = [];
    if (Array.isArray(d?.durl) && d.durl.length) {
      segments = d.durl.map((s) => ({
        url: pickUrl(s),
        durationSec: (Number(s.length) || 0) / 1000,
      }));
    } else if (Array.isArray(d?.dash?.video)) {
      // 少数视频只给 DASH：挑码率最低的一路视频轨（这里要画面，音频轨不要）
      const vids = [...d.dash.video].sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0));
      const v = vids[0];
      if (v?.baseUrl) segments = [{ url: pickUrl(v), durationSec: durSec }];
    }
    return { bvid: info.bvid, cid: info.cid, durationSec: durSec, segments };
  }

  /**
   * 下载音视频流要用的请求头。
   *
   * 和接口请求头是两套：B站的 CDN 会校验 Referer + UA，缺一个直接 403，
   * 但 Accept 要的是通配符而不是 application/json（接口那套会让人以为在要 JSON）。
   * 单独开这个公开方法，别让调用方去碰带下划线的 `_headers`。
   */
  streamHeaders() {
    return this._headers({ Accept: '*/*' });
  }

  /**
   * 取音频流（最低码率那一路），给「这个视频到底说了什么」用。
   *
   * ── 为什么不走 yt-dlp ────────────────────────────────────────────────
   * §189 那次「听 b站」是用 yt-dlp 下的音频。但 B站自己的 playurl 就带音频轨，
   * 多一个二进制依赖只是多一处会坏的地方（yt-dlp 跟不上 B站改动就整个失效）。
   *
   * ── 为什么要显式 fnval=16 ────────────────────────────────────────────
   * fnval=1 拿到的是 durl（音视频混流的 MP4），要转写就得整个下完再分离音频，
   * 白白多下几十 MB 画面。fnval=16 的 DASH 直接把 dash.audio 给出来。
   *
   * ── 为什么取最低码率 ─────────────────────────────────────────────────
   * 转写只关心听不听得清。ASR 对 64k 和 192k 的识别结果几乎没差别，
   * 但流量差 3 倍、下载时间差 3 倍。
   *
   * @returns {Promise<{bvid:string, cid:number, durationSec:number, url:string,
   *                    mimeType:string, bandwidth:number, mixed:boolean}>}
   *   `mixed:true` 表示只拿到混流（老视频/番剧），调用方要自己从里面抽音频。
   */
  async audioStream(bvid) {
    const info = await this.videoInfo(bvid);
    const d = await this._request('/x/player/playurl', {
      bvid: info.bvid, cid: info.cid, fnval: 16, fourk: 0, otype: 'json', platform: 'pc',
    }, { wbi: false });

    const audios = Array.isArray(d?.dash?.audio) ? d.dash.audio : [];
    if (!audios.length) {
      const segs = Array.isArray(d?.durl) ? d.durl : [];
      if (!segs.length) {
        throw new Error('拿不到音频流（可能未登录 / 大会员专享 / 视频已失效）');
      }
      return {
        bvid: info.bvid,
        cid: info.cid,
        durationSec: (Number(d?.timelength) || 0) / 1000 || info.duration,
        url: pickUrl(segs[0]),
        mimeType: 'video/mp4',
        bandwidth: 0,
        mixed: true,
      };
    }

    const low = [...audios].sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0))[0];
    // DASH 轨用的是驼峰 baseUrl/backupUrl，和 durl 的 url/backup_url 不是一套 ——
    // 直接复用 pickUrl 会永远拿到空串（它只认后者）。
    const url = String(low?.baseUrl || '')
      || (Array.isArray(low?.backupUrl) ? low.backupUrl.find(Boolean) : '')
      || '';
    if (!url) throw new Error('音频流地址为空');

    return {
      bvid: info.bvid,
      cid: info.cid,
      durationSec: info.duration,
      url,
      mimeType: String(low.mimeType || ''),
      bandwidth: Number(low.bandwidth) || 0,
      mixed: false,
    };
  }

  /** 热门评论（mode=3 按热度）。 */  async comments(bvid, { limit = 10 } = {}) {
    const info = await this.videoInfo(bvid);
    const d = await this._request('/x/v2/reply', {
      type: 1,
      oid: info.aid,
      mode: 3,
      sort: 2,
      ps: Math.min(limit, 49),
    });
    const replies = Array.isArray(d?.replies) ? d.replies : [];
    return replies.slice(0, limit).map((r) => ({
      uname: r.member?.uname || '',
      uid: r.member?.mid || 0,
      message: stripTags(r.content?.message || ''),
      like: Number(r.like) || 0,
      ctime: Number(r.ctime) || 0,
    }));
  }

  /** 当前登录账号信息。 */
  async whoami() {
    const d = await this._request('/x/web-interface/nav', {}, { wbi: false });
    return {
      isLogin: Boolean(d.isLogin),
      mid: d.mid || 0,
      name: d.name || '',
      level: d.level_info?.current_level || 0,
    };
  }
}

// ───────────────────────── 扫码登录（不依赖 cookie） ─────────────────────────

/** 开始扫码登录：返回二维码内容（给用户扫）+ 轮询用的 key。 */
export async function qrLoginStart() {
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: { 'User-Agent': UA, Referer: 'https://passport.bilibili.com/' },
    signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({}));
  if (j.code !== 0) throw new Error(`生成二维码失败：${j.message || j.code}`);
  return { url: j.data.url, key: j.data.qrcode_key };
}

/**
 * 轮询扫码状态。
 *
 * B站官方返回码（2026-10-30 实测校正，之前 86101/86090 被写反了）：
 *   86101 = 未扫码        —— 手机还没扫
 *   86090 = 已扫码未确认  —— 扫了，等用户在手机上点「确认登录」
 *   86038 = 二维码已失效
 *   0     = 登录成功（Set-Cookie 带凭证）
 * 写反的后果：刚点开二维码、手机还没动，界面就报「已扫描，请确认」，
 * 用户会以为扫上了、一直等，实际什么都没发生。
 *
 * @returns {{status:'waiting'|'scanned'|'expired'|'confirmed', cookie?:string}}
 */
export async function qrLoginPoll(key) {
  const res = await fetch(
    'https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' +
      encodeURIComponent(key),
    {
      headers: { 'User-Agent': UA, Referer: 'https://passport.bilibili.com/' },
      signal: AbortSignal.timeout(15000),
    }
  );
  const raw = await res.text();
  // 成功时 Set-Cookie 里带着登录凭证
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const j = JSON.parse(raw);
  const code = j.data?.code;
  if (code === 0) {
    const cookie = setCookies
      .map((c) => c.split(';')[0])
      .filter((c) => /^(SESSDATA|bili_jct|sid|sessdata|ac_time_value)=/i.test(c))
      .join('; ');
    return { status: 'confirmed', cookie };
  }
  if (code === 86038) return { status: 'expired' };
  if (code === 86090) return { status: 'scanned' };   // 已扫码，待确认
  if (code === 86101) return { status: 'waiting' };   // 未扫码
  return { status: 'waiting' };
}
