import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectQuotaSnapshot } from '../lib/collect.mjs';

const WINDOW_IDS = new Set(['5h', 'weekly']);

function assertWindow(window, context) {
  assert.ok(window && typeof window === 'object', `${context}: window 必须是对象`);
  assert.ok(WINDOW_IDS.has(window.id), `${context}: 非法 window id ${window.id}`);
  assert.equal(typeof window.label, 'string', `${context}: label 必须是字符串`);
  assert.equal(typeof window.usedPercent, 'number', `${context}: usedPercent 必须是数字`);
  assert.equal(typeof window.remainingPercent, 'number', `${context}: remainingPercent 必须是数字`);
  assert.ok(window.usedPercent >= 0 && window.usedPercent <= 100, `${context}: usedPercent 越界`);
  assert.ok(window.remainingPercent >= 0 && window.remainingPercent <= 100, `${context}: remainingPercent 越界`);
  assert.ok(
    Math.abs(window.usedPercent + window.remainingPercent - 100) < 0.02,
    `${context}: used + remaining 应约等于 100`,
  );
  assert.ok(
    window.resetsAt === null || (typeof window.resetsAt === 'string' && !Number.isNaN(Date.parse(window.resetsAt))),
    `${context}: resetsAt 必须是 ISO 字符串或 null`,
  );
}

function assertSnapshotShape(snapshot, context) {
  assert.ok(snapshot && typeof snapshot === 'object', `${context}: 快照必须是对象`);
  assert.ok(!Number.isNaN(Date.parse(snapshot.updatedAt)), `${context}: updatedAt 不是合法时间`);

  const { codex, agy } = snapshot;
  assert.equal(typeof codex.ok, 'boolean', `${context}: codex.ok 必须是布尔值`);
  assert.ok(Array.isArray(codex.windows), `${context}: codex.windows 必须是数组`);
  assert.equal(typeof agy.ok, 'boolean', `${context}: agy.ok 必须是布尔值`);
  assert.ok(Array.isArray(agy.groups), `${context}: agy.groups 必须是数组`);
  assert.ok(Array.isArray(agy.windows), `${context}: agy.windows 必须是数组`);
  assert.ok(codex.ok || agy.ok, `${context}: codex / agy 至少一个 ok`);

  if (codex.ok) {
    codex.windows.forEach((window, index) => assertWindow(window, `${context}.codex.windows[${index}]`));
    if (codex.planType !== undefined) assert.equal(typeof codex.planType, 'string');
  } else {
    assert.equal(typeof codex.error, 'string');
    assert.ok(codex.error.length > 0 && codex.error.length < 80, `${context}: codex.error 应为简短中文错误`);
  }

  if (agy.ok) {
    agy.groups.forEach((group, groupIndex) => {
      assert.equal(typeof group.name, 'string');
      assert.ok(Array.isArray(group.windows), `${context}: agy.groups[${groupIndex}].windows 必须是数组`);
      group.windows.forEach((window, index) =>
        assertWindow(window, `${context}.agy.groups[${groupIndex}].windows[${index}]`),
      );
    });
    agy.windows.forEach((window, index) => assertWindow(window, `${context}.agy.windows[${index}]`));
    // 汇总窗口必须跨 group 取 remainingPercent 最小（最保守）的一条。
    for (const window of agy.windows) {
      const candidates = agy.groups.flatMap((group) => group.windows).filter((item) => item.id === window.id);
      assert.ok(candidates.length > 0, `${context}: 汇总窗口应来自某个 group`);
      const minimum = Math.min(...candidates.map((item) => item.remainingPercent));
      assert.equal(window.remainingPercent, minimum, `${context}: ${window.id} 汇总未取最保守值`);
    }
  } else {
    assert.equal(typeof agy.error, 'string');
    assert.ok(agy.error.length > 0 && agy.error.length < 80, `${context}: agy.error 应为简短中文错误`);
  }
}

function compact(snapshot) {
  const windows = (list) => (list || []).map((w) => `${w.id}:${w.remainingPercent}%`).join(', ');
  const codex = snapshot.codex.ok
    ? `ok plan=${snapshot.codex.planType ?? '-'} windows=[${windows(snapshot.codex.windows)}]`
    : `fail(${snapshot.codex.error})`;
  const agy = snapshot.agy.ok
    ? `ok groups=${snapshot.agy.groups.length} windows=[${windows(snapshot.agy.windows)}]`
    : `fail(${snapshot.agy.error})`;
  return `updatedAt=${snapshot.updatedAt} codex=${codex} agy=${agy}`;
}

function listOwnChildren() {
  const output = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' });
  return output
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }))
    // 只关心当前采集进程派生的 codex / agy（排除 listOwnChildren 自己同步启动的 ps）。
    .filter((entry) => entry.ppid === process.pid && !/^(?:\S*\/)?ps(?:\s|$)/.test(entry.command));
}

async function waitForNoOwnChildren(timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const children = listOwnChildren();
    if (children.length === 0) return;
    if (Date.now() >= deadline) {
      assert.fail(`存在残留子进程: ${children.map((child) => `${child.pid} ${child.command}`).join(' | ')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('collectQuotaSnapshot 读取本机真实 codex / agy 输出', async () => {
  const before = Date.now();
  const snapshot = await collectQuotaSnapshot();
  const elapsedMs = Date.now() - before;

  assertSnapshotShape(snapshot, 'real');
  console.log(`[quota:real] elapsed=${elapsedMs}ms ${compact(snapshot)}`);
});

test('连续两次调用互不干扰且无残留子进程', async () => {
  const first = await collectQuotaSnapshot();
  const second = await collectQuotaSnapshot();
  assertSnapshotShape(first, 'first');
  assertSnapshotShape(second, 'second');
  assert.ok(Date.parse(second.updatedAt) >= Date.parse(first.updatedAt));
  await waitForNoOwnChildren();
  console.log(`[quota:seq] first(${compact(first)}) second(${compact(second)}) residual=0`);
});

const FAKE_CODEX = [
  '#!/usr/bin/env node',
  "process.stdout.write('this is not json\\n');",
  "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: {} }) + '\\n');",
  "let buf = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => {",
  '  buf += chunk;',
  '  let idx;',
  "  while ((idx = buf.indexOf('\\n')) !== -1) {",
  '    const line = buf.slice(0, idx);',
  '    buf = buf.slice(idx + 1);',
  '    let msg;',
  '    try { msg = JSON.parse(line); } catch { continue; }',
  '    if (msg.id === 1) {',
  "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\\n');",
  '    }',
  "    if (msg.method === 'account/rateLimits/read') {",
  "      process.stdout.write('noise after request\\n');",
  "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { rateLimits: { planType: 'pro', primary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: 1797790010 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798355365 } } } }) + '\\n');",
  '    }',
  '  }',
  '});',
].join('\n');

const FAKE_AGY = [
  '#!/usr/bin/env node',
  'const payload = {',
  "  status: 'SUCCESS',",
  "  command: { name: 'usage', data: { groups: [",
  "    { name: 'Group A', buckets: [",
  "      { window: '5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.8, reset_time: '2026-12-20T15:57:26Z' },",
  "      { window: 'weekly', name: 'Weekly Limit Remaining', remaining_fraction: 0.5 },",
  "      { window: 'weekly', name: 'missing fraction' },",
  '      { window: \'5h\', remaining_fraction: \'oops\' },',
  '      null,',
  '    ] },',
  "    { name: 'Group B', buckets: [",
  "      { window: '5h', remaining_fraction: 0.3, reset_time: null },",
  "      { window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-26T06:59:59Z' },",
  "      { window: 'monthly', remaining_fraction: 0.2 },",
  '    ] },',
  '  ] } },',
  '};',
  "process.stdout.write(JSON.stringify(payload) + '\\n');",
].join('\n');

test('stub：非 JSON / 通知 / 缺失字段容错 / 错误隔离', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-collect-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeCodex = join(dir, 'fake-codex');
  const fakeAgy = join(dir, 'fake-agy');
  writeFileSync(fakeCodex, FAKE_CODEX);
  writeFileSync(fakeAgy, FAKE_AGY);
  chmodSync(fakeCodex, 0o755);
  chmodSync(fakeAgy, 0o755);

  // 1) codex 成功、agy 命令不存在 -> codex 不受影响，错误不泄露路径 / stdout / stderr。
  const codexOnly = await collectQuotaSnapshot({
    codexCommand: fakeCodex,
    agyCommand: join(dir, 'no-such-agy'),
    timeoutMs: 5000,
  });
  assertSnapshotShape(codexOnly, 'stub.codexOnly');
  assert.equal(codexOnly.codex.ok, true);
  assert.equal(codexOnly.codex.planType, 'pro');
  assert.deepEqual(
    codexOnly.codex.windows.map((w) => [w.id, w.usedPercent, w.remainingPercent, w.resetsAt]),
    [
      ['5h', 12.5, 87.5, '2026-12-20T18:06:50.000Z'],
      ['weekly', 40, 60, new Date(1798355365 * 1000).toISOString()],
    ],
  );
  assert.equal(codexOnly.agy.ok, false);
  assert.equal(codexOnly.agy.error, '未找到 agy 命令');
  assert.ok(!codexOnly.agy.error.includes(dir));
  assert.deepEqual(codexOnly.agy.groups, []);
  assert.deepEqual(codexOnly.agy.windows, []);

  // 2) agy 成功、codex 命令不存在 -> agy 映射 / 保守汇总不受影响。
  const agyOnly = await collectQuotaSnapshot({
    codexCommand: join(dir, 'no-such-codex'),
    agyCommand: fakeAgy,
    timeoutMs: 5000,
  });
  assertSnapshotShape(agyOnly, 'stub.agyOnly');
  assert.equal(agyOnly.codex.ok, false);
  assert.equal(agyOnly.codex.error, '未找到 codex 命令');
  assert.deepEqual(agyOnly.codex.windows, []);
  assert.equal(agyOnly.agy.ok, true);
  assert.deepEqual(
    agyOnly.agy.groups.map((g) => [g.name, g.windows.map((w) => [w.id, w.usedPercent, w.remainingPercent])]),
    [
      ['Group A', [['5h', 20, 80], ['weekly', 50, 50]]],
      ['Group B', [['5h', 70, 30], ['weekly', 10, 90]]],
    ],
  );
  assert.deepEqual(
    agyOnly.agy.windows.map((w) => [w.id, w.usedPercent, w.remainingPercent]),
    [['5h', 70, 30], ['weekly', 50, 50]],
  );
  assert.equal(agyOnly.agy.groups[0].windows[0].resetsAt, '2026-12-20T15:57:26Z');
  assert.equal(agyOnly.agy.groups[0].windows[1].resetsAt, null);
  assert.equal(agyOnly.agy.windows[0].resetsAt, null);
  assert.equal(agyOnly.agy.windows[1].resetsAt, null);

  await waitForNoOwnChildren();
  console.log(`[quota:stub] codexOnly=${compact(codexOnly)} agyOnly=${compact(agyOnly)} residual=0`);
});

test('stub：超时返回中文错误并清理子进程', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-collect-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeCodex = join(dir, 'fake-codex');
  const slowAgy = join(dir, 'slow-agy');
  writeFileSync(fakeCodex, FAKE_CODEX);
  writeFileSync(slowAgy, ['#!/usr/bin/env node', 'setInterval(() => {}, 1000);'].join('\n'));
  chmodSync(fakeCodex, 0o755);
  chmodSync(slowAgy, 0o755);

  const snapshot = await collectQuotaSnapshot({
    codexCommand: fakeCodex,
    agyCommand: slowAgy,
    timeoutMs: 1200,
  });
  assertSnapshotShape(snapshot, 'stub.timeout');
  assert.equal(snapshot.codex.ok, true);
  assert.equal(snapshot.agy.ok, false);
  assert.equal(snapshot.agy.error, 'agy 额度读取超时');
  assert.deepEqual(snapshot.agy.groups, []);
  assert.deepEqual(snapshot.agy.windows, []);
  await waitForNoOwnChildren();

  console.log(`[quota:timeout] ${compact(snapshot)} residual=0`);
});
