import { chromium } from 'playwright-core';

/**
 * Start one headless browser for the UI gates (dispatch 82-A, fix-79 pattern).
 *
 * playwright-core ships no bundled browser, so the default launch fails on a
 * clean checkout and we fall back to the system Microsoft Edge.
 * `CA_BROWSER_CHANNEL` pins an explicit channel (for example `chrome`).
 * Install with PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 — no browser is downloaded.
 */
export async function launchHeadlessBrowser() {
  const channel = process.env.CA_BROWSER_CHANNEL?.trim();
  if (channel) return chromium.launch({ channel, headless: true });
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    console.warn(`[verify:ui] bundled Chromium unavailable (${reason}); falling back to msedge`);
    return chromium.launch({ channel: 'msedge', headless: true });
  }
}