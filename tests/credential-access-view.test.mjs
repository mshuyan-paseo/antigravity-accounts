// 派单 152-B（R59/R60）客户端视图纯函数：仅结构化 1312 才展示原文与暂停状态；恢复后自动消失。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as view from '../client/view-state.ts';

const EXPECTED = 'Paseo 正运行在没有桌面的后台会话，Windows 不允许读取登录凭据。请在这台电脑的桌面上退出并重新打开 Paseo。';
const BLOCKED = { status: 'session0-unavailable', win32Code: 1312 };

test('R60-P1/P3/B1: 只有结构化 1312 才产出固定原文提示，恢复/缺省/其他状态均不显示', async () => {
  const shared = await import('../shared/credential-access.ts');
  assert.equal(shared.CREDENTIAL_SESSION0_MESSAGE, EXPECTED, '共享常量逐字等于派单文案');
  assert.equal(typeof view.credentialAccessNotice, 'function', '客户端展示口径必须是可单测的纯函数');
  assert.deepEqual(view.credentialAccessNotice({ credentialAccess: BLOCKED }), { message: EXPECTED });
  for (const snapshot of [
    null,
    undefined,
    {},
    { credentialAccess: undefined },
    { credentialAccess: { status: 'read-failed', win32Code: 1312 } },
    { credentialAccess: { status: 'session0-unavailable', win32Code: 5 } },
    { credentialAccess: { status: 'needs-auth' } },
  ]) {
    assert.equal(view.credentialAccessNotice(snapshot), undefined, `非结构化 1312 不展示：${JSON.stringify(snapshot)}`);
  }
  // 普通读取失败仍用原有“读取暂时失败”展示，绝不被改成 1312 文案。
  const ordinary = view.accountReadFailurePresentation({ id: 'a', email: 'u@example.test', readFailure: { kind: 'read-failed', at: 1, streak: 2, nextRetryAt: 2 } });
  assert.ok(ordinary);
  assert.match(ordinary.badge, /读取暂时失败/);
  assert.ok(!JSON.stringify(ordinary).includes('没有桌面的后台会话'));
});

test('R60-B1: extractSafeControlError 接受服务端固定中文原因，不替换为“操作未完成，请刷新状态后重试。”', () => {
  const got = view.extractSafeControlError(new Error(EXPECTED), false);
  assert.equal(got, EXPECTED);
  assert.ok(!got.includes('操作未完成'));
});

test('R60-P1/P3/E4: 自动切号开启且 paused-credentials 时保留独立状态与原因，可关闭开关，不显示推荐/等待恢复时间', () => {
  const snapshot = {
    accounts: [{ id: 'a2', email: 'standby@example.test' }],
    phase: 'idle', runtimeManaged: true,
    quotaAutomation: {
      enabled: true, status: 'paused-credentials', reason: 'Windows 登录凭据当前不可读，自动切换已暂停；恢复可读后自动继续。',
      standbyAccountId: 'a2', checkedAt: '2026-12-23T00:00:00.000Z', nextRecoveryAt: '2026-12-23T01:00:00.000Z',
    },
  };
  const got = view.quotaAutomationPresentation(snapshot);
  assert.equal(got.status, 'paused-credentials');
  assert.equal(got.enabled, true);
  assert.equal(got.canToggle, true, '暂停期间仍允许用户关闭自动切换');
  assert.equal(got.reason, snapshot.quotaAutomation.reason);
  assert.equal(got.standbyLabel, undefined, '暂停时不再宣传待命候选');
  assert.equal(got.nextRecoveryAt, undefined, '暂停不是限额冷却，不显示预计可查时间');
  // 关闭后回到 off；恢复健康后服务端给 watching，客户端原样恢复监控中。
  assert.equal(view.quotaAutomationPresentation({ ...snapshot, quotaAutomation: { enabled: false, status: 'off' } }).status, 'off');
  assert.equal(view.quotaAutomationPresentation({ ...snapshot, quotaAutomation: { enabled: true, status: 'watching', reason: undefined } }).status, 'watching');
  // 断线仍按原优先级显示离线，不误标监控中。
  assert.equal(view.quotaAutomationPresentation(snapshot, { disconnected: true }).status, 'offline');
});
