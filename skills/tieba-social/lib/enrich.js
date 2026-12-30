// 富媒体楼层组装器（预算控制 + 文本内联 + 附图编号）—— 2026-12-23
//
// 为什么要单独抽出来：
//   orchestrator 处理工具返回的多模态数组时，会把所有 text 拼成一条 tool 消息、
//   把所有 image_url 合并进随后的一条 user 消息（src/orchestrator.js:3310）。
//   所以「把图片 part 紧挨着某个楼层 part 插」根本保不住位置 —— 模型看到图时，
//   只能靠 text 里的编号对上号。
//
// 因此本模块约定：
//   · 楼层正文里图片位置写 `[图#k]`（k = 本次调用全局第几张附图，从 1 起）；
//   · 语音位置原地替换成 `🔊语音（秒数）：「转写文本」`；
//   · 视频位置写 `🎬视频（秒数）：抽帧为图#k、图#k+1…，音轨听到「…」`（或降级说明）；
//   · 返回值末尾自带 `附图索引：图#1=…；图#2=…`，提示模型图片在随后的系统补图里按顺序排列。
//
// 所有外部动作通过 `ops` 注入（默认取 lib/media.js 的真实现），单测直接传假 ops 即可离线覆盖全部分支。

import * as defaultOps from './media.js';

export function createBudget({ maxImages = 6, maxVoices = 3, maxVideos = 1 } = {}) {
  return { img: 0, voice: 0, video: 0, maxImages, maxVoices, maxVideos };
}

/** 把正文里的 `[图片]` / `[图片×N]` 占位按顺序替换为附图标签（或失败/超限说明）。 */
function replaceNthToken(text, replacements) {
  let i = 0;
  let out = String(text || '').replace(/\[图片(?:×(\d+))?\]/g, (full, timesStr) => {
    const times = timesStr ? Number(timesStr) : 1;
    if (!replacements.length) return full;
    // 若被 collapsePlaceholders 合并成了 [图片×N]，把对应的 times 张标签展开出来
    const slice = [];
    for (let k = 0; k < times; k++) slice.push(replacements[i++] || '[图片未展开]');
    return slice.join(' ');
  });
  return out;
}

/** 把解析出的文本里的 `[语音…]` 占位逐个替换成实际转写结果。 */
function replaceTokensInOrder(text, regex, replacements, fallback) {
  let i = 0;
  const out = String(text || '').replace(regex, () => {
    const val = replacements[i++];
    return val !== undefined ? val : fallback;
  });
  return out;
}

/**
 * 对一组富媒体块做下载/转写/抽帧，返回与原 blocks 等长的文本数组 + 附图列表。
 *
 * @param {Array<{label:string, text:string, images?:string[], voices?:Array, videos?:Array, voiceInline?:boolean}>} blocks
 * @param {object} opts
 * @param {boolean} opts.mediaEnabled 总开关；false 时原样返回 blocks.text，零外部调用
 * @param {object} opts.settings  { readImageLimit, readVoiceLimit, readVideoEnabled }
 * @param {string} opts.bduss
 * @param {object} opts.apiRef    技能 api 引用（只透传给 ops）
 * @param {boolean} [opts.allowVideo=true]  当前场景是否允许下载视频（收件箱默认 false）
 * @param {object} [ops]          测试可注入假 ops
 */
export async function enrichBlocks(blocks, opts = {}, ops = defaultOps) {
  const list = Array.isArray(blocks) ? blocks : [];
  const {
    mediaEnabled = true,
    settings = {},
    bduss = '',
    apiRef = null,
    allowVideo = true,
  } = opts;

  if (!mediaEnabled) {
    return { texts: list.map((b) => b.text || ''), images: [], imageNotes: [] };
  }

  const maxImages = Math.max(0, Math.min(15, Number.isFinite(Number(settings.readImageLimit)) ? Number(settings.readImageLimit) : 6));
  const maxVoices = Math.max(0, Math.min(10, Number.isFinite(Number(settings.readVoiceLimit)) ? Number(settings.readVoiceLimit) : 3));
  const videoOn = allowVideo && settings.readVideoEnabled !== false;
  const budget = createBudget({ maxImages, maxVoices, maxVideos: videoOn ? 1 : 0 });

  const images = [];
  const imageNotes = [];
  const texts = [];

  for (const b of list) {
    const label = b.label || '某楼';
    let text = b.text || '';

    // ── 1. 语音（先转写语音，因为文本内联不依赖附图顺序）──────────────────
    const voiceRepl = [];
    for (const v of (Array.isArray(b.voices) ? b.voices : [])) {
      if (budget.voice >= budget.maxVoices) {
        voiceRepl.push(`🔊语音（${v.seconds ? `${v.seconds}秒` : '时长未知'}，超出本次语音转写上限，未听）`);
        continue;
      }
      budget.voice += 1;
      const r = await ops.transcribeTiebaVoice(v.md5, bduss, apiRef);
      if (r?.ok) voiceRepl.push(`🔊语音${v.seconds ? `（${v.seconds}秒）` : ''}：「${r.text}」`);
      else voiceRepl.push(`🔊语音${v.seconds ? `（${v.seconds}秒）` : ''}（没听清：${r?.error || '失败'}）`);
    }
    text = replaceTokensInOrder(text, /\[语音[^\]]*\]/g, voiceRepl, '🔊语音');

    // ── 2. 图片（收进全局 images，正文位置换 [图#k]）──────────────────────
    const imgRepl = [];
    for (const u of (Array.isArray(b.images) ? b.images : [])) {
      if (budget.img >= budget.maxImages) {
        imgRepl.push('[图未附：超本次看图上限]');
        continue;
      }
      const r = await ops.fetchImageAsDataUrl(u);
      if (r?.ok) {
        // 下载成功才算占用看图额度：坏图/GIF 不该把后面楼层的名额吃掉（自检抓出来的）
        budget.img += 1;
        images.push(r.dataUrl);
        const idx = images.length;
        imgRepl.push(`[图#${idx}]`);
        imageNotes.push(`图#${idx}=${label}的图`);
      } else {
        imgRepl.push(`[图加载失败：${r?.error || '未知原因'}]`);
      }
    }
    text = replaceNthToken(text, imgRepl);

    // ── 3. 视频（抽帧附图 + 复用已下载本地文件转音轨，用完删临时文件）──────
    const vidRepl = [];
    for (const v of (Array.isArray(b.videos) ? b.videos : [])) {
      const canVideo = videoOn && budget.video < budget.maxVideos;
      if (!canVideo) {
        vidRepl.push(`🎬视频${v.seconds ? `（${v.seconds}秒）` : ''}（本次未展开，可单独读这一层或开设置）`);
        continue;
      }
      budget.video += 1;
      const dl = await ops.downloadVideoToTmp(v.url);
      if (!dl?.ok) {
        vidRepl.push(`🎬视频${v.seconds ? `（${v.seconds}秒）` : ''}（下载失败：${dl?.error || '失败'}）`);
        continue;
      }
      try {
        const frames = await ops.extractLocalVideoFrames(dl.filePath, 3, apiRef);
        const frameTags = [];
        for (const f of frames) {
          if (budget.img >= budget.maxImages) break;
          budget.img += 1;
          images.push(f);
          const idx = images.length;
          frameTags.push(`图#${idx}`);
          imageNotes.push(`图#${idx}=${label}的视频抽帧`);
        }
        const audio = await ops.transcribeLocalVideoAudio(dl.filePath, apiRef);
        const bits = [];
        if (frameTags.length) bits.push(`抽帧画面=${frameTags.join('、')}`);
        else bits.push('未抽到画面');
        bits.push(audio?.ok ? `音轨听到「${audio.text}」` : `音轨未识别出人声（${audio?.error || '静音/纯BGM'}）`);
        vidRepl.push(`🎬视频${v.seconds ? `（${v.seconds}秒）` : ''}：${bits.join('，')}`);
      } finally {
        ops.removeTmpFile(dl.filePath);
      }
    }
    text = replaceTokensInOrder(text, /\[视频[^\]]*\]/g, vidRepl, '🎬视频');

    texts.push(text);
  }

  return { texts, images, imageNotes };
}
