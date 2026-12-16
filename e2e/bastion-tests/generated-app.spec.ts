import { expect, test } from '@playwright/test';

test('the generated counter renders on the server and updates over WebSocket', async ({ page, request }) => {
  const html = await (await request.get('/')).text();
  expect(html).toContain('<span class="count">0</span>');

  const sentFrames: Array<string | Buffer> = [];
  page.on('websocket', socket => {
    socket.on('framesent', frame => sentFrames.push(frame.payload));
  });
  const wasmRequests: string[] = [];
  page.on('request', request => {
    if (request.url().endsWith('.wasm')) wasmRequests.push(request.url());
  });

  await page.goto('/');
  const counter = page.locator('[data-march-island="Counter"][data-march-dataflow="server"]');
  await expect(counter.locator('.count')).toHaveText('0');
  await counter.getByRole('button', { name: '+', exact: true }).click();
  await expect(counter.locator('.count')).toHaveText('1');
  expect(sentFrames.some(frame => frame.toString().includes('Increment'))).toBe(true);
  expect(wasmRequests).toEqual([]);
});

test('compiled client islands hydrate and keep independent state', async ({ page, context }) => {
  const wasm = page.waitForResponse(response =>
    /\/_bastion\/islands\/client_counter-[a-f0-9]{8}\.wasm$/.test(response.url()));
  await page.goto('/client-islands.html');
  const response = await wasm;
  expect(response.ok()).toBe(true);
  expect(response.headers()['content-type']).toContain('application/wasm');

  const first = page.locator('#first').getByRole('button');
  const second = page.locator('#second').getByRole('button');
  await expect(first).toHaveText('Count: 0');
  await expect(second).toHaveText('Count: 10');

  await context.setOffline(true);
  await first.click();
  await expect(first).toHaveText('Count: 1');
  await second.click();
  await expect(second).toHaveText('Count: 11');
  await first.click();
  await expect(first).toHaveText('Count: 2');
  await expect(second).toHaveText('Count: 11');
});
