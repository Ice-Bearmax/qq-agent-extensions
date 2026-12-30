// plugins/daily-selftest/index.js —— 每天凌晨自动跑一遍核心自检，结果写日志。
//
// 为什么需要它（2026-11-23 主人要）：项目里那堆 XXX自检.mjs 从来不自动跑，
// 只有改代码时手工执行 —— 意味着「技能静默挂了 / 口径悄悄漂了」要等下一次改代码
// 才被发现。看门狗只探 3210 端口通不通，探不出这种"活着但坏了"。
//
// 范式同 bili-scheduler：activate 起定时器 → 到点 spawn 子进程跑自检 → 写日志 → 排下一次。
// 不碰 LLM、不占主进程（自检在子进程里跑，崩了只影响自己）。
//
// ⚠️ 打包后的 process.execPath 是 `QQ Agent.exe` 不是 node —— 必须带
// ELECTRON_RUN_AS_NODE=1 才能当 Node 用（实测 Node 20.18.3，2026-11-23 验过）。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../../src/config.js';
import { safeTimeout } from '../../src/util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, '../..');     // resources/app
const SCRIPTS = path.join(APP_ROOT, 'scripts');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LAST_FILE = path.join(DATA_DIR, 'selftest', 'last.json');

// 每天跑的清单：只放**快、本地、零外部依赖**的。联网重的（B站刷站 135 项要打
// B站接口、额度余额段要打网关）不放进来 —— 半夜网络抖一下就一片红，反而淹没真问题。
const DEFAULT_TASKS = [
  { id: '额度告急', rel: 'scripts/token/QQAgent-额度告急自检.mjs', timeoutMs: 180000 },
  { id: '额度面板不外泄', rel: 'scripts/token/QQAgent-额度面板不外泄自检.mjs', timeoutMs: 120000 },
  { id: 'B站调度器自唤醒', rel: 'test/bili-scheduler-selfwake.test.mjs', timeoutMs: 120000, test: true },
];

let apiRef = null;
let timer = null;
let running = false;

function settings() {
  return (apiRef && typeof apiRef.config === 'function' && apiRef.config()) || {};
}

function todayLogFile(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return path.join(LOG_DIR, `selftest-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.log`);
}

function appendLog(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(todayLogFile(), line + '\n', 'utf8');
  } catch (e) {
    apiRef?.warn('每日自检写日志失败：', e?.message);
  }
}

/**
 * 排期/启动记录。
 * 插件的 console.log 不进主日志（主日志只收 app 自己的 logger），所以「定时器到底
 * 有没有排上」得单独落一个文件 —— 排查「插件 active 却不跑」时先看它。
 */
function recordSchedule(note) {
  try {
    const dir = path.join(DATA_DIR, 'selftest');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'schedule.log'), `${new Date().toLocaleString('zh-CN')} ${note}\n`, 'utf8');
  } catch { /* 记录失败不影响功能 */ }
}

/** 任务清单：默认三个；配置里 scripts 填了（逗号分隔相对路径）就覆盖。 */
function taskList() {
  const raw = String(settings().scripts || '').trim();
  if (!raw) return DEFAULT_TASKS;
  return raw.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean).map((rel) => ({
    id: path.basename(rel).replace(/\.m?js$/, ''),
    rel,
    timeoutMs: 180000,
    test: /(^|\/)test\//.test(rel),
  }));
}

/** 跑一个自检脚本，返回 { ok, code, tail, durationMs }。超时会被杀掉。 */
function runOne(task, timeoutMs) {
  return new Promise((resolve) => {
    const abs = path.isAbsolute(task.rel) ? task.rel : path.join(APP_ROOT, task.rel);
    if (!fs.existsSync(abs)) {
      resolve({ ok: false, code: -1, tail: `脚本不存在：${task.rel}`, durationMs: 0 });
      return;
    }
    const args = task.test ? ['--test', abs] : [abs];
    const started = Date.now();
    let out = '';
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: APP_ROOT,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
      });
    } catch (e) {
      resolve({ ok: false, code: -1, tail: `spawn 失败：${e?.message}`, durationMs: 0 });
      return;
    }
    const cap = 8000;   // 只留尾部，避免日志爆掉
    const push = (buf) => { out = (out + String(buf)).slice(-cap); };
    child.stdout?.on('data', push);
    child.stderr?.on('data', push);
    const killer = safeTimeout(() => {
      try { child.kill(); } catch { /* 已经退出 */ }
    }, Math.max(10000, Number(timeoutMs) || 180000), { label: 'daily-selftest.kill', unref: true, warn: () => {}, error: () => {} });
    child.on('error', (e) => {
      clearTimeout(killer);
      resolve({ ok: false, code: -1, tail: `子进程错误：${e?.message}`, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ ok: code === 0, code, tail: out.trim(), durationMs: Date.now() - started });
    });
  });
}

function saveLast(payload) {
  try {
    fs.mkdirSync(path.dirname(LAST_FILE), { recursive: true });
    fs.writeFileSync(LAST_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (e) {
    apiRef?.warn('每日自检写结果失败：', e?.message);
  }
}

/** 跑一整轮。手动触发与定时触发共用。 */
export async function runAll(reason = '定时') {
  if (running) return { ok: false, error: '上一轮还在跑' };
  running = true;
  const started = Date.now();
  const at = new Date();
  appendLog(`\n===== 每日自检开始（${reason}）${at.toLocaleString('zh-CN')} =====`);
  const results = [];
  try {
    for (const task of taskList()) {
      const r = await runOne(task, task.timeoutMs);
      results.push({ id: task.id, ok: r.ok, durationMs: r.durationMs, code: r.code });
      const secs = (r.durationMs / 1000).toFixed(1);
      appendLog(`${r.ok ? '✅' : '❌'} ${task.id}：${r.ok ? '通过' : `失败(code=${r.code})`}（${secs}s）`);
      if (!r.ok && r.tail) {
        // 失败时把尾部 15 行写进日志，够定位是哪一条断言
        appendLog('    ' + r.tail.split('\n').slice(-15).join('\n    '));
      }
    }
  } finally {
    running = false;
  }
  const failed = results.filter((x) => !x.ok);
  appendLog(`===== 汇总：${results.length - failed.length}/${results.length} 通过` +
    (failed.length ? `，失败：${failed.map((f) => f.id).join('、')}` : '') +
    `（共 ${((Date.now() - started) / 1000).toFixed(1)}s）=====`);

  saveLast({ at: Date.now(), atText: new Date().toLocaleString('zh-CN'), reason, results });
  if (failed.length) {
    apiRef?.warn(`每日自检有 ${failed.length} 项失败：${failed.map((f) => f.id).join('、')}（详见日志）`);
  } else {
    apiRef?.log(`每日自检 ${results.length} 项全部通过`);
  }
  return { ok: failed.length === 0, results };
}

/** 下一次触发延迟：到今天的 hour:00，过点了就排明天。 */
function nextRunDelay(hour) {
  const h = Math.max(0, Math.min(23, Number(hour) || 0));
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function scheduleNext() {
  if (timer) { clearTimeout(timer); timer = null; }
  const cfg = settings();
  if (cfg.enabled === false) return;
  const wait = nextRunDelay(cfg.hour ?? 4);
  timer = safeTimeout(async () => {
    try { await runAll('定时'); } catch (e) { apiRef?.warn('每日自检异常：', e?.message); }
    finally { scheduleNext(); }
  }, wait, { label: 'daily-selftest.tick', unref: true, warn: (m) => apiRef?.warn?.(m), error: (m) => apiRef?.warn?.(m) });
  // 直写记录而不是 console：排期是「定时器真的起来了」的唯一证据，
  // 热重载后是否还活着全靠它判断。
  recordSchedule(`已排期：${(wait / 3600000).toFixed(2)} 小时后（每天 ${cfg.hour ?? 4}:00）`);
}

export async function setup(api) {
  apiRef = api;
  // ⚠️ 在 setup 里就排期，不能只靠 activate（2026-11-23 实测）：
  // 热重载（改文件/重扫）只重跑 setup + register，**不调 activate** ——
  // 只把定时器挂在 activate 上的话，改一次源码定时器就被 deactivate 停掉、
  // 再也不重启，表现为「插件显示 active 但永远不跑」。scheduleNext 是幂等的
  // （先 clearTimeout），setup / activate / 手动触发都能安全重入。
  recordSchedule('setup 完成（插件已加载）');
  try { scheduleNext(); } catch (e) { recordSchedule('排期失败：' + (e?.message || e)); }
}

// 状态走 provider（同 bili-scheduler 的 bili.duty-status 范式），
// 不在 plugins/ 里注册工具 —— 目录约定：plugins/ 是确定性型（定时器/hook/provider），
// 工具型放 skills/。注册工具会触发「在 plugins/ 但注册的是工具」的告警，
// 而本插件不需要模型来调它（该跑就跑，结果看日志）。
export const providers = {
  'selftest.last-result': () => {
    let last = null;
    try { last = JSON.parse(fs.readFileSync(LAST_FILE, 'utf8')); } catch { /* 还没跑过 */ }
    const cfg = settings();
    return {
      enabled: cfg.enabled !== false,
      hour: cfg.hour ?? 4,
      tasks: taskList().map((t) => t.id),
      last
    };
  }
};

export function activate() {
  scheduleNext();
}

export function deactivate() {
  if (timer) { clearTimeout(timer); timer = null; }
}

// 便于测试/手动跑
export { nextRunDelay, taskList };