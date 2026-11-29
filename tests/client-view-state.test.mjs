import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountGridSlots, activePrimaryQuotaBadge, activeQuotaPresentation, authorizationCompletion,
  extractSafeControlError, formatConsumed, formatRelativeReset, formatRemaining,
  groupAccountQuotaWindows, isGoogleAuthorizationUrl, quotaAutomationPresentation,
  quotaRefreshPresentation, remainingPercent, selectNewestSnapshot, sortAccountsForDisplay,
  standbyAccountsForDisplay, weeklyQuotaSummaryPresentation,
} from '../client/view-state.ts';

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
  assert.equal(quotaAutomationPresentation(snapshot).canToggle, true);
  assert.equal(quotaAutomationPresentation({ ...snapshot, runtimeManaged: false }).canToggle, false);
  assert.equal(quotaAutomationPresentation({ ...snapshot, phase: 'external-login' }).canToggle, false);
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
    { id: '1', email: 'low@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: 'Gemini Models · 5h', remaining: 15, resetAt: new Date(now + 30 * 60_000).toISOString() }] } },
    { id: '2', email: 'active@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: 'Gemini Models · 5h', remaining: 80, resetAt: new Date(now + 90 * 60_000).toISOString() }] } },
    { id: '3', email: 'high@example.test', quota: { fetchedAt: new Date(now).toISOString(), windows: [{ label: 'Gemini Models · 5h', remaining: 99, resetAt: new Date(now + 60 * 60_000).toISOString() }] } },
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
  });
  assert.deepEqual(badge, { label: '18%', tone: 'low' });
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts: accts,
    quotaMonitor: {
      status: 'ready',
      accountId: '2',
      groups: [{ name: 'Gemini Models', state: 'low', windows: [{ label: '5h', remaining: 5, resetAt: null }, { label: 'weekly', remaining: 60, resetAt: null }] }],
    },
  }), { label: '5%', tone: 'low' });
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts: accts,
    quotaMonitor: {
      status: 'ready',
      accountId: '2',
      groups: [{ name: 'Gemini Models', state: 'exhausted', windows: [{ label: '5h', remaining: 0, resetAt: null }, { label: 'weekly', remaining: 60, resetAt: null }] }],
    },
  }), { label: '0%', tone: 'exhausted' });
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

  // Unavailable with matching previous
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
  }), { label: '65%', tone: 'ok', cached: true });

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
  }), { label: '42%', tone: 'ok', cached: true });

  // Checking / idle still falls back to activeAccount.quota
  assert.deepEqual(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts,
    quotaMonitor: { status: 'checking', groups: [] },
  }), { label: '42%', tone: 'ok', cached: true });

  // Unverified live report or needsAuth active account must return null
  assert.equal(activePrimaryQuotaBadge({
    activeEmail: 'other@example.test',
    accounts,
    quotaMonitor: { status: 'ready', accountId: '2', groups: [{ name: 'Gemini Models', state: 'ok', windows: [{ label: '5h', remaining: 50, resetAt: null }] }] },
  }), null);
  assert.equal(activePrimaryQuotaBadge({
    activeEmail: 'active@example.test',
    accounts: [{ ...accounts[0], needsAuth: true }],
    quotaMonitor: { status: 'unavailable', accountId: '2', groups: [] },
  }), null);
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
