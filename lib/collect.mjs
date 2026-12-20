/**
 * DSH quota footer 数据采集。
 *
 * 仅依赖 Node 内置模块。导出 `collectQuotaSnapshot(options = {})`：
 *   - 永远 resolve，不抛异常
 *   - Codex 与 agy 相互隔离，单个来源失败不影响另一个来源
 *   - 返回值可直接 JSON 序列化（不包含 token / stderr / stdout 原文）
 *
 * options:
 *   timeoutMs   单次采集超时（默认 15000）
 *   env         传给子进程的环境变量（默认 process.env）
 *   path / PATH 覆盖子进程 PATH（优先于 env.PATH）
 *   codexCommand / codexBin / codexPath   默认 'codex'
 *   agyCommand   / agyBin   / agyPath     默认 'agy'
 */

import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_LINE_BUFFER = 1024 * 1024;
const MAX_AGY_STDOUT = 4 * 1024 * 1024;

const WINDOW_LABELS = { '5h': '5h', weekly: '周' };
const WINDOW_ORDER = ['5h', 'weekly'];

function resolveTimeout(options) {
  const value = Number(options.timeoutMs);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(value), 2147483647);
}

function pickCommand(options, key, fallback) {
  for (const name of [`${key}Command`, `${key}Bin`, `${key}Path`]) {
    const value = options[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return fallback;
}

function buildEnv(options) {
  const base = options.env && typeof options.env === 'object' ? options.env : process.env;
  const env = { ...base };
  const pathOverride = [options.path, options.PATH].find(
    (value) => typeof value === 'string' && value.trim(),
  );
  if (pathOverride) env.PATH = pathOverride;
  return env;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** 数字或数字字符串 -> 0..100 的两位小数，否则 null。 */
function clampPercent(value) {
  let number;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value);
  else return null;
  if (!Number.isFinite(number)) return null;
  return round2(Math.min(100, Math.max(0, number)));
}

/** 数值 window id 规范化，只接受 5h / weekly。 */
function normalizeWindowId(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (text === '5h') return '5h';
  if (text === 'weekly') return 'weekly';
  return null;
}

/** unix 秒（或毫秒）-> ISO 字符串。 */
function unixSecondsToIso(value) {
  let number;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) number = Number(value);
  else return null;
  if (!Number.isFinite(number) || number <= 0) return null;
  const ms = number < 1e12 ? number * 1000 : number;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** ISO / 可解析时间字符串原样保留。 */
function isoStringOrNull(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  return Number.isNaN(Date.parse(text)) ? null : text;
}

function codexResetsAt(value) {
  if (typeof value === 'string' && value.trim() && !/^\d+(\.\d+)?$/.test(value.trim())) {
    return isoStringOrNull(value);
  }
  return unixSecondsToIso(value);
}

/** 终止子进程：SIGTERM -> 等待 -> SIGKILL -> 最多再等 500ms。 */
function terminateChild(child, graceMs = 400) {
  return new Promise((resolve) => {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    let finished = false;
    let killTimer = null;
    let forceTimer = null;
    const done = () => {
      if (finished) return;
      finished = true;
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    };
    child.once('exit', done);
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      forceTimer = setTimeout(done, 500);
    }, graceMs);
  });
}

/* ---------------------------------- Codex ---------------------------------- */

function codexFailure(error) {
  return { ok: false, error, windows: [] };
}

/** primary/secondary -> window；按 windowDurationMins 识别，缺失时才用下标兜底。 */
function codexWindow(entry, fallbackId) {
  if (!entry || typeof entry !== 'object') return null;

  let id = null;
  const minutes = Number(entry.windowDurationMins);
  if (entry.windowDurationMins !== undefined && entry.windowDurationMins !== null && Number.isFinite(minutes)) {
    const rounded = Math.round(minutes);
    if (rounded === 300) id = '5h';
    else if (rounded === 10080) id = 'weekly';
  } else {
    id = fallbackId;
  }
  if (!id) return null;

  const usedPercent = clampPercent(entry.usedPercent);
  if (usedPercent === null) return null;

  return {
    id,
    label: WINDOW_LABELS[id],
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    resetsAt: codexResetsAt(entry.resetsAt),
  };
}

function normalizeCodexResult(result) {
  const rateLimits =
    result && typeof result.rateLimits === 'object' && result.rateLimits !== null
      ? result.rateLimits
      : result?.rateLimitsByLimitId?.codex;
  if (!rateLimits || typeof rateLimits !== 'object') {
    return codexFailure('Codex 未返回额度数据');
  }

  const byId = new Map();
  const entries = [
    ['primary', '5h'],
    ['secondary', 'weekly'],
  ];
  for (const [key, fallbackId] of entries) {
    const window = codexWindow(rateLimits[key], fallbackId);
    if (window && !byId.has(window.id)) byId.set(window.id, window);
  }
  const windows = WINDOW_ORDER.filter((id) => byId.has(id)).map((id) => byId.get(id));
  if (!windows.length) return codexFailure('Codex 未返回额度窗口');

  const output = { ok: true };
  if (typeof rateLimits.planType === 'string' && rateLimits.planType.trim()) {
    output.planType = rateLimits.planType.trim();
  }
  output.windows = windows;
  return output;
}

export async function collectCodexQuota(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = resolveTimeout(opts);
  const env = buildEnv(opts);
  const command = pickCommand(opts, 'codex', 'codex');

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });
    } catch {
      resolve(codexFailure('无法启动 codex 命令'));
      return;
    }

    let settled = false;
    let initialized = false;
    let buffer = '';
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      terminateChild(child).then(
        () => resolve(result),
        () => resolve(result),
      );
    };

    const send = (payload) => {
      if (settled) return false;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
        return true;
      } catch {
        finish(codexFailure('Codex 通信失败'));
        return false;
      }
    };

    const handleMessage = (message) => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;

      if (message.id === 1) {
        if (initialized) return;
        if (message.error) {
          finish(codexFailure('Codex 初始化失败'));
          return;
        }
        initialized = true;
        if (!send({ jsonrpc: '2.0', method: 'initialized', params: {} })) return;
        send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: null });
        return;
      }

      if (message.id === 2) {
        if (message.error) {
          finish(codexFailure('Codex 读取额度失败'));
          return;
        }
        let result;
        try {
          result = normalizeCodexResult(message.result);
        } catch {
          result = codexFailure('Codex 读取额度失败');
        }
        finish(result);
      }
      // 其余通知 / 无关消息全部忽略。
    };

    const handleLine = (line) => {
      if (!line) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return; // 非 JSON 行（日志、噪声）忽略。
      }
      try {
        handleMessage(message);
      } catch {
        finish(codexFailure('Codex 读取额度失败'));
      }
    };

    child.on('error', (error) => {
      if (settled) return;
      finish(codexFailure(error && error.code === 'ENOENT' ? '未找到 codex 命令' : 'Codex 额度读取失败'));
    });

    child.on('close', () => {
      if (!settled) finish(codexFailure('Codex 进程提前退出'));
    });

    child.stdin.on('error', () => {
      if (!settled) finish(codexFailure('Codex 通信失败'));
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) handleLine(line);
        if (settled) return;
      }
      if (buffer.length > MAX_LINE_BUFFER) buffer = '';
    });

    // 必须持续消费 stderr，避免子进程写满管道阻塞；内容不保存、不返回。
    child.stderr.on('data', () => {});

    timer = setTimeout(() => finish(codexFailure('Codex 额度读取超时')), timeoutMs);

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'quota-check', version: '0.1.0' } },
    });
  });
}

/* ----------------------------------- agy ----------------------------------- */

function agyFailure(error) {
  return { ok: false, error, groups: [], windows: [] };
}

function agyBucketWindow(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const id = normalizeWindowId(bucket.window);
  if (!id) return null;

  const fractionValue = bucket.remaining_fraction;
  let fraction;
  if (typeof fractionValue === 'number') fraction = fractionValue;
  else if (typeof fractionValue === 'string' && fractionValue.trim() !== '') fraction = Number(fractionValue);
  else return null; // 缺失 / 非法 -> 跳过该 bucket，不崩溃。
  if (!Number.isFinite(fraction)) return null;
  fraction = Math.min(1, Math.max(0, fraction));

  const remainingPercent = round2(fraction * 100);
  const usedPercent = clampPercent(100 - remainingPercent);
  if (usedPercent === null) return null;

  return {
    id,
    label: WINDOW_LABELS[id],
    usedPercent,
    remainingPercent,
    resetsAt: isoStringOrNull(bucket.reset_time),
  };
}

/** 同一 window id 出现多次时，保留 remainingPercent 最小（最保守）的一条。 */
function pickConservativeWindows(windows) {
  const best = new Map();
  for (const window of windows) {
    const current = best.get(window.id);
    if (!current || window.remainingPercent < current.remainingPercent) {
      best.set(window.id, window);
    }
  }
  return WINDOW_ORDER.filter((id) => best.has(id)).map((id) => ({ ...best.get(id) }));
}

function normalizeAgyResult(payload) {
  const rawGroups = payload?.command?.data?.groups;
  if (!Array.isArray(rawGroups)) return agyFailure('agy 未返回额度分组');

  const groups = [];
  rawGroups.forEach((group, index) => {
    if (!group || typeof group !== 'object') return;
    const name =
      typeof group.name === 'string' && group.name.trim() ? group.name.trim() : `分组 ${index + 1}`;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const windows = [];
    for (const bucket of buckets) {
      const window = agyBucketWindow(bucket);
      if (window) windows.push(window);
    }
    groups.push({ name, windows: pickConservativeWindows(windows) });
  });

  const windows = pickConservativeWindows(groups.flatMap((group) => group.windows));
  return { ok: true, groups, windows };
}

function parseAgyStdout(stdout, exitCode) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      // 容忍 stdout 前面夹杂日志、最后一行才是完整 JSON 的情况。
      const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (!lines[index].startsWith('{')) continue;
        try {
          payload = JSON.parse(lines[index]);
          break;
        } catch {
          /* 尝试上一行 */
        }
      }
    }
  }
  if (!payload || typeof payload !== 'object') {
    return agyFailure(exitCode === 0 ? 'agy 返回内容无法解析' : 'agy 命令执行失败');
  }
  return normalizeAgyResult(payload);
}

export async function collectAgyQuota(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = resolveTimeout(opts);
  const env = buildEnv(opts);
  const command = pickCommand(opts, 'agy', 'agy');

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, ['usage', '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });
    } catch {
      resolve(agyFailure('无法启动 agy 命令'));
      return;
    }

    let settled = false;
    let stdout = '';
    let tooLarge = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      terminateChild(child).then(
        () => resolve(result),
        () => resolve(result),
      );
    };

    child.on('error', (error) => {
      if (settled) return;
      finish(agyFailure(error && error.code === 'ENOENT' ? '未找到 agy 命令' : 'agy 额度读取失败'));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (tooLarge) {
        finish(agyFailure('agy 输出过大'));
        return;
      }
      let result;
      try {
        result = parseAgyStdout(stdout, code);
      } catch {
        result = agyFailure('agy 返回内容无法解析');
      }
      finish(result);
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled || tooLarge) return;
      if (stdout.length + chunk.length > MAX_AGY_STDOUT) {
        tooLarge = true;
        stdout = '';
        finish(agyFailure('agy 输出过大'));
        return;
      }
      stdout += chunk;
    });

    // 丢弃 stderr（不返回给调用方，避免泄露敏感信息）。
    child.stderr.on('data', () => {});

    timer = setTimeout(() => finish(agyFailure('agy 额度读取超时')), timeoutMs);
  });
}

/* ---------------------------------- 汇总入口 --------------------------------- */

export async function collectQuotaSnapshot(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const [codex, agy] = await Promise.all([
    collectCodexQuota(opts).catch(() => codexFailure('Codex 额度读取失败')),
    collectAgyQuota(opts).catch(() => agyFailure('agy 额度读取失败')),
  ]);
  return { updatedAt: new Date().toISOString(), codex, agy };
}

export default collectQuotaSnapshot;

/* 直接 `node lib/collect.mjs` 时自测输出（不包含敏感信息）。 */
const isDirectRun =
  typeof process.argv[1] === 'string' && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const snapshot = await collectQuotaSnapshot();
  process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
}
