/**
 * Real-browser UI E2E for antigravity-accounts (dispatch 82-A, G1 / L1).
 *
 * Runs the REAL plugin components in headless Chromium/Edge with real layout
 * (getBoundingClientRect / getComputedStyle / scrollHeight) and real clicks.
 * The L1 test renders the mobile addSettingsScreen entry inside a faithful
 * Paseo 0.22.1 PageLayout shell and asserts the Yoga auto-height collapse
 * invariant (flexGrow>0 && flexBasis:0 collapses to 0px) plus pixel visibility.
 *
 * RED baseline (before the L1 fix): the settings entry reuses AccountsScreen
 * whose root is ScrollView flex:1 → the invariant + no-nested-ScrollView
 * assertions fail. After the fix the settings entry is an auto-height View.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { launchHeadlessBrowser } from './launch-edge.mjs';
import { createBoundedTeardown } from './teardown.ts';
import { readErrorLogTail } from '../../server/error-log.ts';

const evidenceDir = process.env.CA_EVIDENCE_DIR?.trim() || join(tmpdir(), 'r26-82a-antigravity-evidence');

const bundle = await build({
  entryPoints: ['tests/browser/fixture.jsx'],
  bundle: true,
  write: false,
  format: 'iife',
  jsx: 'automatic',
  sourcemap: 'inline',
  logLevel: 'silent',
  plugins: [{
    name: 'browser-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'browser-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'browser-test' }, async () => ({
        contents: await readFile('tests/browser/host.jsx', 'utf8'),
        loader: 'jsx',
        resolveDir: process.cwd(),
      }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;font-family:system-ui,"Segoe UI",sans-serif}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;

let browser;
let server;
let url;
before(async () => {
  server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await launchHeadlessBrowser();
  await mkdir(evidenceDir, { recursive: true });
});
after(async () => {
  // S1 (dispatch 137-A, SW-01 port): bounded, fault-isolated teardown. A close
  // race never flips the main exit code and never swallows the main failure.
  const teardown = createBoundedTeardown();
  const killBrowser = () => browser?.process()?.kill('SIGKILL');
  if (browser) {
    await teardown.closeWithTimeout('browser.close', async () => {
      try {
        await browser.close();
      } catch (err) {
        try { killBrowser(); } catch { /* process may already be gone */ }
        throw err;
      }
    }, { onTimeout: killBrowser });
  }
  if (server) {
    server.closeAllConnections?.();
    await teardown.closeWithTimeout('server.close', () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  }
  teardown.report('[verify:ui]');
});

async function openPage(pageMode, viewport = { width: 1280, height: 900 }) {
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.setDefaultTimeout(10000);
  await page.goto(`${url}/?page=${pageMode}`);
  await page.waitForFunction(() => Boolean(window.fixture));
  return { page, errors };
}

/** Same three-account live fixture as the structure suite (a2/a3 weekly/5h inverted). */
function liveSnapshot() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const checkedAt = iso(now - 60_000);
  const windows = (fiveHour, weekly) => [
    { label: 'Gemini Models · 5h', remaining: fiveHour, resetAt: iso(now + 3_600_000) },
    { label: 'Gemini Models · weekly', remaining: weekly, resetAt: iso(now + 86_400_000) },
  ];
  return {
    epoch: 'e1', revision: 1,
    activeEmail: 'active@example.test', targetEmail: null,
    phase: 'idle', message: '',
    accounts: [
      { id: 'a1', email: 'active@example.test', label: '主账号', subscriptionTier: 'PRO', quota: { fetchedAt: checkedAt, windows: windows(36, 67) } },
      { id: 'a2', email: 'standby-low@example.test', label: '备用低', subscriptionTier: 'PRO', quota: { fetchedAt: checkedAt, windows: windows(90, 25) } },
      { id: 'a3', email: 'standby-high@example.test', label: '备用高', subscriptionTier: 'PRO', quota: { fetchedAt: checkedAt, windows: windows(10, 85) } },
    ],
    sessions: [], operationId: null, ready: true, runtimeManaged: true,
    activeQuotaGroups: ['gemini'],
    quotaMonitor: {
      status: 'ready', accountId: 'a1', checkedAt,
      groups: [{
        name: 'Gemini Models', state: 'ok',
        windows: [
          { label: '5h', remaining: 36, resetAt: iso(now + 3_600_000) },
          { label: 'weekly', remaining: 67, resetAt: iso(now + 86_400_000) },
        ],
      }],
    },
  };
}
function emptySnapshot() {
  return {
    epoch: 'e1', revision: 2, activeEmail: null, targetEmail: null,
    phase: 'idle', message: '', accounts: [], sessions: [],
    operationId: null, ready: true, runtimeManaged: true,
  };
}
function staleSnapshot() {
  const snap = liveSnapshot();
  snap.revision = 3;
  const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
  for (const account of snap.accounts) account.quota.fetchedAt = old;
  delete snap.quotaMonitor;
  return snap;
}

const seed = (page, snapshot) => page.evaluate((snap) => window.fixture.seedSnapshot(snap), snapshot);
const mount = (page) => page.evaluate(() => window.fixture.mount());
const shot = (page, name) => page.screenshot({ path: join(evidenceDir, name) });

/** Root layout of the plugin component inside the auto-height PageLayout content. */
const settingsRootLayout = (page) => page.evaluate(() => {
  const content = document.querySelector('[data-testid="page-layout-content"]');
  const root = content?.firstElementChild;
  if (!root) return null;
  const cs = getComputedStyle(root);
  const rect = root.getBoundingClientRect();
  return {
    flexGrow: Number(cs.flexGrow), flexShrink: Number(cs.flexShrink), flexBasis: cs.flexBasis,
    height: rect.height, width: rect.width, nestedScrollView: root.dataset.scrollview === 'true',
  };
});

async function assertHeroCardsVisible(page) {
  for (const title of ['当前生效账号', '全账号周剩余额度汇总']) {
    const box = await page.getByText(title, { exact: true }).boundingBox();
    assert.ok(box && box.height > 0 && box.width > 0, `hero card "${title}" must be pixel-visible: ${JSON.stringify(box)}`);
  }
}

test('A3/L1: 移动端设置入口在忠实 PageLayout 壳体内无 flex:1 塌陷，根高度>0 且双英雄卡像素可见', { timeout: 60000 }, async () => {
  const { page, errors } = await openPage('settings', { width: 420, height: 800 });
  // Mobile registration contract: Settings entry exists and Command Center opens it.
  const registrations = await page.evaluate(() => window.fixture.registrationSummary());
  assert.ok(registrations.some((r) => r.api === 'addSettingsScreen' && r.id === 'accounts'), 'mobile must register addSettingsScreen(accounts)');
  assert.ok(registrations.some((r) => r.api === 'addScreen' && r.id === 'accounts'));
  await seed(page, liveSnapshot());
  await mount(page);
  await page.getByText('当前生效账号', { exact: true }).waitFor({ state: 'visible' });

  const layout = await settingsRootLayout(page);
  assert.ok(layout, 'settings entry must render a root inside the PageLayout content');
  // Yoga invariant: inside the auto-height PageLayout content, flexGrow>0 with
  // flexBasis:0 (flex:1) collapses to 0px — the L1 white screen. CSS flexbox has
  // a content-based automatic minimum and cannot reproduce the collapse in
  // pixels, so the computed-style invariant is the authoritative oracle
  // (fix-79 assertNoStaticCollapse precedent).
  assert.ok(!(layout.flexGrow > 0 && layout.flexBasis === '0%'),
    `L1: settings root uses flex:1/flexBasis:0 inside the auto-height PageLayout content — Yoga collapses it to 0px (white screen): ${JSON.stringify(layout)}`);
  assert.equal(layout.nestedScrollView, false, 'settings entry must not nest its own ScrollView; the host PageLayout owns scrolling');
  assert.ok(layout.height > 0, `settings root pixel height must be > 0: ${JSON.stringify(layout)}`);
  await assertHeroCardsVisible(page);
  assert.ok(await page.getByText('active@example.test').first().isVisible());

  // The host scroll container reaches the bottom of the long settings content.
  const scrollInfo = await page.evaluate(() => {
    const body = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    return { scrollHeight: body.scrollHeight, clientHeight: body.clientHeight };
  });
  assert.ok(scrollInfo.scrollHeight > scrollInfo.clientHeight, 'long settings content must overflow the host scroll container');
  await page.evaluate(() => {
    const body = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    body.scrollTop = body.scrollHeight;
  });
  const advanced = page.getByText('高级设置与本机接管详情', { exact: true });
  await advanced.waitFor({ state: 'visible' });
  const advancedBox = await advanced.boundingBox();
  assert.ok(advancedBox && advancedBox.y >= 0 && advancedBox.y + advancedBox.height <= 800, 'bottom content reachable inside the viewport by host scrolling');
  await shot(page, 'settings-entry.png');
  assert.deepEqual(errors, []);
  await page.close();
});

test('A1: 桌面底栏行三态（有池/空池/缓存）单行原生风格，真实点击进账号屏', { timeout: 60000 }, async () => {
  const { page, errors } = await openPage('footer');
  await seed(page, liveSnapshot());
  await mount(page);
  const row = page.getByRole('button', { name: /Antigravity 账号，5h 剩余 36%，wk 剩余 59%/ });
  await row.waitFor({ state: 'visible' });
  const fillsOf = () => page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="sidebar-footer-host"] [role="button"] div')]
      .map((el) => el.style.width).filter((width) => width.endsWith('%')));
  assert.deepEqual((await fillsOf()).sort(), ['36%', '59%'], 'pool state shows both quiet meters');
  const rowBox = await row.boundingBox();
  assert.ok(rowBox.height >= 28, 'single native-style row keeps minHeight 28');
  await shot(page, 'footer-row-pool.png');

  // Empty pool: discoverable title, no meters.
  await page.evaluate((snap) => window.fixture.pushStatus(snap), emptySnapshot());
  await page.getByRole('button', { name: 'Antigravity 账号', exact: true }).waitFor({ state: 'visible' });
  assert.deepEqual(await fillsOf(), [], 'empty pool renders no meters');

  // Two-hour-old cached readings still show numbers (never placeholders).
  await page.evaluate((snap) => window.fixture.pushStatus(snap), staleSnapshot());
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-testid="sidebar-footer-host"] [role="button"]');
    return row && row.getAttribute('aria-label').includes('5h 剩余 36%');
  });
  assert.deepEqual((await fillsOf()).sort(), ['36%', '59%'], 'cached readings keep both meters');

  // Real click opens the accounts screen route.
  await page.getByRole('button', { name: /Antigravity 账号，5h 剩余 36%/ }).click();
  await page.getByText('当前生效账号', { exact: true }).waitFor({ state: 'visible' });
  assert.deepEqual(await page.evaluate(() => window.fixture.openedScreens), [{ screenId: 'accounts' }]);
  const screenHeight = await page.evaluate(() => document.querySelector('[data-testid="screen-host"]').firstElementChild.getBoundingClientRect().height);
  assert.ok(screenHeight > 700, `desktop screen root fills the bounded route (got ${screenHeight})`);
  await assertHeroCardsVisible(page);
  await shot(page, 'footer-click-screen.png');
  assert.deepEqual(errors, []);
  await page.close();
});

test('A2: 账号屏真实点击——刷新额度发 RPC，剩余优先/最早重置排序仅按周额度', { timeout: 60000 }, async () => {
  const { page, errors } = await openPage('screen');
  await seed(page, liveSnapshot());
  await mount(page);
  await page.getByText('备用账号 (2)', { exact: true }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '刷新额度', exact: true }).click();
  await page.waitForFunction(() => window.fixture.controlCalls.some((call) => call.action === 'refresh'));

  const orderOf = () => page.evaluate(() => {
    const texts = [...document.querySelectorAll('[data-testid="screen-host"] span')].map((el) => el.textContent);
    return ['备用低', '备用高'].sort((a, b) => texts.indexOf(a) - texts.indexOf(b));
  });
  assert.deepEqual(await orderOf(), ['备用低', '备用高'], 'default order = saved order');
  await page.getByRole('button', { name: '剩余优先', exact: true }).click();
  await page.waitForFunction(() => {
    const texts = [...document.querySelectorAll('[data-testid="screen-host"] span')].map((el) => el.textContent);
    return texts.indexOf('备用高') < texts.indexOf('备用低');
  });
  assert.deepEqual(await orderOf(), ['备用高', '备用低'], 'remaining-first sorts by WEEKLY quota only (a3 85% > a2 25% despite 5h inversion)');
  await page.getByRole('button', { name: '最早重置', exact: true }).click();
  await page.waitForTimeout(150);
  assert.deepEqual(await orderOf(), ['备用高', '备用低'], 'equal weekly reset times fall back to weekly quota order');
  await page.getByRole('button', { name: '默认', exact: true }).click();
  await page.waitForTimeout(150);
  assert.deepEqual(await orderOf(), ['备用低', '备用高']);
  await shot(page, 'screen-sort.png');
  assert.deepEqual(errors, []);
  await page.close();
});

test('A2: 切号确认 Modal——真实点击取消零 RPC，确认走 control 并更新生效账号', { timeout: 60000 }, async () => {
  const { page, errors } = await openPage('screen');
  await seed(page, liveSnapshot());
  await mount(page);
  await page.getByText('备用账号 (2)', { exact: true }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '切换账号', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '确认切换账号' });
  await dialog.waitFor({ state: 'visible' });
  assert.ok(await dialog.getByText('standby-low@example.test').isVisible());
  assert.equal(await page.evaluate(() => window.fixture.controlCalls.filter((call) => call.action === 'switch').length), 0);
  await shot(page, 'switch-modal.png');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.fixture.controlCalls.filter((call) => call.action === 'switch').length), 0, 'cancel sends zero control RPC');

  await page.getByRole('button', { name: '切换账号', exact: true }).first().click();
  await dialog.waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '确认切换', exact: true }).click();
  await page.waitForFunction(() => window.fixture.controlCalls.some((call) => call.action === 'switch' && call.accountId === 'a2'));
  await dialog.waitFor({ state: 'detached' });
  await page.getByText('standby-low@example.test').first().waitFor({ state: 'visible' });
  assert.deepEqual(errors, []);
  await page.close();
});

test('REQ-07: 离线/缓存降级——断连横幅与离线徽标像素可见，双英雄卡缓存额度不缺失', { timeout: 60000 }, async () => {
  const { page, errors } = await openPage('screen');
  await seed(page, liveSnapshot());
  await mount(page);
  await page.getByText('当前生效账号', { exact: true }).waitFor({ state: 'visible' });

  await page.evaluate(() => {
    window.fixture.failControl('模拟刷新失败');
    window.fixture.failSnapshot('模拟主机断连');
    window.fixture.setSubscriptionStatus('closed');
  });
  await page.getByRole('button', { name: '刷新额度', exact: true }).click();
  const banner = page.getByText('暂时无法同步主机，当前展示最近缓存。', { exact: true });
  await banner.waitFor({ state: 'visible' });
  const bannerBox = await banner.boundingBox();
  assert.ok(bannerBox && bannerBox.height > 0 && bannerBox.width > 0, 'offline/cache banner must be pixel-visible');
  assert.ok(await page.getByText('离线', { exact: true }).isVisible(), 'offline badge visible');
  assert.ok(await page.getByText('模拟刷新失败', { exact: true }).isVisible(), 'action error banner shows the safe message');
  await assertHeroCardsVisible(page);
  assert.ok(await page.getByText('36%').first().isVisible(), 'cached 5h reading retained');
  assert.ok(await page.getByText('剩余 59%').first().isVisible(), 'cached weekly average retained');
  assert.ok(await page.getByText('离线缓存', { exact: true }).isVisible(), 'weekly card marks the offline-cache provenance');
  await shot(page, 'offline-degradation.png');
  assert.deepEqual(errors, []);
  await page.close();
});

test('AG-R1: 主机降级 error.log 面板展示行零主目录——真实漏斗 readErrorLogTail + 真实渲染像素可见', { timeout: 60000 }, async () => {
  const { page, errors } = await openPage('screen');
  // 真实服务端漏斗：临时目录写入含真实主目录路径的 error.log，经 readErrorLogTail 读取面板展示行。
  const dir = await mkdtemp(join(tmpdir(), 'ag-140a-ui-'));
  try {
    await mkdir(join(dir, 'logs'), { recursive: true });
    await writeFile(
      join(dir, 'logs', 'error.log'),
      `2026-12-22T10:00:00.000000000+08:00 ERROR antigravity_tools_lib: lock exhausted at ${join(homedir(), '.antigravity', 'state.json')}\n`,
      'utf8',
    );
    const tail = await readErrorLogTail(dir);
    assert.equal(tail.present, true);
    const snap = liveSnapshot();
    snap.hostHealth = { degraded: true, consecutiveTemporaryCycles: 3, errorLog: tail };
    await seed(page, snap);
    await mount(page);
    await page.getByText('服务端错误日志（脱敏尾部）：', { exact: true }).waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.body.textContent.includes('lock exhausted'));
    const bodyText = await page.evaluate(() => document.body.textContent ?? '');
    assert.ok(!bodyText.includes(homedir()), `面板不得泄漏真实主目录: ${bodyText.slice(0, 400)}`);
    assert.ok(!bodyText.includes(basename(homedir())), `面板不得泄漏 OS 用户名: ${bodyText.slice(0, 400)}`);
    assert.ok(!bodyText.includes(dir), `面板不得泄漏夹具临时路径: ${bodyText.slice(0, 400)}`);
    assert.ok(bodyText.includes('~'), '主目录前缀归一为 ~ 可见');
    const lineBox = await page.getByText(/lock exhausted/).first().boundingBox();
    assert.ok(lineBox && lineBox.height > 0 && lineBox.width > 0, 'error.log 展示行像素可见');
    await shot(page, 'ag-r1-errorlog-redacted.png');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});
