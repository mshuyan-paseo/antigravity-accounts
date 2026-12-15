import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountGridSlots, accountHealthPresentation, accountReadFailurePresentation, activePrimaryQuotaBadge,
  activeQuotaPresentation, authorizationCompletion,
  extractSafeControlError, formatConsumed, formatRelativeReset, formatRemaining,
  groupAccountQuotaWindows, isGoogleAuthorizationUrl, quotaAutomationPresentation,
  quotaRefreshPresentation, remainingPercent, selectNewestSnapshot, sidebarQuotaBadges,
  sortAccountsForDisplay, standbyAccountsForDisplay, weeklyQuotaSummaryPresentation,
  BADGE_CACHE_MAX_AGE_MS, WEEKLY_SUMMARY_MAX_AGE_MS,
} from '../client/view-state.ts';
import { isWeeklyAccountWindowLabel } from '../shared/quota-summary.ts';

test('fills the last desktop row without adding a card to complete rows or the mobile list', () => {
  const accounts = Array.from({ length: 7 }, (_, id) => ({ id }));
  const even = accounts.slice(0, 6);
  assert.deepEqual(accountGridSlots(accounts, false), [...accounts, null]);
  assert.deepEqual(accountGridSlots(accounts.slice(0, 1), false), [accounts[0], null]);
  assert.strictEqual(accountGridSlots(even, false), even);
  assert.strictEqual(accountGridSlots(accounts, true), accounts);
  assert.deepEqual(accountGridSlots([], false), []);
});

test('keeps a more recent host snapshot when an older reply arrives', () => {
  const current = { epoch: 'old', revision: 42, phase: 'ready' };
  assert.strictEqual(selectNewestSnapshot(current, { ...current, revision: 41, phase: 'unknown' }), current);
  assert.strictEqual(selectNewestSnapshot(current, { ...current, phase: 'other' }), current);
  const newer = { ...current, revision: 43, phase: 'waiting' };
  assert.strictEqual(selectNewestSnapshot(current, newer), newer);
  assert.strictEqual(selectNewestSnapshot(null, newer), newer);
});

test('accepts a daemon restart but ignores late read and control replies from the prior daemon', () => {
  const before = { epoch: 'old', revision: 42 };
  const after = { epoch: 'new', revision: 0 };
  assert.strictEqual(selectNewestSnapshot(before, after), after);
  assert.strictEqual(selectNewestSnapshot(after, before, { retiredEpochs: new Set(['old']) }), after);
  assert.strictEqual(selectNewestSnapshot(after, before, { requestEpoch: null }), after);
  assert.strictEqual(selectNewestSnapshot(after, { ...after, revision: 1 }, { requestEpoch: 'old' }).revision, 1);
});

test('opens only HTTPS authorization endpoints on accounts.google.com', () => {
  assert.equal(isGoogleAuthorizationUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=example'), true);
  assert.equal(isGoogleAuthorizationUrl('https://accounts.google.com/o/oauth2/auth?state=example'), true);
  for (const unsafe of [
    'http://accounts.google.com/o/oauth2/v2/auth?x=1',
    'https://accounts.google.com.evil.example/o/oauth2/v2/auth?x=1',
    'https://accounts.google.com@evil.example/o/oauth2/v2/auth?x=1',
    'https://evil.example/?url=https://accounts.google.com/o/oauth2/v2/auth?x=1',
    'https://accounts.google.com/o/oauth2/v2/authentic?x=1',
    'https://accounts.google.com/o/oauth2/v2/auth?x=1\n',
    'https://accounts.google.com/o/oauth2/v2/auth?x=1#unsafe',
    'javascript:alert(1)',
  ]) assert.equal(isGoogleAuthorizationUrl(unsafe), false, unsafe);
});

test('distinguishes exhausted, low and unknown quota', () => {
  assert.equal(formatRemaining(100), '100%');
  assert.equal(formatRemaining(0), '0%');
  assert.equal(formatRemaining(0.001), '<0.1%');
  assert.equal(formatRemaining(13.47), '13.5%');
  assert.equal(formatRemaining(null), '未知');
  assert.equal(formatRemaining(-1), '未知');
  assert.equal(formatRemaining(Number.NaN), '未知');
});

test('uses the original quota fraction for the meter and never treats a missing value as exhausted', () => {
  for (const known of [0, 0.001, 13.47, 100]) assert.equal(remainingPercent(known), known);
  for (const unknown of [null, -1, 101, Infinity, NaN]) assert.equal(remainingPercent(unknown), null);
});

test('refresh status disables only refresh while running and respects old hosts and disconnects', () => {
  const running = { status: 'running', requestedAt: 1_000 };
  assert.deepEqual(quotaRefreshPresentation(undefined, 2_000), { refreshing: false });
  assert.deepEqual(quotaRefreshPresentation(running, 2_000), { refreshing: true });
  assert.deepEqual(quotaRefreshPresentation(running, 2_000, { disconnected: true }), { refreshing: false });
  assert.deepEqual(quotaRefreshPresentation(undefined, 2_000, { requesting: true }), { refreshing: true });
});

test('renders account progress and retains previous quota on failure regardless of age or reset time unless auth or identity changed', async () => {
  const { accountQuotaRefreshPresentation } = await import('../client/view-state.ts');
  const account = { id: 'a', email: 'a@example.test', quota: { fetchedAt: '2026-11-25T09:00:00Z',
    windows: [{ label: '5h', remaining: 0, resetAt: '1970-01-01T00:00:00Z' }] } };
  const sample = Date.parse(account.quota.fetchedAt);
  const report = status => ({ status: 'running', requestedAt: sample + 100, accounts: [{ accountId: 'a', ...status }] });
  assert.equal(accountQuotaRefreshPresentation(account, report({ status: 'waiting' }), sample + 300)?.message, '等待刷新');
  assert.equal(accountQuotaRefreshPresentation(account, report({ status: 'checking' }), sample + 300)?.message, '正在刷新');
  const failed = accountQuotaRefreshPresentation(account, report({ status: 'failed', reason: 'timeout' }), sample + 300);
  assert.match(failed.message, /超时/);
  assert.equal(failed.previousAt, account.quota.fetchedAt);
  // Cached quota older than 30 minutes and with epoch-0 / past reset still preserves previousAt
  assert.equal(
    accountQuotaRefreshPresentation(account, report({ status: 'failed', reason: 'timeout' }), sample + 3_600_000)?.previousAt,
    account.quota.fetchedAt,
  );
  // Identity mismatch, needsAuth, or non-numeric windows clear previousAt
  assert.equal(
    accountQuotaRefreshPresentation(account, report({ status: 'failed', reason: 'account-changed' }), sample + 300)?.previousAt,
    undefined,
  );
  assert.equal(
    accountQuotaRefreshPresentation({ ...account, needsAuth: true }, report({ status: 'failed', reason: 'needs-auth' }), sample + 300)?.previousAt,
    undefined,
  );
  assert.equal(
    accountQuotaRefreshPresentation(
      { ...account, quota: { fetchedAt: account.quota.fetchedAt, windows: [{ label: '5h', remaining: null, resetAt: null }] } },
      report({ status: 'failed', reason: 'read-failed' }),
      sample + 300,
    )?.previousAt,
    undefined,
  );
  assert.equal(accountQuotaRefreshPresentation(account, report({ status: 'updated', fetchedAt: account.quota.fetchedAt }), sample + 300)?.message, '已更新');
});

test('quota refresh completion and partial failures surface briefly without stale success on reopen', () => {
  const completion = { status: 'complete', requestedAt: 1_000, finishedAt: 2_000 };
  assert.deepEqual(quotaRefreshPresentation(completion, 3_000).feedback, {
    status: 'complete', message: '额度已更新', expiresAt: 12_000,
  });
  assert.deepEqual(quotaRefreshPresentation(completion, 12_000), { refreshing: false });
  assert.deepEqual(quotaRefreshPresentation(completion, 200), { refreshing: false });
  assert.deepEqual(quotaRefreshPresentation({ ...completion, status: 'partial', message: '2 个账号刷新失败' }, 3_000).feedback, {
    status: 'partial', message: '2 个账号刷新失败', expiresAt: 22_000,
  });
  assert.equal(quotaRefreshPresentation({ status: 'failed', requestedAt: 1_000 }, 2_000).feedback.status, 'failed');
});

test('scheduled refresh progress is visible per account without taking over the manual refresh control', () => {
  const report = { status: 'running', origin: 'scheduled', requestedAt: 1_000, accounts: [
    { accountId: 'a', status: 'checking' },
  ] };
  assert.deepEqual(quotaRefreshPresentation(report, 2_000), { refreshing: false });
  assert.deepEqual(quotaRefreshPresentation({ ...report, status: 'complete', finishedAt: 2_000 }, 3_000), { refreshing: false });
});

test('shows official measurements only for the current verified account', () => {
  const accounts = [{ id: 'a', email: 'first@example.test' }, { id: 'b', email: 'second@example.test' }];
  const snapshot = { accounts, activeEmail: 'FIRST@example.test', quotaMonitor: {
    status: 'ready', accountId: 'a', checkedAt: '2026-11-25T09:00:00Z', groups: [],
  } };
  const live = activeQuotaPresentation(snapshot);
  assert.equal(live.state, 'ready');
  assert.equal(live.accountId, 'a');
  assert.equal(activeQuotaPresentation({ ...snapshot, activeEmail: 'second@example.test' }).state, 'unverified');
  assert.equal(activeQuotaPresentation({ ...snapshot, quotaMonitor: { ...snapshot.quotaMonitor, accountId: undefined } }).state, 'unverified');
  assert.equal(activeQuotaPresentation({ ...snapshot, quotaMonitor: undefined }), null);
});

test('does not display the old quota during a switch, stale connection or mid-refresh identity check', () => {
  const snapshot = { accounts: [{ id: 'a', email: 'first@example.test' }], activeEmail: 'first@example.test', quotaMonitor: {
    status: 'ready', accountId: 'a', checkedAt: '2026-11-25T09:00:00Z', groups: [{ name: 'Primary', state: 'exhausted' }],
  } };
  assert.deepEqual(activeQuotaPresentation(snapshot, { disconnected: true }), { state: 'offline' });
  assert.deepEqual(activeQuotaPresentation(snapshot, { suspended: true }), { state: 'suspended' });
  assert.deepEqual(activeQuotaPresentation({ ...snapshot, quotaMonitor: { ...snapshot.quotaMonitor, status: 'checking' } }), { state: 'checking' });
});

test('shows only current candidate phases, using a known label or masked email rather than raw IDs', () => {
  const snapshot = {
    phase: 'ready', runtimeManaged: true,
    accounts: [
      { id: 'opaque-a', email: 'abcdef@example.test' },
      { id: 'opaque-b', label: '备用账号', email: 'second@example.test' },
    ],
    quotaAutomation: { enabled: true, status: 'recommended', recommendedAccountId: 'opaque-a', standbyAccountId: 'opaque-b' },
  };
  const candidate = quotaAutomationPresentation(snapshot);
  assert.equal(candidate.status, 'recommended');
  assert.equal(candidate.recommendedLabel, 'ab***@example.test');
  assert.equal(candidate.standbyLabel, '备用账号');
  assert.equal(quotaAutomationPresentation({ ...snapshot, quotaAutomation: { ...snapshot.quotaAutomation, status: 'blocked' } }).recommendedLabel, undefined);
  const stale = quotaAutomationPresentation({ ...snapshot, phase: 'external-login' });
  assert.equal(stale.status, 'blocked');
  assert.equal(stale.recommendedLabel, undefined);
  assert.equal(quotaAutomationPresentation({ ...snapshot, quotaAutomation: { ...snapshot.quotaAutomation, recommendedAccountId: 'unknown-account' } }).recommendedLabel, undefined);
  assert.equal(quotaAutomationPresentation({ ...snapshot, quotaAutomation: undefined }), null);
});

test('cannot enable while offline or unmanaged, but an enabled setting can be stopped without claiming a running switch was canceled', () => {
  const snapshot = { phase: 'ready', runtimeManaged: true, accounts: [], quotaAutomation: { enabled: false, status: 'off' } };
  const readyOff = quotaAutomationPresentation(snapshot);
  assert.equal(readyOff.canToggle, true);
  assert.equal(readyOff.reason, undefined);

  const unmanaged = quotaAutomationPresentation({ ...snapshot, runtimeManaged: false });
  assert.equal(unmanaged.canToggle, false);
  assert.equal(unmanaged.reason, '本机接管未就绪（初始化未完成或检测到自定义启动命令），就绪后可开启自动切号');

  const drifted = quotaAutomationPresentation({ ...snapshot, phase: 'external-login' });
  assert.equal(drifted.canToggle, false);
  assert.equal(drifted.reason, '检测到桌面登录已变化，请先核对或切换目标账号后再开启');

  const busySwitching = quotaAutomationPresentation({ ...snapshot, phase: 'authorizing' });
  assert.equal(busySwitching.canToggle, false);
  assert.equal(busySwitching.reason, '请等待当前操作完成后再开启自动切号');

  assert.deepEqual(quotaAutomationPresentation(snapshot, { disconnected: true }), { enabled: false, status: 'offline', canToggle: false });
  const switching = { ...snapshot, phase: 'switching', quotaAutomation: { enabled: true, status: 'switching' } };
  assert.equal(quotaAutomationPresentation(switching).canToggle, true);
  const switchedOff = quotaAutomationPresentation({ ...switching, quotaAutomation: { enabled: false, status: 'switching' } });
  assert.equal(switchedOff.status, 'switching');
  assert.equal(switchedOff.canToggle, false);
});

test('completes the PC browser callback without submitting a manual code', () => {
  const operation = { operationId: 'auth-1', claim: 'claim-1' };
  assert.deepEqual(authorizationCompletion('callback', operation, 'ignored'), {
    action: 'complete-authorization', operationId: 'auth-1', authorizationClaim: 'claim-1',
  });
  assert.equal(authorizationCompletion('callback', { operationId: 'auth-1' }, ''), null);
});

test('submits a manual code only through the manual completion path', () => {
  const operation = { operationId: 'auth-1', claim: 'claim-1' };
  assert.deepEqual(authorizationCompletion('code', operation, ' test-code '), {
    action: 'submit-authorization', operationId: 'auth-1', authorizationClaim: 'claim-1', code: 'test-code',
  });
  assert.equal(authorizationCompletion('code', operation, '   '), null);
});

test('forwards the complete mobile callback location for the server to validate', () => {
  const operation = { operationId: 'auth-1', claim: 'claim-1' };
  const callback = 'http://127.0.0.1:35192/oauth-callback?code=test-code&state=expected';
  assert.deepEqual(authorizationCompletion('code', operation, ` ${callback} `), {
    action: 'submit-authorization', operationId: 'auth-1', authorizationClaim: 'claim-1', code: callback,
  });
});

test('formats consumed percentages across zero, sub-tenth, near-full, full and invalid inputs', () => {
  assert.equal(formatConsumed(0), '0%');
  assert.equal(formatConsumed(100), '100%');
  assert.equal(formatConsumed(0.04), '<0.1%');
  assert.equal(formatConsumed(99.96), '>99.9%');
  assert.equal(formatConsumed(36.14), '36.1%');
  assert.equal(formatConsumed(null), '未知');
  assert.equal(formatConsumed(-1), '未知');
  assert.equal(formatConsumed(101), '未知');
  assert.equal(formatConsumed(Number.NaN), '未知');
});

test('aggregates weekly consumption per model group, preferring live monitor and handling epoch-0 resets', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  const epochZero = '1970-01-01T00:00:00Z';
  const snapshot = {
    activeEmail: 'active@example.test',
    accounts: [
      {
        id: 'a1',
        email: 'active@example.test',
        subscriptionTier: 'Google AI Pro',
        quota: {
          fetchedAt: '2026-11-26T04:00:00Z',
          windows: [
            { label: 'Gemini Models · 5h', remaining: 10, resetAt: futureReset },
            { label: 'Gemini Models · weekly', remaining: 90, resetAt: futureReset },
            { label: 'Claude and GPT models · weekly', remaining: 50, resetAt: futureReset },
          ],
        },
      },
      {
        id: 'a2',
        email: 'standby@example.test',
        subscriptionTier: 'PRO',
        quota: {
          fetchedAt: '2026-11-26T04:10:00Z',
          windows: [
            { label: 'Gemini Models · 5h', remaining: 5, resetAt: futureReset },
            { label: 'Gemini Models · weekly', remaining: 20, resetAt: futureReset },
            { label: 'Claude and GPT models · weekly', remaining: 100, resetAt: epochZero },
          ],
        },
      },
    ],
    quotaMonitor: {
      status: 'ready',
      accountId: 'a1',
      checkedAt: '2026-11-26T04:29:00Z',
      groups: [
        {
          name: 'Claude and GPT models',
          state: 'ok',
          windows: [
            { label: '5h', remaining: 100, resetAt: epochZero },
            { label: 'weekly', remaining: 80, resetAt: futureReset },
          ],
        },
        {
          name: 'Gemini Models',
          state: 'ok',
          windows: [
            { label: '5h', remaining: 60, resetAt: futureReset },
            { label: 'weekly', remaining: 60, resetAt: futureReset },
          ],
        },
      ],
    },
  };

  const summary = weeklyQuotaSummaryPresentation(snapshot, now);
  assert.ok(summary);
  assert.equal(summary.totalAccounts, 2);
  assert.equal(summary.excludedNeedsAuth, 0);
  assert.equal(summary.disconnected, false);
  assert.deepEqual(summary.groups.map(g => g.label), ['Gemini Models', 'Claude and GPT models']);

  const gemini = summary.groups[0];
  assert.equal(gemini.consumedPercent, 60); // ((100-60) + (100-20)) / 2
  assert.equal(gemini.remainingPercent, 40);
  assert.equal(gemini.includedAccounts, 2);
  assert.equal(gemini.excludedMissingOrStale, 0);
  assert.deepEqual(gemini.tiers, ['PRO']);
  assert.equal(gemini.hasMixedTiers, false);
  assert.equal(gemini.usesLiveActive, true);
  assert.equal(gemini.oldestFetchedAt, '2026-11-26T04:10:00Z');

  const thirdParty = summary.groups[1];
  assert.equal(thirdParty.consumedPercent, 10); // ((100-80) + (100-100)) / 2
  assert.equal(thirdParty.remainingPercent, 90);
  assert.equal(thirdParty.includedAccounts, 2);
  assert.equal(thirdParty.usesLiveActive, true);
});

test('falls back to cached quota when monitor is suspended, keeps failed-refresh valid weekly quota, and filters stale, account-changed, auth-needed and duplicate samples', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  const pastReset = '2026-11-26T04:20:00Z';
  const snapshot = {
    activeEmail: 'active@example.test',
    accounts: [
      {
        id: 'active-cached',
        email: 'active@example.test',
        subscriptionTier: 'PRO',
        quota: {
          fetchedAt: '2026-11-26T04:25:00Z',
          windows: [{ label: 'Gemini Models · weekly', remaining: 70, resetAt: pastReset }],
        },
      },
      {
        id: 'free-valid',
        email: 'free@example.test',
        subscriptionTier: 'FREE',
        quota: {
          fetchedAt: '2026-11-26T04:15:00Z',
          windows: [{ label: 'Gemini Models · weekly', remaining: 30, resetAt: futureReset }],
        },
      },
      {
        id: 'needs-auth',
        email: 'auth@example.test',
        needsAuth: true,
        quota: {
          fetchedAt: '2026-11-26T04:15:00Z',
          windows: [{ label: 'Gemini Models · weekly', remaining: 0, resetAt: futureReset }],
        },
      },
      {
        id: 'crossed-reset',
        email: 'stale@example.test',
        quota: {
          fetchedAt: '2026-11-26T04:00:00Z',
          windows: [{ label: 'Gemini Models · weekly', remaining: 0, resetAt: pastReset }],
        },
      },
      {
        id: 'failed-refresh',
        email: 'fail@example.test',
        subscriptionTier: 'PRO',
        quota: {
          fetchedAt: '2026-11-26T03:00:00Z',
          windows: [{ label: 'Gemini Models · weekly', remaining: 50, resetAt: futureReset }],
        },
      },
      {
        id: 'account-changed-fail',
        email: 'changed@example.test',
        quota: {
          fetchedAt: '2026-11-26T04:20:00Z',
          windows: [{ label: 'Gemini Models · weekly', remaining: 90, resetAt: futureReset }],
        },
      },
      {
        id: 'duplicate-or-bad-reset',
        email: 'dup@example.test',
        quota: {
          fetchedAt: '2026-11-26T04:20:00Z',
          windows: [
            { label: 'Gemini Models · weekly', remaining: 10, resetAt: futureReset },
            { label: 'Gemini Models · weekly', remaining: 90, resetAt: futureReset },
            { label: 'Claude and GPT models · weekly', remaining: 10, resetAt: 'not-a-date' },
          ],
        },
      },
    ],
    quotaMonitor: {
      status: 'ready',
      accountId: 'active-cached',
      checkedAt: '2026-11-26T04:29:00Z',
      groups: [{ name: 'Gemini Models', state: 'ok', windows: [{ label: 'weekly', remaining: 100, resetAt: futureReset }] }],
    },
    quotaRefresh: {
      status: 'partial',
      requestedAt: now - 5_000,
      finishedAt: now - 1_000,
      accounts: [
        { accountId: 'failed-refresh', status: 'failed', reason: 'timeout' },
        { accountId: 'account-changed-fail', status: 'failed', reason: 'account-changed' },
      ],
    },
  };

  const summary = weeklyQuotaSummaryPresentation(snapshot, now, { suspended: true });
  assert.ok(summary);
  assert.equal(summary.totalAccounts, 7);
  assert.equal(summary.excludedNeedsAuth, 1);
  assert.equal(summary.groups.length, 1);

  const gemini = summary.groups[0];
  assert.equal(gemini.includedAccounts, 3); // active-cached + free-valid + failed-refresh (>30m old, future reset)
  assert.equal(gemini.excludedMissingOrStale, 3); // crossed-reset + account-changed-fail + duplicate
  assert.equal(gemini.consumedPercent, 50); // ((100-70) + (100-30) + (100-50)) / 3
  assert.equal(gemini.remainingPercent, 50);
  assert.equal(gemini.usesLiveActive, false);
  assert.equal(gemini.hasMixedTiers, true);
  assert.deepEqual(gemini.tiers, ['PRO', '免费版']);
});

test('returns null when there are no accounts and empty groups when no valid weekly window exists', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  assert.equal(weeklyQuotaSummaryPresentation({ accounts: [], activeEmail: null }, now), null);
  const noWeekly = weeklyQuotaSummaryPresentation({
    activeEmail: null,
    accounts: [{
      id: 'only-5h',
      email: 'only5h@example.test',
      quota: { fetchedAt: '2026-11-26T04:20:00Z', windows: [{ label: 'Gemini Models · 5h', remaining: 80, resetAt: null }] },
    }],
  }, now, { disconnected: true });
  assert.deepEqual(noWeekly, {
    totalAccounts: 1,
    excludedNeedsAuth: 0,
    excludedUnavailable: 0,
    groups: [],
    disconnected: true,
  });
});

test('exposes lastElectionSummary in quotaAutomationPresentation only when automation is enabled', () => {
  const base = {
    runtimeManaged: true,
    phase: 'ready',
    accounts: [{ id: 'a', email: 'aa@example.test' }],
    quotaAutomation: {
      enabled: true,
      status: 'watching',
      lastElectionSummary: '选中 aa***@example.test；候选：aa***@example.test(就绪)',
    },
  };
  assert.equal(quotaAutomationPresentation(base).lastElectionSummary, base.quotaAutomation.lastElectionSummary);
  assert.equal(quotaAutomationPresentation({ ...base, quotaAutomation: { ...base.quotaAutomation, enabled: false } }).lastElectionSummary, undefined);
});

test('formats relative reset countdowns and groups dual-window quotas cleanly', () => {
  const now = Date.UTC(2026, 10, 26, 5, 0, 0);
  assert.equal(formatRelativeReset(null, now), '—');
  assert.equal(formatRelativeReset('1970-01-01T00:00:00Z', now), '—');
  assert.equal(formatRelativeReset(new Date(now - 5_000).toISOString(), now), '已到期');
  assert.equal(formatRelativeReset(new Date(now + 25 * 60_000).toISOString(), now), '25m后');
  assert.equal(formatRelativeReset(new Date(now + 2 * 3_600_000 + 17 * 60_000).toISOString(), now), '2h17m后');
  assert.equal(formatRelativeReset(new Date(now + 26 * 3_600_000).toISOString(), now), '1天2h后');

  const grouped = groupAccountQuotaWindows([
    { label: 'Claude and GPT models · weekly', remaining: 100, resetAt: null },
    { label: 'Gemini Models · 5h', remaining: 92, resetAt: new Date(now + 3_600_000).toISOString() },
    { label: 'Gemini Models · weekly', remaining: 51, resetAt: new Date(now + 86_400_000).toISOString() },
    { label: 'Claude and GPT models · 5h', remaining: 100, resetAt: null },
  ]);
  assert.deepEqual(grouped.map((g) => g.shortName), ['Gemini', 'Claude / GPT']);
  assert.equal(grouped[0].w5h.remaining, 92);
  assert.equal(grouped[0].weekly.remaining, 51);
});

test('sorts accounts with active pinned first, extracts safe errors, and derives sidebar badge', () => {
  const now = Date.UTC(2026, 10, 26, 5, 0, 0);
  const accts = [
    { id: '1', email: 'low@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: 'Gemini Models · weekly', remaining: 15, resetAt: new Date(now + 30 * 60_000).toISOString() }] } },
    { id: '2', email: 'active@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: 'Gemini Models · weekly', remaining: 80, resetAt: new Date(now + 90 * 60_000).toISOString() }] } },
    { id: '3', email: 'high@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: 'Gemini Models · weekly', remaining: 99, resetAt: new Date(now + 60 * 60_000).toISOString() }] } },
  ];

  assert.deepEqual(sortAccountsForDisplay(accts, 'active@example.test', 'remaining', now).map((a) => a.id), ['2', '3', '1']);
  assert.deepEqual(sortAccountsForDisplay(accts, 'active@example.test', 'reset', now).map((a) => a.id), ['2', '1', '3']);
  assert.deepEqual(standbyAccountsForDisplay(accts, 'ACTIVE@example.test', 'remaining', now).map((a) => a.id), ['3', '1']);
  assert.deepEqual(standbyAccountsForDisplay(accts, null, 'remaining', now).map((a) => a.id), ['3', '2', '1']);

  assert.equal(extractSafeControlError(new Error('不能移除当前正在使用或有运行会话的账号。'), false), '不能移除当前正在使用或有运行会话的账号。');
  assert.match(extractSafeControlError(new Error('Error at C:\\secret\\path'), false), /没有收到操作回执/);

  const badge = activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts: accts,
    quotaMonitor: {
      status: 'ready',
      accountId: '2',
      groups: [{ name: 'Gemini Models', state: 'low', windows: [{ label: '5h', remaining: 18.4, resetAt: null }, { label: 'weekly', remaining: 60, resetAt: null }] }],
    },
  }, now);
  assert.deepEqual(badge, { label: '18%', tone: 'low' });
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts: accts,
    quotaMonitor: {
      status: 'ready',
      accountId: '2',
      groups: [{ name: 'Gemini Models', state: 'low', windows: [{ label: '5h', remaining: 5, resetAt: null }, { label: 'weekly', remaining: 60, resetAt: null }] }],
    },
  }, now), { label: '5%', tone: 'low' });
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts: accts,
    quotaMonitor: {
      status: 'ready',
      accountId: '2',
      groups: [{ name: 'Gemini Models', state: 'exhausted', windows: [{ label: '5h', remaining: 0, resetAt: null }, { label: 'weekly', remaining: 60, resetAt: null }] }],
    },
  }, now), { label: '0%', tone: 'exhausted' });
});

test('sorts accounts by weekly windows only, never letting 5h readings reorder them', () => {
  const now = Date.UTC(2026, 11, 1, 4, 0, 0);
  const iso = (ms) => new Date(ms).toISOString();
  const acct = (id, windows) => ({
    id,
    email: `${id}@example.test`,
    quota: { fetchedAt: iso(now), windows },
  });
  const ids = (rows) => rows.map((a) => a.id);

  // 1) 5h and weekly point in opposite directions: 5h must never win either sort.
  const conflict = [
    acct('A', [
      { label: 'Gemini Models · 5h', remaining: 0, resetAt: iso(now + 30 * 60_000) },
      { label: 'Gemini Models · weekly', remaining: 85, resetAt: iso(now + 5 * 86_400_000) },
    ]),
    acct('B', [
      { label: 'Gemini Models · 5h', remaining: 100, resetAt: iso(now + 4 * 3_600_000) },
      { label: 'Gemini Models · weekly', remaining: 30, resetAt: iso(now + 86_400_000) },
    ]),
  ];
  assert.deepEqual(ids(sortAccountsForDisplay(conflict, null, 'remaining', now)), ['A', 'B']);
  assert.deepEqual(ids(sortAccountsForDisplay(conflict, null, 'reset', now)), ['B', 'A']);

  // 2) Multiple model groups: remaining takes the weekly bottleneck, reset takes the earliest weekly reset.
  const groups = [
    acct('X', [
      { label: 'Gemini Models · weekly', remaining: 70, resetAt: iso(now + 3 * 86_400_000) },
      { label: 'Claude and GPT models · weekly', remaining: 45, resetAt: iso(now + 86_400_000) },
    ]),
    acct('Y', [
      { label: 'Gemini Models · weekly', remaining: 55, resetAt: iso(now + 2 * 86_400_000) },
    ]),
  ];
  assert.deepEqual(ids(sortAccountsForDisplay(groups, null, 'remaining', now)), ['Y', 'X']);
  assert.deepEqual(ids(sortAccountsForDisplay(groups, null, 'reset', now)), ['X', 'Y']);

  // 3) No weekly window means no fallback to 5h: such accounts sink in both modes.
  const noWeekly = [
    acct('P', [{ label: 'Gemini Models · 5h', remaining: 100, resetAt: iso(now + 4 * 3_600_000) }]),
    acct('Q', [{ label: 'Gemini Models · weekly', remaining: 10, resetAt: iso(now + 2 * 86_400_000) }]),
  ];
  assert.deepEqual(ids(sortAccountsForDisplay(noWeekly, null, 'remaining', now)), ['Q', 'P']);
  assert.deepEqual(ids(sortAccountsForDisplay(noWeekly, null, 'reset', now)), ['Q', 'P']);

  // 4) Cross-reset stale weekly reading is ignored; epoch-0/past resets are not future resets.
  const stale = [
    acct('R', [{ label: 'Gemini Models · weekly', remaining: 5, resetAt: iso(now - 3_600_000) }]),
    acct('S', [{ label: 'Gemini Models · weekly', remaining: 60, resetAt: iso(now + 86_400_000) }]),
  ];
  stale[0].quota.fetchedAt = iso(now - 2 * 3_600_000);
  assert.deepEqual(ids(sortAccountsForDisplay(stale, null, 'remaining', now)), ['S', 'R']);

  const epochZero = [
    acct('E', [{ label: 'Gemini Models · weekly', remaining: 90, resetAt: '1970-01-01T00:00:00.000Z' }]),
    acct('F', [{ label: 'Gemini Models · weekly', remaining: 20, resetAt: iso(now + 86_400_000) }]),
  ];
  assert.deepEqual(ids(sortAccountsForDisplay(epochZero, null, 'remaining', now)), ['E', 'F']);
  assert.deepEqual(ids(sortAccountsForDisplay(epochZero, null, 'reset', now)), ['F', 'E']);

  const pastReset = [
    acct('G', [{ label: 'Gemini Models · weekly', remaining: 90, resetAt: iso(now - 60_000) }]),
    acct('H', [{ label: 'Gemini Models · weekly', remaining: 20, resetAt: iso(now + 86_400_000) }]),
  ];
  assert.deepEqual(ids(sortAccountsForDisplay(pastReset, null, 'reset', now)), ['H', 'G']);

  // Reset tie-break falls back to weekly remaining descending (the 5h reading still never counts).
  const tie = [
    acct('G', [
      { label: 'Gemini Models · weekly', remaining: 50, resetAt: iso(now + 2 * 86_400_000) },
      { label: 'Gemini Models · 5h', remaining: 0, resetAt: iso(now + 60_000) },
    ]),
    acct('H', [
      { label: 'Gemini Models · weekly', remaining: 30, resetAt: iso(now + 2 * 86_400_000) },
      { label: 'Gemini Models · 5h', remaining: 100, resetAt: iso(now + 4 * 3_600_000) },
    ]),
  ];
  assert.deepEqual(ids(sortAccountsForDisplay(tie, null, 'reset', now)), ['G', 'H']);
});

test('recognizes every supported weekly window label spelling', () => {
  assert.equal(isWeeklyAccountWindowLabel('Gemini Models · weekly'), true);
  assert.equal(isWeeklyAccountWindowLabel('Gemini Models · 7d'), true);
  assert.equal(isWeeklyAccountWindowLabel('Claude and GPT models · 周'), true);
  assert.equal(isWeeklyAccountWindowLabel('weekly'), true);
  assert.equal(isWeeklyAccountWindowLabel('周'), true);
  assert.equal(isWeeklyAccountWindowLabel('  Gemini Models · WEEKLY  '), true);
  assert.equal(isWeeklyAccountWindowLabel('Gemini Models · 5h'), false);
  assert.equal(isWeeklyAccountWindowLabel('Gemini Models · 5小时'), false);
  assert.equal(isWeeklyAccountWindowLabel(''), false);
  assert.equal(isWeeklyAccountWindowLabel('Gemini Models'), false);

  // The label rule drives sorting, so a `· 7d` window must order exactly like `· weekly`.
  const now = Date.UTC(2026, 11, 1, 4, 0, 0);
  const rows = [
    { id: 'bare7d', email: 'a@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: '7d', remaining: 40, resetAt: new Date(now + 86_400_000).toISOString() }] } },
    { id: 'grouped', email: 'b@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: 'Gemini Models · weekly', remaining: 80, resetAt: new Date(now + 2 * 86_400_000).toISOString() }] } },
  ];
  assert.deepEqual(sortAccountsForDisplay(rows, null, 'remaining', now).map((a) => a.id), ['grouped', 'bare7d']);
  assert.deepEqual(sortAccountsForDisplay(rows, null, 'reset', now).map((a) => a.id), ['bare7d', 'grouped']);
});

test('exposes standbyLabel during watching state and hides it when blocked, off, or drifted', () => {
  const base = {
    runtimeManaged: true,
    phase: 'ready',
    accounts: [
      { id: 'opaque-a', email: 'abcdef@example.test' },
      { id: 'opaque-b', label: '备用账号', email: 'second@example.test' },
    ],
    quotaAutomation: {
      enabled: true,
      status: 'watching',
      recommendedAccountId: 'opaque-a',
      standbyAccountId: 'opaque-b',
    },
  };
  const watching = quotaAutomationPresentation(base);
  assert.equal(watching.recommendedLabel, undefined);
  assert.equal(watching.standbyLabel, '备用账号');

  const blocked = quotaAutomationPresentation({ ...base, quotaAutomation: { ...base.quotaAutomation, status: 'blocked' } });
  assert.equal(blocked.standbyLabel, undefined);

  const off = quotaAutomationPresentation({ ...base, quotaAutomation: { ...base.quotaAutomation, enabled: false, status: 'off' } });
  assert.equal(off.standbyLabel, undefined);

  const drifted = quotaAutomationPresentation({ ...base, phase: 'external-login' });
  assert.equal(drifted.standbyLabel, undefined);
});

test('disambiguates duplicate non-email account labels while keeping unique labels intact', () => {
  const snapshot = {
    runtimeManaged: true,
    phase: 'ready',
    accounts: [
      { id: 'a1', label: 'ACC', email: 'example02@example.com' },
      { id: 'a2', label: 'acc', email: 'example03@example.com' },
      { id: 'a3', label: 'Test User', email: 'example04@example.com' },
    ],
    quotaAutomation: {
      enabled: true,
      status: 'watching',
      standbyAccountId: 'a2',
    },
  };
  assert.equal(quotaAutomationPresentation(snapshot).standbyLabel, 'acc (…e03)');
  const unique = quotaAutomationPresentation({
    ...snapshot,
    quotaAutomation: { ...snapshot.quotaAutomation, standbyAccountId: 'a3' },
  });
  assert.equal(unique.standbyLabel, 'Test User');
});

test('retains sidebar quota badge from monitor.previous or activeAccount.quota when live monitor is unavailable', () => {
  const now = Date.parse('2026-11-26T04:12:00Z');
  const accounts = [
    {
      id: '2',
      email: 'active@example.test',
      quota: {
        fetchedAt: '2026-11-26T04:00:00Z',
        windows: [
          { label: 'Gemini Models · 5h', remaining: 42, resetAt: null },
          { label: 'Gemini Models · weekly', remaining: 80, resetAt: null },
        ],
      },
    },
  ];

  // Unavailable with matching previous (within the 15min badge bound)
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts,
    quotaMonitor: {
      status: 'unavailable',
      accountId: '2',
      reason: 'stale',
      groups: [],
      previous: {
        checkedAt: '2026-11-26T04:10:00Z',
        groups: [{ name: 'Gemini Models', windows: [{ label: '5h', remaining: 65, resetAt: null }, { label: 'weekly', remaining: 90, resetAt: null }] }],
      },
    },
  }, now), { label: '65%', tone: 'ok', cached: true });

  // Unavailable with mismatched accountId falls back to matching activeAccount.quota
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts,
    quotaMonitor: {
      status: 'unavailable',
      accountId: 'other-id',
      reason: 'stale',
      groups: [],
      previous: {
        checkedAt: '2026-11-26T04:10:00Z',
        groups: [{ name: 'Gemini Models', windows: [{ label: '5h', remaining: 0, resetAt: null }] }],
      },
    },
  }, now), { label: '42%', tone: 'ok', cached: true });

  // Checking / idle still falls back to activeAccount.quota
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts,
    quotaMonitor: { status: 'checking', groups: [] },
  }, now), { label: '42%', tone: 'ok', cached: true });

  // No matching active account: no badge at all.
  assert.equal(activePrimaryQuotaBadge({
    activeEmail: 'other@example.test',
    accounts,
    quotaMonitor: { status: 'ready', accountId: '2', groups: [{ name: 'Gemini Models', state: 'ok', windows: [{ label: '5h', remaining: 50, resetAt: null }] }] },
  }, now), null);
  // Real account lock: neutral placeholder, never a stale green number.
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts: [{ ...accounts[0], needsAuth: true }],
    quotaMonitor: { status: 'unavailable', accountId: '2', groups: [] },
  }, now), { label: '--', tone: 'stale', cached: true, staleReason: '账号存在待处理限制，额度待核实' });
});

test('derives a single authoritative nextCandidateAccountId aligned with hero presentation across all automation states', () => {
  const accounts = [
    { id: 'rec', label: '推荐号', email: 'rec@example.test' },
    { id: 'stb', label: '备用号', email: 'stb@example.test' },
  ];
  const base = {
    runtimeManaged: true,
    phase: 'ready',
    accounts,
    quotaAutomation: {
      enabled: true,
      status: 'watching',
      recommendedAccountId: 'rec',
      standbyAccountId: 'stb',
    },
  };

  assert.equal(quotaAutomationPresentation(base).nextCandidateAccountId, 'stb');
  assert.equal(
    quotaAutomationPresentation({ ...base, quotaAutomation: { ...base.quotaAutomation, status: 'recommended' } }).nextCandidateAccountId,
    'rec',
  );
  assert.equal(
    quotaAutomationPresentation({ ...base, phase: 'switching', quotaAutomation: { ...base.quotaAutomation, status: 'switching' } }).nextCandidateAccountId,
    'rec',
  );
  assert.equal(
    quotaAutomationPresentation({ ...base, quotaAutomation: { ...base.quotaAutomation, enabled: false, status: 'off' } }).nextCandidateAccountId,
    undefined,
  );
  assert.equal(
    quotaAutomationPresentation({ ...base, quotaAutomation: { ...base.quotaAutomation, status: 'blocked' } }).nextCandidateAccountId,
    undefined,
  );
  assert.equal(
    quotaAutomationPresentation({ ...base, quotaAutomation: { ...base.quotaAutomation, status: 'cooldown' } }).nextCandidateAccountId,
    undefined,
  );
  assert.equal(
    quotaAutomationPresentation({ ...base, phase: 'external-login' }).nextCandidateAccountId,
    undefined,
  );
  assert.equal(
    quotaAutomationPresentation(base, { disconnected: true }).nextCandidateAccountId,
    undefined,
  );
  assert.equal(
    quotaAutomationPresentation({
      ...base,
      quotaAutomation: { enabled: true, status: 'watching', standbyAccountId: 'missing-id' },
    }).nextCandidateAccountId,
    undefined,
  );
});

test('shows paired sidebar badges with independent tones and gemini group preference', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  const checkedAt = '2026-11-26T04:29:00Z';

  // Plan A: the left badge is the active account's own 5h 18% (low); the right badge is the
  // all-account weekly mean — active live 60% + standby cached 90% = 75% (ok, live sample included).
  const lowFiveHour = {
    activeEmail: 'active@example.test',
    accounts: [
      { id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:00:00Z', windows: [
        { label: 'Gemini Models · 5h', remaining: 18, resetAt: futureReset },
        { label: 'Gemini Models · weekly', remaining: 60, resetAt: futureReset },
      ] } },
      { id: 'a2', email: 'standby@example.test', quota: { fetchedAt: '2026-11-26T04:10:00Z', windows: [
        { label: 'Gemini Models · weekly', remaining: 90, resetAt: futureReset },
      ] } },
    ],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt, groups: [
      { name: 'Gemini Models', state: 'low', windows: [
        { label: '5h', remaining: 18, resetAt: futureReset },
        { label: 'weekly', remaining: 60, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(lowFiveHour, now), {
    fiveHour: { label: '5h 18%', tone: 'low' },
    overallWeekly: { label: '周 75%', tone: 'ok' }, // all-account mean, not the active account's own 60%
  });

  // Active 5h 90% (ok) with a single-account live weekly 4% (exhausted, <=5% threshold).
  const exhaustedWeekly = {
    activeEmail: 'active@example.test',
    accounts: [{ id: 'a1', email: 'active@example.test' }],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt, groups: [
      { name: 'Gemini Models', state: 'ok', windows: [
        { label: '5h', remaining: 90, resetAt: futureReset },
        { label: 'weekly', remaining: 4, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(exhaustedWeekly, now), {
    fiveHour: { label: '5h 90%', tone: 'ok' },
    overallWeekly: { label: '周 4%', tone: 'exhausted' },
  });

  // Both badges prefer the gemini group even when another group sorts first in the report.
  const mixedGroups = {
    ...exhaustedWeekly,
    quotaMonitor: { ...exhaustedWeekly.quotaMonitor, groups: [
      { name: 'Claude and GPT models', state: 'ok', windows: [
        { label: '5h', remaining: 5, resetAt: futureReset },
        { label: 'weekly', remaining: 10, resetAt: futureReset },
      ] },
      { name: 'Gemini Models', state: 'ok', windows: [
        { label: '5h', remaining: 80, resetAt: futureReset },
        { label: 'weekly', remaining: 70, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(mixedGroups, now), {
    fiveHour: { label: '5h 80%', tone: 'ok' },
    overallWeekly: { label: '周 70%', tone: 'ok' },
  });

  // Multiple 5h windows (including the Chinese token) collapse to the minimum reading.
  const multiWindow = {
    ...exhaustedWeekly,
    quotaMonitor: { ...exhaustedWeekly.quotaMonitor, groups: [
      { name: 'Gemini Models', state: 'low', windows: [
        { label: '5h', remaining: 80, resetAt: futureReset },
        { label: '5小时', remaining: 20, resetAt: futureReset },
        { label: 'weekly', remaining: 70, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(multiWindow, now).fiveHour, { label: '5h 20%', tone: 'low' });

  // Tone thresholds apply to the raw value while the label rounds: 20.4% displays 20% but stays ok.
  const rounded = {
    ...exhaustedWeekly,
    quotaMonitor: { ...exhaustedWeekly.quotaMonitor, groups: [
      { name: 'Gemini Models', state: 'ok', windows: [
        { label: '5h', remaining: 20.4, resetAt: futureReset },
        { label: 'weekly', remaining: 70, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(rounded, now).fiveHour, { label: '5h 20%', tone: 'ok' });
});

test('keeps the active 5h badge intact; the all-account weekly badge dilutes a single account hitting the old alert threshold', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  // Plan A: the right badge is the all-account weekly mean — (active live + standby cached 80) / 2 —
  // so one account's exhaustion no longer takes the badge over. Rounding follows Math.round.
  const expectedWeeklyLabel = { 0: '周 40%', 0.5: '周 40%', 1: '周 41%' };
  for (const weeklyRemaining of [0, 0.5, 1]) {
    const snapshot = {
      activeEmail: 'active@example.test',
      accounts: [
        { id: 'a1', email: 'active@example.test' },
        { id: 'a2', email: 'standby@example.test', quota: { fetchedAt: '2026-11-26T04:10:00Z', windows: [
          { label: 'Gemini Models · weekly', remaining: 80, resetAt: futureReset },
        ] } },
      ],
      quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
        { name: 'Gemini Models', state: 'exhausted', windows: [
          { label: '5h', remaining: 65, resetAt: futureReset },
          { label: 'weekly', remaining: weeklyRemaining, resetAt: futureReset },
        ] },
      ] },
    };
    const badges = sidebarQuotaBadges(snapshot, now);
    // The single-account weekly alert must not replace the 5h badge anymore.
    assert.deepEqual(badges.fiveHour, { label: '5h 65%', tone: 'ok' });
    // Right badge: neither the active account's near-zero reading nor the standby's 80%, but the mean.
    assert.deepEqual(badges.overallWeekly, { label: expectedWeeklyLabel[weeklyRemaining], tone: 'ok' });
    // Contrast: the legacy single badge is still taken over by the weekly alert.
    const legacy = activePrimaryQuotaBadge(snapshot, now);
    assert.match(legacy.label, /^周/);
    assert.equal(legacy.tone, weeklyRemaining <= 0 ? 'exhausted' : 'low');
  }
});

test('marks cached fallbacks for unavailable previous, account quota, disconnect and suspension; over-age or reset-crossed caches go neutral', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  const accounts = [
    { id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:25:00Z', windows: [
      { label: 'Gemini Models · 5h', remaining: 42, resetAt: futureReset },
      { label: 'Gemini Models · weekly', remaining: 70, resetAt: futureReset },
    ] } },
    { id: 'a2', email: 'standby@example.test', quota: { fetchedAt: '2026-11-26T04:10:00Z', windows: [
      { label: 'Gemini Models · weekly', remaining: 30, resetAt: futureReset },
    ] } },
  ];

  // Unavailable monitor with matching FRESH previous: the 5h badge comes from the previous snapshot;
  // the weekly badge is the all-account cached mean — active 70% + standby 30% = 50%.
  const unavailableMatching = {
    activeEmail: 'active@example.test',
    accounts,
    quotaMonitor: { status: 'unavailable', accountId: 'a1', reason: 'stale', groups: [], previous: {
      checkedAt: '2026-11-26T04:20:00Z',
      groups: [{ name: 'Gemini Models', windows: [
        { label: '5h', remaining: 65, resetAt: null },
        { label: 'weekly', remaining: 90, resetAt: null },
      ] }],
    } },
  };
  assert.deepEqual(sidebarQuotaBadges(unavailableMatching, now), {
    fiveHour: { label: '5h 65%', tone: 'ok', cached: true },
    overallWeekly: { label: '周 50%', tone: 'ok', cached: true },
  });

  // Mismatched previous accountId must not leak into the 5h badge: fall back to the active account's own quota.
  // The weekly badge is all-account and therefore unaffected by the monitor identity.
  const unavailableMismatched = {
    ...unavailableMatching,
    quotaMonitor: { ...unavailableMatching.quotaMonitor, accountId: 'other-id', previous: {
      checkedAt: '2026-11-26T04:20:00Z',
      groups: [{ name: 'Gemini Models', windows: [{ label: '5h', remaining: 0, resetAt: null }] }],
    } },
  };
  assert.deepEqual(sidebarQuotaBadges(unavailableMismatched, now), {
    fiveHour: { label: '5h 42%', tone: 'ok', cached: true },
    overallWeekly: { label: '周 50%', tone: 'ok', cached: true },
  });

  const liveSnapshot = {
    activeEmail: 'active@example.test',
    accounts,
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
      { name: 'Gemini Models', state: 'ok', windows: [
        { label: '5h', remaining: 65, resetAt: futureReset },
        { label: 'weekly', remaining: 90, resetAt: futureReset },
      ] },
    ] },
  };
  // Connected: the live active weekly sample joins the standby's cached sample — (90 + 30) / 2 = 60%, not cached.
  assert.deepEqual(sidebarQuotaBadges(liveSnapshot, now), {
    fiveHour: { label: '5h 65%', tone: 'ok' },
    overallWeekly: { label: '周 60%', tone: 'ok' },
  });

  // Disconnected or suspended hosts ignore the live monitor: both badges degrade to cached account samples.
  for (const options of [{ disconnected: true }, { suspended: true }]) {
    assert.deepEqual(sidebarQuotaBadges(liveSnapshot, now, options), {
      fiveHour: { label: '5h 42%', tone: 'ok', cached: true },
      overallWeekly: { label: '周 50%', tone: 'ok', cached: true },
    });
  }

  // Live 5h stays fresh; the live weekly window is null, so the active account contributes no weekly
  // sample (a ready monitor never falls back to its cache) and the mean is the standby's 30% alone.
  const staleLiveWeekly = {
    activeEmail: 'active@example.test',
    accounts: [
      { id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:25:00Z', windows: [
        { label: 'Gemini Models · weekly', remaining: 70, resetAt: futureReset },
      ] } },
      accounts[1],
    ],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
      { name: 'Gemini Models', state: 'ok', windows: [
        { label: '5h', remaining: 55, resetAt: futureReset },
        { label: 'weekly', remaining: null, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(staleLiveWeekly, now), {
    fiveHour: { label: '5h 55%', tone: 'ok' },
    overallWeekly: { label: '周 30%', tone: 'ok', cached: true },
  });

  // Over-age previous (>15min) AND over-age account quota (>15min but still inside the 90min weekly
  // window): the 5h badge goes neutral, while the weekly badge keeps the account's 70% as a cached mean.
  const overAge = {
    activeEmail: 'active@example.test',
    accounts: [{ id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:00:00Z', windows: [
      { label: 'Gemini Models · 5h', remaining: 42, resetAt: futureReset },
      { label: 'Gemini Models · weekly', remaining: 70, resetAt: futureReset },
    ] } }],
    quotaMonitor: { status: 'unavailable', accountId: 'a1', reason: 'stale', groups: [], previous: {
      checkedAt: '2026-11-26T04:10:00Z',
      groups: [{ name: 'Gemini Models', windows: [
        { label: '5h', remaining: 65, resetAt: null },
        { label: 'weekly', remaining: 90, resetAt: null },
      ] }],
    } },
  };
  const overAgeBadges = sidebarQuotaBadges(overAge, now);
  assert.equal(overAgeBadges.fiveHour.label, '5h --');
  assert.equal(overAgeBadges.fiveHour.tone, 'stale');
  assert.deepEqual(overAgeBadges.overallWeekly, { label: '周 70%', tone: 'ok', cached: true });

  // Reset-crossed cache (observed before a reset that already passed) must not render either badge.
  const resetCrossed = {
    activeEmail: 'active@example.test',
    accounts: [{ id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:25:00Z', windows: [
      { label: 'Gemini Models · 5h', remaining: 42, resetAt: '2026-11-26T04:28:00Z' },
      { label: 'Gemini Models · weekly', remaining: 70, resetAt: '2026-11-26T04:28:00Z' },
    ] } }],
    quotaMonitor: { status: 'unavailable', accountId: 'a1', reason: 'stale', groups: [] },
  };
  const crossedBadges = sidebarQuotaBadges(resetCrossed, now);
  assert.equal(crossedBadges.fiveHour.tone, 'stale');
  assert.deepEqual(crossedBadges.overallWeekly, {
    label: '周 --', tone: 'stale', cached: true, staleReason: '暂无 90 分钟内的全账号有效周读数，待核实',
  });
});

test('keeps the 5h badge neutral for unverified or needsAuth active accounts while the all-account weekly badge still summarises the remaining accounts', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  const accounts = [
    { id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:00:00Z', windows: [
      { label: 'Gemini Models · weekly', remaining: 60, resetAt: futureReset },
    ] } },
    { id: 'a2', email: 'standby@example.test', quota: { fetchedAt: '2026-11-26T04:10:00Z', windows: [
      { label: 'Gemini Models · weekly', remaining: 80, resetAt: futureReset },
    ] } },
  ];

  // activeEmail matches no saved account: the 5h badge disappears (never another account's data),
  // while the weekly badge is all-account and still shows the cached mean (60 + 80) / 2.
  const unverified = {
    activeEmail: 'other@example.test',
    accounts,
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
      { name: 'Gemini Models', state: 'ok', windows: [{ label: '5h', remaining: 50, resetAt: null }] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(unverified, now), {
    fiveHour: null,
    overallWeekly: { label: '周 70%', tone: 'ok', cached: true },
  });

  // Active account needs re-authorization: neutral 5h placeholder; the weekly badge excludes that
  // account and shows only the standby's 80% as the all-account mean.
  const needsAuth = {
    activeEmail: 'active@example.test',
    accounts: [{ ...accounts[0], needsAuth: true }, accounts[1]],
    quotaMonitor: { status: 'unavailable', accountId: 'a1', groups: [] },
  };
  const needsAuthBadges = sidebarQuotaBadges(needsAuth, now);
  assert.equal(needsAuthBadges.fiveHour.label, '5h --');
  assert.equal(needsAuthBadges.fiveHour.tone, 'stale');
  assert.deepEqual(needsAuthBadges.overallWeekly, { label: '周 80%', tone: 'ok', cached: true });
});

test('returns a neutral overallWeekly when no account has a valid weekly window and never fakes 5h from weekly readings', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';

  // Every account only exposes 5h windows: weekly badge disappears, 5h badge stays live.
  const onlyFiveHour = {
    activeEmail: 'active@example.test',
    accounts: [
      { id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:00:00Z', windows: [
        { label: 'Gemini Models · 5h', remaining: 70, resetAt: futureReset },
      ] } },
      { id: 'a2', email: 'standby@example.test', quota: { fetchedAt: '2026-11-26T04:10:00Z', windows: [
        { label: 'Gemini Models · 5h', remaining: 20, resetAt: futureReset },
      ] } },
    ],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
      { name: 'Gemini Models', state: 'ok', windows: [{ label: '5h', remaining: 70, resetAt: futureReset }] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(onlyFiveHour, now), {
    fiveHour: { label: '5h 70%', tone: 'ok' },
    overallWeekly: { label: '周 --', tone: 'stale', cached: true, staleReason: '暂无 90 分钟内的全账号有效周读数，待核实' },
  });

  // A weekly-only report must not masquerade as a 5h reading.
  const weeklyOnly = {
    activeEmail: 'active@example.test',
    accounts: [{ id: 'a1', email: 'active@example.test' }],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
      { name: 'Gemini Models', state: 'ok', windows: [{ label: 'weekly', remaining: 60, resetAt: futureReset }] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(weeklyOnly, now), {
    fiveHour: { label: '5h --', tone: 'stale', cached: true, staleReason: '暂无 15 分钟内的有效缓存读数，待核实' },
    overallWeekly: { label: '周 60%', tone: 'ok' },
  });
});

test('formats sub-1% badges, falls back to non-gemini groups and handles a null snapshot', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';

  const fractional = {
    activeEmail: 'active@example.test',
    accounts: [{ id: 'a1', email: 'active@example.test' }],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
      { name: 'Gemini Models', state: 'low', windows: [
        { label: '5h', remaining: 0.4, resetAt: futureReset },
        { label: 'weekly', remaining: 0.6, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(fractional, now), {
    fiveHour: { label: '5h <1%', tone: 'low' },
    overallWeekly: { label: '周 <1%', tone: 'exhausted' },
  });

  // Zero 5h is exhausted while the fractional weekly average keeps its own tone.
  const zeroFiveHour = {
    ...fractional,
    quotaMonitor: { ...fractional.quotaMonitor, groups: [
      { name: 'Gemini Models', state: 'exhausted', windows: [
        { label: '5h', remaining: 0, resetAt: futureReset },
        { label: 'weekly', remaining: 0.6, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(zeroFiveHour, now).fiveHour, { label: '5h 0%', tone: 'exhausted' });

  // Without any gemini group both badges fall back to the first available group.
  const nonGemini = {
    activeEmail: 'active@example.test',
    accounts: [{ id: 'a1', email: 'active@example.test' }],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt: '2026-11-26T04:29:00Z', groups: [
      { name: 'Claude and GPT models', state: 'ok', windows: [
        { label: '5h', remaining: 30, resetAt: futureReset },
        { label: 'weekly', remaining: 40, resetAt: futureReset },
      ] },
    ] },
  };
  assert.deepEqual(sidebarQuotaBadges(nonGemini, now), {
    fiveHour: { label: '5h 30%', tone: 'ok' },
    overallWeekly: { label: '周 40%', tone: 'ok' },
  });

  assert.deepEqual(sidebarQuotaBadges(null), { fiveHour: null, overallWeekly: null });
});

test('unwraps Paseo RPC Request failed prefixes and trailing transport metadata while still rejecting internal paths, URLs, and colons', () => {
  assert.equal(
    extractSafeControlError(
      new Error('Request failed: 请先关闭所有运行中的 Antigravity 会话后，再更改接管状态。'),
      false,
    ),
    '请先关闭所有运行中的 Antigravity 会话后，再更改接管状态。',
  );
  assert.equal(
    extractSafeControlError(
      new Error('Request failed: 还有正在运行中的 Antigravity 会话，请等待当前回合结束后再更改接管状态。 requestType=plugin.rpc.invoke.request code=handler_error'),
      false,
    ),
    '还有正在运行中的 Antigravity 会话，请等待当前回合结束后再更改接管状态。',
  );
  assert.equal(
    extractSafeControlError(
      new Error('还有正在运行中的 Antigravity 会话，请等待当前回合结束后再更改接管状态。 requestType=plugin.rpc.invoke.request code=handler_error requestId=req_123 status=500'),
      false,
    ),
    '还有正在运行中的 Antigravity 会话，请等待当前回合结束后再更改接管状态。',
  );
  assert.equal(
    extractSafeControlError(
      { message: '  Request failed: Request failed: 当前仍有未完成的切号操作。  ' },
      false,
    ),
    '当前仍有未完成的切号操作。',
  );
  assert.equal(
    extractSafeControlError(new Error('Request failed: Google 返回了另一个账号，原账号授权未更新。'), true),
    'Google 返回了另一个账号，原账号授权未更新。',
  );

  const defaultActionFallback = '没有收到操作回执。正在重新读取主机状态，请核对结果后再操作。';
  const defaultAuthFallback = '主机尚未确认授权结果。请核对账号列表和授权状态。';

  for (const unsafe of [
    new Error('Request failed: 写入 C:\\Users\\test\\config.json 失败 requestType=plugin.rpc.invoke.request code=handler_error'),
    new Error('Request failed: /home/ubuntu/.paseo 权限不足'),
    new Error('Request failed: 状态异常: timeout'),
    new Error('Request failed: 回调 https://accounts.google.com/error'),
    new Error('Request failed: socket hang up requestType=plugin.rpc.invoke.request code=handler_error'),
    new Error(`Request failed: ${'错'.repeat(161)}`),
    null,
  ]) {
    assert.equal(extractSafeControlError(unsafe, false), defaultActionFallback);
    assert.equal(extractSafeControlError(unsafe, true), defaultAuthFallback);
  }
});

test('account health actions use a validated Google link, and temporary failures stay distinct', () => {
  const validation = { id:'v', email:'v@example.test', unavailability:{ kind:'validation-required', reason:'verification required', actionUrl:'https://accounts.google.com/verify' } };
  assert.equal(accountHealthPresentation(validation)?.openLabel,'打开验证页');
  assert.equal(accountHealthPresentation(validation)?.copyLabel,'复制验证链接');
  assert.equal(accountHealthPresentation(validation)?.recheckLabel,'验证后重新检测');
  for (const url of ['http://accounts.google.com/verify','https://accounts.google.com.evil.test/verify',
    'https://owner:password@accounts.google.com/verify','https://127.0.0.1/verify',
    'https://accounts.google.com/verify?access_token=placeholder','https://accounts.google.com/a%0Ab',
    'https://accounts.google.com/' + 'a'.repeat(4100)]) {
    const result = accountHealthPresentation({...validation,unavailability:{...validation.unavailability,actionUrl:url}});
    assert.equal(result?.openLabel,undefined);
    assert.equal(result?.copyLabel,undefined);
    assert.equal(result?.recheckLabel,'重新检测');
  }
  const healthy={id:'h',email:'h@example.test'};
  const snapshot = {
    activeEmail: null,
    accounts:[validation,healthy],
    quotaRefresh:{status:'partial',requestedAt:20,finishedAt:100,accounts:[
      {accountId:'v',status:'failed',reason:'validation-required'},{accountId:'h',status:'failed',reason:'timeout'},
    ]}
  };
  const feedback = quotaRefreshPresentation(snapshot.quotaRefresh,200,{accounts:snapshot.accounts});
  assert.match(feedback?.feedback?.message,/1 个账号需人工验证（已移出候选）/);
  assert.match(feedback?.feedback?.message,/1 个账号本次超时/);
  assert.equal(accountHealthPresentation(healthy),undefined);
});

test('weekly quota and next candidate exclude every real lock, but read-failure accounts stay included', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const group = (remaining) => ({fetchedAt:new Date(now-100).toISOString(), windows:[{label:'Gemini Models · weekly',remaining,resetAt:null}]});
  const kinds=['validation-required','needs-auth','banned','restricted'];
  const unavailable=kinds.map(kind=>({id:kind,email:kind+'@example.test',quota:group(100),unavailability:{kind,reason:'unavailable'}}));
  const healthy={id:'healthy',email:'healthy@example.test',quota:group(60)};
  // A transient read failure is NOT a lock: the account keeps participating in the weekly summary.
  const readFailed={id:'read-failed',email:'read-failed@example.test',quota:group(80),
    readFailure:{kind:'empty-quota',at:now-60_000,streak:1,nextRetryAt:now+15_000}};
  const snapshot={activeEmail:null,phase:'ready',runtimeManaged:true,ready:true,accounts:[healthy,readFailed,...unavailable],
    quotaAutomation:{enabled:true,status:'recommended',recommendedAccountId:'validation-required',standbyAccountId:'banned'}};
  const summary=weeklyQuotaSummaryPresentation(snapshot,now);
  assert.equal(summary?.excludedUnavailable,4);
  assert.equal(summary?.excludedNeedsAuth,1);
  assert.equal(summary?.groups[0]?.remainingPercent,70); // (60 + 80) / 2
  assert.equal(summary?.groups[0]?.includedAccounts,2);
  assert.equal(quotaAutomationPresentation(snapshot)?.nextCandidateAccountId,undefined);
  assert.equal(quotaAutomationPresentation(snapshot)?.recommendedLabel,undefined);
  assert.equal(accountReadFailurePresentation(readFailed)?.badge,'读取暂时失败 · 自动重试中');
  assert.equal(accountReadFailurePresentation(unavailable[0]),undefined);
});

test('sidebar badges follow the active model group and fall back to gemini/first without demand', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const checkedAt = '2026-11-26T04:29:00Z';
  const futureReset = '2026-12-01T10:00:00Z';
  const groups = [
    { name: 'Gemini Models', state: 'ok', windows: [
      { label: '5h', remaining: 80, resetAt: futureReset },
      { label: 'weekly', remaining: 70, resetAt: futureReset },
    ] },
    { name: 'Claude and GPT models', state: 'low', windows: [
      { label: '5h', remaining: 12, resetAt: futureReset },
      { label: 'weekly', remaining: 8, resetAt: futureReset },
    ] },
  ];
  // A standby account with both groups cached inside the 90-minute window joins the weekly mean.
  const standby = { id: 'a2', email: 'standby@example.test', quota: { fetchedAt: '2026-11-26T04:10:00Z', windows: [
    { label: 'Gemini Models · weekly', remaining: 50, resetAt: futureReset },
    { label: 'Claude and GPT models · weekly', remaining: 20, resetAt: futureReset },
  ] } };
  const base = {
    activeEmail: 'active@example.test',
    accounts: [{ id: 'a1', email: 'active@example.test' }, standby],
    quotaMonitor: { status: 'ready', accountId: 'a1', checkedAt, groups },
  };
  // Claude demand: both badges describe the claude-gpt group — the weekly badge averages the
  // active live 8% with the standby's cached 20% ((8 + 20) / 2 = 14), not gemini.
  assert.deepEqual(sidebarQuotaBadges({ ...base, activeQuotaGroups: ['claude-gpt'] }, now), {
    fiveHour: { label: '5h 12%', tone: 'low' },
    overallWeekly: { label: '周 14%', tone: 'low' },
  });
  // Gemini demand and no demand both prefer gemini: (70 + 50) / 2 = 60.
  for (const activeQuotaGroups of [['gemini'], [], undefined]) {
    assert.deepEqual(sidebarQuotaBadges({ ...base, activeQuotaGroups }, now), {
      fiveHour: { label: '5h 80%', tone: 'ok' },
      overallWeekly: { label: '周 60%', tone: 'ok' },
    });
  }
});

test('weekly sidebar badge shows the all-account arithmetic mean rounded from the panel summary, not the active account alone', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const snapshot = {
    activeEmail: 'active@example.test',
    accounts: [
      { id: 'a1', email: 'active@example.test', quota: { fetchedAt: '2026-11-26T04:00:00Z', windows: [
        { label: 'Gemini Models · 5h', remaining: 90, resetAt: null },
        { label: 'Gemini Models · weekly', remaining: 76, resetAt: null },
      ] } },
      { id: 'a2', email: 'standby@example.test', quota: { fetchedAt: '2026-11-26T04:10:00Z', windows: [
        { label: 'Gemini Models · weekly', remaining: 39, resetAt: null },
      ] } },
    ],
    quotaMonitor: null,
  };
  // The active account alone would read 周 76%; the pool mean (76 + 39) / 2 = 57.5 matches the
  // panel's summary value and the badge rounds it the same way (58), flagged as a cached reading.
  const badges = sidebarQuotaBadges(snapshot, now);
  assert.deepEqual(badges.overallWeekly, { label: '周 58%', tone: 'ok', cached: true });
  const summary = weeklyQuotaSummaryPresentation(snapshot, now);
  assert.equal(summary.groups[0].remainingPercent, 57.5);
  assert.equal(summary.groups[0].includedAccounts, 2);
});

test('weekly sidebar badge excludes over-90min and reset-crossed samples, goes neutral without any valid sample, and is null without accounts', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  const sample = (id, remaining, fetchedAt, resetAt = futureReset) => ({
    id, email: `${id}@example.test`,
    quota: { fetchedAt, windows: [{ label: 'Gemini Models · weekly', remaining, resetAt }] },
  });
  const accounts = [
    sample('valid', 60, '2026-11-26T04:10:00Z'),
    sample('overage', 100, new Date(now - WEEKLY_SUMMARY_MAX_AGE_MS - 1_000).toISOString()),
    // Observed before a reset that has already passed: the reading no longer describes this week.
    sample('reset-crossed', 100, '2026-11-26T04:25:00Z', '2026-11-26T04:28:00Z'),
  ];
  // No active login: every account contributes only its own cached weekly sample; the two invalid
  // samples are dropped and the mean is the single valid 60%.
  const badges = sidebarQuotaBadges({ activeEmail: null, accounts }, now);
  assert.equal(badges.fiveHour, null);
  assert.deepEqual(badges.overallWeekly, { label: '周 60%', tone: 'ok', cached: true });

  // Every remaining sample invalid: a neutral badge with the 90-minute reason, never an expired number.
  const allStale = sidebarQuotaBadges({ activeEmail: null, accounts: [accounts[1], accounts[2]] }, now);
  assert.deepEqual(allStale.overallWeekly, {
    label: '周 --', tone: 'stale', cached: true, staleReason: '暂无 90 分钟内的全账号有效周读数，待核实',
  });

  // No accounts at all: there is nothing to summarise, so no weekly badge.
  assert.deepEqual(sidebarQuotaBadges({ activeEmail: null, accounts: [] }, now), { fiveHour: null, overallWeekly: null });
});

test('panel weekly summary excludes samples older than the 90min bound and keeps the included count transparent', () => {
  const now = Date.parse('2026-11-26T04:30:00Z');
  const futureReset = '2026-12-01T10:00:00Z';
  const sample = (id, remaining, ageMs) => ({
    id, email: `${id}@example.test`,
    quota: { fetchedAt: new Date(now - ageMs).toISOString(), windows: [
      { label: 'Gemini Models · weekly', remaining, resetAt: futureReset },
    ] },
  });
  const snapshot = {
    activeEmail: null,
    accounts: [
      sample('fresh', 60, 10 * 60_000),
      sample('edge', 40, WEEKLY_SUMMARY_MAX_AGE_MS),
      sample('overage', 100, WEEKLY_SUMMARY_MAX_AGE_MS + 1_000),
      sample('unknown-time', 100, 0),
    ],
  };
  // Epoch-0 fetchedAt marks unknown observation time and must be excluded as well.
  snapshot.accounts[3].quota.fetchedAt = new Date(0).toISOString();
  const summary = weeklyQuotaSummaryPresentation(snapshot, now);
  assert.equal(summary?.groups[0]?.includedAccounts, 2);
  assert.equal(summary?.groups[0]?.remainingPercent, 50); // (60 + 40) / 2
  assert.equal(summary?.totalAccounts, 4);
  assert.equal(BADGE_CACHE_MAX_AGE_MS, 15 * 60_000);
});

test('P2-C: phase labels cover every public Paseo session status and keep the unknown fallback', async () => {
  const { phaseLabel, phaseLabels } = await import('../client/view-state.ts');
  // Public agent status enum of Paseo (@getpaseo/protocol AgentSnapshotPayload):
  // initializing / idle / running / error / closed. v0.7.9: waiting_permission is NOT a
  // lifecycle status (approvals arrive as attentionReason "permission"); the dead label
  // was removed and the string must now hit the unknown fallback.
  for (const status of ['initializing', 'idle', 'running', 'error', 'closed']) {
    assert.ok(Object.hasOwn(phaseLabels, status), `missing label for session status ${status}`);
    assert.notEqual(phaseLabel(status), '待确认', status);
  }
  assert.equal(phaseLabel('initializing'), '初始化中');
  assert.equal(Object.hasOwn(phaseLabels, 'waiting_permission'), false);
  assert.equal(phaseLabel('waiting_permission'), '待确认');
  assert.equal(phaseLabel('running'), '运行中');
  assert.equal(phaseLabel('some-unknown-phase'), '待确认');
  // Transaction phases keep their labels.
  assert.equal(phaseLabel('switching'), '正在切号');
  assert.equal(phaseLabel('recovery'), '需要恢复');
});

test('P1-B: host-degraded presentation shows the sanitized log tail or 无, and stays hidden when healthy', async () => {
  const { hostHealthPresentation } = await import('../client/view-state.ts');
  assert.equal(hostHealthPresentation({}), undefined);
  assert.equal(hostHealthPresentation({ hostHealth: { degraded: false, consecutiveTemporaryCycles: 0 } }), undefined);
  const withLog = hostHealthPresentation({
    hostHealth: {
      degraded: true, consecutiveTemporaryCycles: 4, since: '2026-12-10T09:00:00.000Z',
      errorLog: { present: true, lines: ['ERROR [email-redacted] client error (Connect)'] },
    },
  });
  assert.ok(withLog);
  assert.match(withLog.title, /主机级降级/);
  assert.match(withLog.detail, /4 轮/);
  assert.equal(withLog.errorLogPresent, true);
  assert.deepEqual(withLog.errorLogLines, ['ERROR [email-redacted] client error (Connect)']);
  const missingLog = hostHealthPresentation({
    hostHealth: { degraded: true, consecutiveTemporaryCycles: 3, errorLog: { present: false, lines: [] } },
  });
  assert.equal(missingLog.errorLogPresent, false);
  assert.deepEqual(missingLog.errorLogLines, []);
  const noLogField = hostHealthPresentation({ hostHealth: { degraded: true, consecutiveTemporaryCycles: 3 } });
  assert.equal(noLogField.errorLogPresent, false);
});

test('P2-D: the automation contract no longer carries the dead evaluating state', async () => {
  const { quotaAutomationPresentation } = await import('../client/view-state.ts');
  const { snapshotSchema } = await import('../shared/contracts.ts');
  const automationShape = snapshotSchema.shape.quotaAutomation.unwrap().shape.status;
  assert.ok(!automationShape.options.includes('evaluating'));
  // A watching automation still presents normally without the removed state.
  const presentation = quotaAutomationPresentation({
    accounts: [], activeEmail: null, phase: 'idle', runtimeManaged: true,
    quotaAutomation: { enabled: true, status: 'watching' },
  }, {});
  assert.equal(presentation.status, 'watching');
});
