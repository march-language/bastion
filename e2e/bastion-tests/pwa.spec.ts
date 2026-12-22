import { expect, type Page, test as base } from '@playwright/test';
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

test.describe('without the service worker', () => {
  test.use({ serviceWorkers: 'block' });

  test('the proxy forwards when up and fails page loads when down', async ({ page, network }) => {
    await page.goto(`${network.url}/pwa/public`);
    await expect(page.getByRole('heading', { name: 'Public' })).toBeVisible();
    await expect(page.locator('body')).toHaveCSS('color', 'rgb(1, 2, 3)');
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(4, 5, 6)');

    network.mode('down');
    await expect(page.goto(`${network.url}/pwa/public`)).rejects.toThrow();
  });
});

test('a frozen page answers a conditional request with 304', async ({ request }) => {
  await request.get('/pwa/state?freeze=1');
  const first = await request.get('/pwa/public');
  expect(first.status()).toBe(200);
  expect(first.headers()['bastion-offline']).toBe('cache');
  const etag = first.headers()['etag'];
  expect(etag).toBeTruthy();

  const second = await request.get('/pwa/public', { headers: { 'If-None-Match': etag } });
  expect(second.status()).toBe(304);
  expect(second.headers()['bastion-offline']).toBe('cache');

  await request.get('/pwa/state?reset=1');
  const third = await (await request.get('/pwa/public')).text();
  const fourth = await (await request.get('/pwa/public')).text();
  expect(fourth).not.toBe(third);
});

// ── The service worker ──────────────────────────────────────────────

const STYLE = '/pwa/style-aaaaaaaa.css';
const SHORT_STYLE = '/pwa/short.css';

/** The paths saved in a cache. Never creates the cache, as caches.open would. */
function savedPaths(page: Page, cacheName: string): Promise<string[]> {
  return page.evaluate(async name => {
    if (!(await caches.has(name))) return [];
    const requests = await (await caches.open(name)).keys();
    return requests.map(({ url }) => new URL(url).pathname + new URL(url).search);
  }, cacheName);
}

/** The body saved for a path, or null while it is not saved. */
function savedBody(page: Page, path: string, cacheName = 'bastion-pages'): Promise<string | null> {
  return page.evaluate(async ([url, name]) => {
    if (!(await caches.has(name))) return null;
    const saved = await (await caches.open(name)).match(url, { ignoreVary: true });
    return saved ? saved.text() : null;
  }, [path, cacheName]);
}

function bastionCaches(page: Page): Promise<string[]> {
  return page.evaluate(async () => (await caches.keys()).filter(name => name.startsWith('bastion-')));
}

async function workerReady(page: Page) {
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

async function updateWorker(page: Page) {
  await page.evaluate(async () => {
    await (await navigator.serviceWorker.ready).update();
  });
}

/** Visit /pwa/public and wait until it and its two stylesheets are saved. */
async function savePublicPage(page: Page, network: FlakyProxy) {
  await page.goto(`${network.url}/pwa/public`);
  await workerReady(page);
  await expect.poll(() => savedPaths(page, 'bastion-pages')).toContain('/pwa/public');
  await expect.poll(() => savedPaths(page, 'bastion-assets'))
    .toEqual(expect.arrayContaining([STYLE, SHORT_STYLE]));
}

async function expectSavedPublicPage(page: Page) {
  await expect(page.locator('html')).toHaveAttribute('data-bastion-page', 'saved');
  await expect(page.getByRole('heading', { name: 'Public' })).toBeVisible();
}

async function expectOfflinePage(page: Page) {
  await expect(page.getByRole('heading', { name: "You're offline" })).toBeVisible();
}

async function count(page: Page): Promise<number> {
  return Number(await page.locator('#count').textContent());
}

test('the first page visited opens offline from its saved copy, styled', async ({ page, network }) => {
  await savePublicPage(page, network);
  await page.waitForTimeout(2_000); // short.css is fresh in the HTTP cache for 1 s

  network.mode('down');
  await page.goto(`${network.url}/pwa/public`);
  await expectSavedPublicPage(page);
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(1, 2, 3)');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(4, 5, 6)');
});

test('a page that is not marked shows the offline page', async ({ page, network }) => {
  await savePublicPage(page, network);
  await page.goto(`${network.url}/pwa/unmarked`);
  await expect(page.getByRole('heading', { name: 'Unmarked' })).toBeVisible();

  network.mode('down');
  await page.goto(`${network.url}/pwa/unmarked`);
  await expectOfflinePage(page);
});

test('a page rendered for a signed-in visitor is never saved', async ({ page, network, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit drops the Secure session cookie on http://localhost');
  await page.goto(`${network.url}/pwa/signed-in?login=1`);
  await workerReady(page);
  for (let visit = 0; visit < 2; visit++) {
    await page.goto(`${network.url}/pwa/signed-in`);
    await expect(page.locator('#name')).toHaveText('Ada');
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  }
  await savePublicPage(page, network);
  expect((await savedPaths(page, 'bastion-pages')).filter(path => path.startsWith('/pwa/signed-in'))).toEqual([]);

  network.mode('down');
  await page.goto(`${network.url}/pwa/signed-in`);
  await expectOfflinePage(page);
});

test('a stalled network shows the saved copy after 3 seconds, styled, and late replies are saved', async ({ page, network }) => {
  await savePublicPage(page, network);
  const before = await count(page);
  // Mark the saved short.css, to see later that the server's reply replaced it.
  await page.evaluate(async url => {
    const css = 'body { background-color: rgb(4, 5, 6); } /* marked by the test */';
    await (await caches.open('bastion-assets')).put(url, new Response(css, { headers: { 'Content-Type': 'text/css' } }));
  }, SHORT_STYLE);
  await page.waitForTimeout(2_000); // short.css is fresh in the HTTP cache for 1 s

  network.mode('hang');
  const start = Date.now();
  await page.goto(`${network.url}/pwa/public`, { waitUntil: 'commit' });
  await expectSavedPublicPage(page);
  const elapsed = Date.now() - start;
  expect(elapsed).toBeGreaterThanOrEqual(3_000);
  expect(elapsed).toBeLessThan(6_000);
  const shown = await count(page);
  expect(shown).toBeGreaterThanOrEqual(before);

  // short.css is not immutable, so it gets 3 s of its own. It blocks painting until then.
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(4, 5, 6)', { timeout: 4_500 });
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName('first-contentful-paint').length),
    { timeout: 1_000 }).toBe(1);

  network.mode('up');
  await expect.poll(async () => {
    const body = await savedBody(page, '/pwa/public');
    return Number(/id="count">(\d+)</.exec(body ?? '')?.[1]);
  }, { timeout: 10_000 }).toBeGreaterThan(shown);
  await expect.poll(() => savedBody(page, SHORT_STYLE, 'bastion-assets')).not.toContain('marked by the test');
  expect(await savedBody(page, SHORT_STYLE, 'bastion-assets')).toContain('rgb(4, 5, 6)');
});

test('the page comes from the server again when the network returns', async ({ page, network }) => {
  await savePublicPage(page, network);
  network.mode('down');
  await page.goto(`${network.url}/pwa/public`);
  await expectSavedPublicPage(page);
  const saved = await count(page);

  network.mode('up');
  await page.goto(`${network.url}/pwa/public`);
  await expect(page.getByRole('heading', { name: 'Public' })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-bastion-page');
  expect(await count(page)).toBeGreaterThan(saved);
});

test('a page answered with 304 stays saved', async ({ page, network, request, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit has no HTTP cache in a test context, so it never gets a 304');
  await request.get('/pwa/state?freeze=1');
  await savePublicPage(page, network);

  for (let visit = 0; visit < 2; visit++) {
    // Replace the saved copy, so its return shows that the worker handled the reply.
    await page.evaluate(async () => {
      await (await caches.open('bastion-pages')).put('/pwa/public', new Response('replaced by the test'));
    });
    const notModified = () => network.statuses().filter(status => status === 304).length;
    const before = notModified();
    await page.goto(`${network.url}/pwa/public`);
    await expect(page.getByRole('heading', { name: 'Public' })).toBeVisible();
    // Only /pwa/public has an ETag, so a 304 can only be its reply.
    expect(notModified()).toBeGreaterThan(before);
    await expect.poll(() => savedBody(page, '/pwa/public')).toContain('<h1>Public</h1>');
  }
  expect(await savedPaths(page, 'bastion-pages')).toContain('/pwa/public');
});

for (const [answer, state] of [['a 404', 'gone'], ['a redirect', 'login_wall']]) {
  test(`${answer} deletes the saved copy`, async ({ page, network, request }) => {
    await savePublicPage(page, network);
    await request.get(`/pwa/state?${state}=1`);
    await page.goto(`${network.url}/pwa/public`);
    await expect(page.getByRole('heading', { name: state === 'gone' ? 'Gone' : 'Unmarked' })).toBeVisible();
    await expect.poll(() => savedPaths(page, 'bastion-pages')).not.toContain('/pwa/public');

    network.mode('down');
    await page.goto(`${network.url}/pwa/public`);
    await expectOfflinePage(page);
  });
}

test('a precache URL that fails does not stop the worker', async ({ page, network, request }) => {
  expect((await request.get('/pwa/missing.css')).status()).toBe(404);
  await page.goto(`${network.url}/pwa/unmarked`);
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).active?.state))
    .toBe('activated');
  expect(await savedPaths(page, 'bastion-assets')).toContain(STYLE);
});

test('a new worker version replaces the shell and keeps pages and assets', async ({ page, network, request }) => {
  await savePublicPage(page, network);
  const shells = async () => (await bastionCaches(page)).filter(name => name.startsWith('bastion-shell-'));
  const [oldShell, ...others] = await shells();
  expect(oldShell).toBeTruthy();
  expect(others).toEqual([]);

  await request.get('/pwa/state?version=2');
  await updateWorker(page);
  await expect.poll(async () => {
    const names = await shells();
    return names.length === 1 && names[0] !== oldShell;
  }).toBe(true);
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).active?.state))
    .toBe('activated');

  network.mode('down');
  await page.goto(`${network.url}/pwa/public`);
  await expectSavedPublicPage(page);
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(1, 2, 3)');
});

test('the disabled worker removes the caches and itself', async ({ page, network, request }) => {
  await savePublicPage(page, network);
  await request.get('/pwa/state?disable=1');
  await updateWorker(page);
  await expect.poll(() => bastionCaches(page)).toEqual([]);
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
});

test('only the 50 most recently written pages are kept', async ({ page, network }) => {
  await savePublicPage(page, network);
  await page.evaluate(async () => {
    const cache = await caches.open('bastion-pages');
    for (let i = 0; i < 50; i++) await cache.put(`/pwa/filler-${i}`, new Response('filler'));
  });
  await page.goto(`${network.url}/pwa/public`);
  // The visit moves /pwa/public from the oldest entry to the newest: 50 fillers and
  // the page make 51, so only the first filler goes.
  await expect.poll(async () => {
    const paths = await savedPaths(page, 'bastion-pages');
    return [paths.length, paths[0], paths[paths.length - 1]];
  }).toEqual([50, '/pwa/filler-1', '/pwa/public']);
});

test('the offline page is saved as a signed-out visitor sees it', async ({ page, network, request, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit drops the Secure session cookie on http://localhost');
  await request.get('/pwa/state?own_offline=1');
  // Signed in before the worker is installed, which is when it saves the offline page.
  await page.goto(`${network.url}/pwa/signed-in?login=1`);
  await workerReady(page);
  await page.goto(`${network.url}/pwa/offline`);
  await expect(page.locator('#name')).toHaveText('Ada');

  network.mode('down');
  await page.goto(`${network.url}/pwa/never-saved`);
  await expect(page.getByRole('heading', { name: 'Own offline page' })).toBeVisible();
  await expect(page.locator('#name')).toHaveText('nobody');
});

test('HTML is never saved as an asset', async ({ page, network }) => {
  await savePublicPage(page, network);
  // One answer is HTML and the other CSS. Once the CSS is saved, the HTML,
  // requested before it, has been dealt with too.
  await page.evaluate(async urls => {
    for (const href of urls) {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
      await new Promise(resolve => {
        link.onload = link.onerror = resolve;
        document.head.append(link);
      });
    }
  }, ['/pwa/unmarked?as=style', `${SHORT_STYLE}?after`]);
  await expect.poll(() => savedPaths(page, 'bastion-assets')).toContain(`${SHORT_STYLE}?after`);

  // /pwa/unmarked is also in the fixture's precache list.
  expect((await savedPaths(page, 'bastion-assets')).filter(path => path.startsWith('/pwa/unmarked'))).toEqual([]);
});
