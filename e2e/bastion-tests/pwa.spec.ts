import { expect, test as base } from '@playwright/test';
import { type FlakyProxy, startProxy } from './flaky-proxy';

// Pages are opened through the proxy. `request` goes straight to the app
// (baseURL), so /pwa/state still works while the proxy is down.
const test = base.extend<{ network: FlakyProxy }>({
  network: async ({}, use) => {
    const network = await startProxy(4101);
    await use(network);
    await network.close();
  },
});

test.beforeEach(async ({ request }) => {
  expect((await request.get('/pwa/state?reset=1')).ok()).toBe(true);
});

test('the proxy forwards when up and fails page loads when down', async ({ page, network }) => {
  await page.goto(`${network.url}/pwa/public`);
  await expect(page.getByRole('heading', { name: 'Public' })).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(1, 2, 3)');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(4, 5, 6)');

  network.mode('down');
  await expect(page.goto(`${network.url}/pwa/public`)).rejects.toThrow();
});
