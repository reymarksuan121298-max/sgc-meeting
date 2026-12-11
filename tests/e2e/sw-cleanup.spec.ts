import { expect, test, type BrowserContext, type Page } from '@playwright/test';

function attachErrorCollectors(page: Page, label: string, errors: string[]) {
  page.on('pageerror', (err) => {
    errors.push(`[${label} pageerror] ${err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`[${label} console.error] ${msg.text()}`);
    }
  });
}

test.describe('Stale Service Worker Safeguard E2E', () => {
  test('index.html loopback cleanup unregisters stale service workers on reload', async ({
    browser,
  }) => {
    const runtimeErrors: string[] = [];
    const context: BrowserContext = await browser.newContext({
      permissions: ['camera', 'microphone'],
    });
    const page = await context.newPage();
    attachErrorCollectors(page, 'SW-Index-Cleanup', runtimeErrors);

    try {
      await context.route('**/stale-test-sw.js', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: [
            "self.addEventListener('install', (event) => {",
            '  event.waitUntil(self.skipWaiting());',
            '});',
            "self.addEventListener('activate', (event) => {",
            '  event.waitUntil(self.clients.claim());',
            '});',
          ].join('\n'),
        });
      });

      await page.goto('/');
      await expect(page.getByTestId('lobby-display-name')).toBeVisible();

      const registeredCount = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.register('/stale-test-sw.js');
        if (!reg.active) {
          const worker = reg.installing ?? reg.waiting;
          if (worker) {
            await new Promise<void>((resolve) => {
              const onState = () => {
                if (worker.state === 'activated') {
                  worker.removeEventListener('statechange', onState);
                  resolve();
                }
              };
              worker.addEventListener('statechange', onState);
              if (worker.state === 'activated') {
                worker.removeEventListener('statechange', onState);
                resolve();
              }
            });
          }
        }
        await navigator.serviceWorker.ready;
        const regs = await navigator.serviceWorker.getRegistrations();
        return regs.length;
      });
      expect(registeredCount).toBe(1);

      await page.reload();
      await expect(page.getByTestId('lobby-display-name')).toBeVisible();

      await expect
        .poll(
          async () =>
            page.evaluate(
              async () => (await navigator.serviceWorker.getRegistrations()).length,
            ),
          { timeout: 10_000, intervals: [200] },
        )
        .toBe(0);

      expect(runtimeErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('public/sw.js is served with JS MIME type and self-unregisters without reloading', async ({
    browser,
  }) => {
    const runtimeErrors: string[] = [];
    const context: BrowserContext = await browser.newContext({
      permissions: ['camera', 'microphone'],
    });
    const page = await context.newPage();
    attachErrorCollectors(page, 'SW-Self-Unregister', runtimeErrors);

    try {
      const swResponse = await page.request.get('/sw.js');
      expect(swResponse.status()).toBe(200);
      expect(swResponse.headers()['content-type'] ?? '').toMatch(/javascript/i);

      await page.goto('/');
      await expect(page.getByTestId('lobby-display-name')).toBeVisible();

      // Register /sw.js directly on initial load without reloading / and without awaiting
      // navigator.serviceWorker.ready (which can hang if sw.js unregisters before ready resolves).
      await page.evaluate(async () => {
        await navigator.serviceWorker.register('/sw.js');
      });

      await expect
        .poll(
          async () =>
            page.evaluate(
              async () => (await navigator.serviceWorker.getRegistrations()).length,
            ),
          { timeout: 10_000, intervals: [200] },
        )
        .toBe(0);

      expect(runtimeErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
