import { type APIRequestContext, expect, type Page, test as base } from '@playwright/test';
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
    // Stamped, or the worker would delete them as expired if it started again.
    const headers = { 'Bastion-Saved-At': String(Math.floor(Date.now() / 1000)) };
    for (let i = 0; i < 50; i++) await cache.put(`/pwa/filler-${i}`, new Response('filler', { headers }));
  });
  await page.goto(`${network.url}/pwa/public`);
  // The visit moves /pwa/public from the oldest entry to the newest: 50 fillers and
  // the page make 51, so only the first filler goes.
  await expect.poll(async () => {
    const paths = await savedPaths(page, 'bastion-pages');
    return [paths.length, paths[0], paths[paths.length - 1]];
  }).toEqual([50, '/pwa/filler-1', '/pwa/public']);
});

/** The seconds since 1970 at which the page saved for a path was saved, or null. */
function savedAt(page: Page, path: string): Promise<string | null> {
  return page.evaluate(async url => {
    const saved = await (await caches.open('bastion-pages')).match(url, { ignoreVary: true });
    return saved?.headers.get('Bastion-Saved-At') ?? null;
  }, path);
}

test('a saved page expires after the maximum age', async ({ page, network }) => {
  const before = Math.floor(Date.now() / 1000);
  await savePublicPage(page, network);
  const stamp = await savedAt(page, '/pwa/public');
  expect(stamp).toMatch(/^\d+$/);
  expect(Number(stamp)).toBeGreaterThanOrEqual(before);
  expect(Number(stamp)).toBeLessThanOrEqual(Date.now() / 1000);

  /** Save the same page again, as if it had been saved this many days ago. */
  const age = (days: number) => page.evaluate(async seconds => {
    const cache = await caches.open('bastion-pages');
    const saved = (await cache.match('/pwa/public', { ignoreVary: true }))!;
    const headers = new Headers(saved.headers);
    headers.set('Bastion-Saved-At', String(Math.floor(Date.now() / 1000) - seconds));
    await cache.put('/pwa/public', new Response(await saved.text(), { headers }));
  }, days * 24 * 60 * 60);

  await age(29);
  network.mode('down');
  await page.goto(`${network.url}/pwa/public`);
  await expectSavedPublicPage(page);

  await age(30);
  await page.reload();
  await expectOfflinePage(page);
  expect(await savedPaths(page, 'bastion-pages')).not.toContain('/pwa/public');
});

// ── Clearing saved pages ────────────────────────────────────────────

async function clearCookies(page: Page) {
  return (await page.context().cookies()).filter(({ name }) => name === 'bastion_pwa_clear');
}

/** Ask for the saved pages to be deleted, as the server does. */
function askToClear(page: Page) {
  return page.evaluate(() => { document.cookie = 'bastion_pwa_clear=1; Path=/'; });
}

test('the cookie has the next page delete the saved pages, and only those', async ({ page, network }) => {
  await savePublicPage(page, network);
  await askToClear(page);
  await page.goto(`${network.url}/pwa/unmarked`);
  await expect(page.getByRole('heading', { name: 'Unmarked' })).toBeVisible();
  await expect.poll(() => clearCookies(page)).toEqual([]);
  expect(await savedPaths(page, 'bastion-pages')).toEqual([]);
  expect(await savedPaths(page, 'bastion-assets')).toEqual(expect.arrayContaining([STYLE, SHORT_STYLE]));
  expect((await bastionCaches(page)).some(name => name.startsWith('bastion-shell-'))).toBe(true);

  // Pages are saved again from then on.
  await page.goto(`${network.url}/pwa/public`);
  await expect.poll(() => savedPaths(page, 'bastion-pages')).toEqual(['/pwa/public']);
});

test('a saved copy shown offline gives way to the offline page', async ({ page, network }) => {
  await savePublicPage(page, network);
  network.mode('down');
  await page.goto(`${network.url}/pwa/public`);
  await expectSavedPublicPage(page);

  await askToClear(page);
  // The page may reload before goto has seen it load.
  await page.goto(`${network.url}/pwa/public`).catch(() => {});
  await expectOfflinePage(page);
  expect(await savedPaths(page, 'bastion-pages')).toEqual([]);
  expect(await clearCookies(page)).toEqual([]);
});

test('a failed delete leaves the cookie for the next page', async ({ page, network }) => {
  await savePublicPage(page, network);
  await askToClear(page);
  await page.addInitScript(() => {
    if (!location.search.includes('broken')) return;
    CacheStorage.prototype.delete = () => Promise.reject(new Error('delete failed'));
  });
  const warned = page.waitForEvent('console', entry => entry.text().includes('were not deleted'));
  await page.goto(`${network.url}/pwa/unmarked?broken`);
  await warned;
  expect(await clearCookies(page)).toHaveLength(1);
  expect(await savedPaths(page, 'bastion-pages')).toEqual(['/pwa/public']);

  await page.goto(`${network.url}/pwa/unmarked`);
  await expect.poll(() => clearCookies(page)).toEqual([]);
  expect(await savedPaths(page, 'bastion-pages')).toEqual([]);
});

for (const [how, path] of [['clearing the session', '/pwa/sign-out'], ['clear_saved', '/pwa/clear-saved']]) {
  test(`${how} on the server deletes the saved pages`, async ({ page, network, browserName }) => {
    // The fixture runs as production, so this cookie is Secure too.
    test.skip(browserName === 'webkit', 'WebKit drops Secure cookies on http://localhost');
    await savePublicPage(page, network);
    // Not as a page, whose script would act on the cookie before it is seen here.
    const response = await page.request.get(`${network.url}${path}`);
    expect(response.headers()['bastion-offline']).toBeUndefined();
    const [cookie, ...others] = await clearCookies(page);
    expect(others).toEqual([]);
    expect(cookie).toMatchObject({ value: '1', path: '/', httpOnly: false, secure: true, sameSite: 'Lax' });
    expect(await savedPaths(page, 'bastion-pages')).toContain('/pwa/public');

    await page.goto(`${network.url}${path}`);
    await expect.poll(() => savedPaths(page, 'bastion-pages')).toEqual([]);
    // That answer set the cookie again, and its own script may have removed it.
    await page.goto(`${network.url}/pwa/unmarked`);
    await expect.poll(() => clearCookies(page)).toEqual([]);
  });
}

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

/** Load stylesheets into the page, one after another. */
async function loadStyles(page: Page, urls: string[]) {
  await page.evaluate(async hrefs => {
    for (const href of hrefs) {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
      await new Promise(resolve => {
        link.onload = link.onerror = resolve;
        document.head.append(link);
      });
    }
  }, urls);
}

test('a file is saved only when its answer says it may be shared', async ({ page, network }) => {
  const refused = async () => (await savedPaths(page, 'bastion-assets'))
    .filter(path => path.startsWith('/pwa/visitor') || path.startsWith('/pwa/avatar'));
  // The first visit, whose files the worker fetches on its own.
  await page.goto(`${network.url}/pwa/visitor`);
  await expect(page.locator('h1')).toHaveCSS('color', 'rgb(7, 8, 9)');
  await workerReady(page);
  await expect.poll(() => savedPaths(page, 'bastion-pages')).toContain('/pwa/visitor');
  await expect.poll(() => savedPaths(page, 'bastion-assets')).toContain(SHORT_STYLE);

  // The second, whose requests go through the worker.
  await page.goto(`${network.url}/pwa/visitor`);
  await expect(page.locator('h1')).toHaveCSS('color', 'rgb(7, 8, 9)');
  // Once the last file is saved, those requested before it have been dealt with.
  await loadStyles(page, ['/pwa/visitor.css?again', `${SHORT_STYLE}?after`]);
  await expect.poll(() => savedPaths(page, 'bastion-assets')).toContain(`${SHORT_STYLE}?after`);
  expect(await refused()).toEqual([]);

  network.mode('down');
  await page.goto(`${network.url}/pwa/visitor`);
  await expect(page.locator('html')).toHaveAttribute('data-bastion-page', 'saved');
  await expect(page.getByRole('heading', { name: 'Visitor' })).toBeVisible();
});

test('HTML is never saved as an asset', async ({ page, network }) => {
  await savePublicPage(page, network);
  // One answer is HTML and the other CSS. Once the CSS is saved, the HTML,
  // requested before it, has been dealt with too.
  await loadStyles(page, ['/pwa/unmarked?as=style', `${SHORT_STYLE}?after`]);
  await expect.poll(() => savedPaths(page, 'bastion-assets')).toContain(`${SHORT_STYLE}?after`);

  // /pwa/unmarked is also in the fixture's precache list.
  expect((await savedPaths(page, 'bastion-assets')).filter(path => path.startsWith('/pwa/unmarked'))).toEqual([]);
});

// ── Enhanced forms ──────────────────────────────────────────────────

const NETWORK_MESSAGE =
  "Couldn't reach the server, so this may not have been saved. Check your connection and try again.";
const SERVER_MESSAGE = 'The server had a problem, so this may not have been saved. Try again in a moment.';

test.describe('enhanced forms', () => {
  // So that page.route sees every request.
  test.use({ serviceWorkers: 'block' });

  const message = (page: Page) => page.locator('[data-enhance-message][role=alert]');
  const note = (page: Page) => page.getByRole('textbox', { name: 'Note' });
  const save = (page: Page) => page.getByRole('button', { name: 'Save' });

  async function submits(request: APIRequestContext): Promise<string> {
    return (await request.get('/pwa/submits')).text();
  }

  /** Point the fixture's form elsewhere before submitting it. */
  async function setAction(page: Page, action: string) {
    await page.locator('form').evaluate((form, value) => form.setAttribute('action', value), action);
  }

  test('a lost connection keeps the input, and only a new submit sends it', async ({ page, network, request }) => {
    await page.goto(`${network.url}/pwa/form`);
    await note(page).fill('buy milk');

    network.mode('down');
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = page.waitForEvent('requestfailed', r => r.method() === 'POST');
      await save(page).click();
      await failed;
      await expect(save(page)).toBeEnabled();
      await expect(message(page)).toHaveCount(1);
      await expect(message(page)).toHaveText(NETWORK_MESSAGE);
    }
    await expect(page).toHaveURL(`${network.url}/pwa/form`);
    await expect(note(page)).toHaveValue('buy milk');
    await expect(page.locator('form > :first-child')).toHaveAttribute('data-enhance-message');
    expect(await submits(request)).toBe('0');

    network.mode('up');
    await save(page).click();
    await expect(page.locator('#submitted')).toBeVisible();
    await expect(message(page)).toHaveCount(0);
    expect(await submits(request)).toBe('1');
  });

  test('a submit whose reply is lost is not sent again', async ({ page, network, request }) => {
    await page.goto(`${network.url}/pwa/form`);
    await page.route('**/pwa/submit', async route => {
      await route.fetch();
      await route.abort();
    });
    await note(page).fill('once');
    await save(page).click();
    await expect(message(page)).toHaveText(NETWORK_MESSAGE);
    await expect(note(page)).toHaveValue('once');
    await page.waitForTimeout(1_000); // a resubmit would have arrived by now
    expect(await submits(request)).toBe('1');
  });

  test('a server error shows a message, logs the reply and sends nothing again', async ({ page, network, request }) => {
    const errors: string[] = [];
    page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
    await page.goto(`${network.url}/pwa/form`);
    await setAction(page, '/pwa/submit?fail=1');
    await note(page).fill('keep me');
    await save(page).click();
    await expect(message(page)).toHaveText(SERVER_MESSAGE);
    await expect(note(page)).toHaveValue('keep me');
    await expect(save(page)).toBeEnabled();
    await page.waitForTimeout(1_000); // a resubmit would have arrived by now
    expect(await submits(request)).toBe('1');
    expect(errors.join('\n')).toContain('Bad gateway');
  });

  test('cancelling bastion:form-error suppresses the message', async ({ page, network }) => {
    await page.goto(`${network.url}/pwa/form`);
    await page.evaluate(() => {
      document.addEventListener('bastion:form-error', event => {
        event.preventDefault();
        const { reason, status } = (event as CustomEvent).detail;
        document.body.dataset.formError = `${(event.target as Element).tagName} ${reason} ${status}`;
      });
    });
    await setAction(page, '/pwa/submit?fail=1');
    await save(page).click();
    await expect(page.locator('body')).toHaveAttribute('data-form-error', 'FORM server 502');
    await expect(save(page)).toBeEnabled();
    await expect(message(page)).toHaveCount(0);

    network.mode('down');
    await save(page).click();
    await expect(page.locator('body')).toHaveAttribute('data-form-error', 'FORM network 0');
    await expect(message(page)).toHaveCount(0);
  });

  test('a failure while showing the reply is not reported as a network failure', async ({ page, network, request }) => {
    await page.goto(`${network.url}/pwa/form`);
    await page.evaluate(() => {
      Object.assign(window, { Idiomorph: { morph() { throw new Error('morph broke'); } } });
    });
    const thrown = page.waitForEvent('pageerror');
    await save(page).click();
    expect((await thrown).message).toContain('morph broke');
    await expect(save(page)).toBeEnabled();
    await expect(message(page)).toHaveCount(0);
    expect(await submits(request)).toBe('1');
  });

  for (const method of ['get', 'GET']) {
    test(`a form with method="${method}" is submitted by the browser`, async ({ page, network }) => {
      await page.goto(`${network.url}/pwa/get-form`);
      await page.locator('form').evaluate((form, value) => form.setAttribute('method', value), method);
      await page.getByRole('textbox', { name: 'Query' }).fill('a b');
      await page.getByRole('button', { name: 'Search' }).click();
      await expect(page).toHaveURL(`${network.url}/pwa/echo?q=a+b`);
      await expect(page.locator('#echo')).toHaveText('q=a+b');
      await expect(message(page)).toHaveCount(0);
    });
  }

  test('a form with no method is posted by the script', async ({ page, network, request }) => {
    await page.goto(`${network.url}/pwa/form`);
    await page.locator('form').evaluate(form => form.removeAttribute('method'));
    await note(page).fill('private');
    const sent = page.waitForRequest(r => r.url().includes('/pwa/submit'));
    await save(page).click();
    const post = await sent;
    expect(post.method()).toBe('POST');
    expect(post.headers()['x-bastion-enhance']).toBe('1');
    await expect(page.locator('#submitted')).toBeVisible();
    await expect(page).toHaveURL(`${network.url}/pwa/form`);
    expect(await submits(request)).toBe('1');
  });

  test('an element with the id BastionForms does not stop the script', async ({ page, network, request }) => {
    // The browser makes such an element window.BastionForms.
    await page.route('**/pwa/form', async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace('<form', '<div id="BastionForms"></div>\n<form');
      await route.fulfill({ response, body });
    });
    await page.goto(`${network.url}/pwa/form`);
    await expect(page.locator('#BastionForms')).toHaveCount(1);
    await save(page).click();
    await expect(page.locator('#submitted')).toBeVisible();
    await expect(page).toHaveURL(`${network.url}/pwa/form`);
    expect(await submits(request)).toBe('1');
  });

  test('loading the script twice sends a form once', async ({ page, network, request }) => {
    await page.goto(`${network.url}/pwa/form`);
    await page.addScriptTag({ url: '/_bastion/form-enhance.js' });
    await save(page).click();
    await expect(page.locator('#submitted')).toBeVisible();
    await page.waitForTimeout(1_000); // a second submit would have arrived by now
    expect(await submits(request)).toBe('1');
  });

  test('the form stays disabled while a redirect loads', async ({ page, network, request }) => {
    await page.goto(`${network.url}/pwa/form`);
    await setAction(page, '/pwa/submit?redirect=1');
    // The page cannot be queried while the next one loads, so note the button's
    // state as this one goes away.
    await page.evaluate(() => {
      addEventListener('pagehide', () => {
        sessionStorage.setItem('disabled', String(document.querySelector('button')!.disabled));
      });
    });
    // The script cannot read Location, so it loads the action URL. Delay that,
    // as a slow connection would.
    await page.route('**/pwa/submit?redirect=1', async route => {
      if (route.request().method() === 'GET') await new Promise(resolve => setTimeout(resolve, 1_000));
      await route.continue();
    });
    await save(page).click();
    await expect(page.getByText('POST only')).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem('disabled'))).toBe('true');
    expect(await submits(request)).toBe('1');
  });

  test('a form whose action is on another origin is submitted by the browser', async ({ page, network, baseURL }) => {
    await page.goto(`${network.url}/pwa/form`);
    await setAction(page, `${baseURL}/pwa/submit`);
    const sent = page.waitForRequest(r => r.method() === 'POST');
    await save(page).click();
    const post = await sent;
    expect(post.isNavigationRequest()).toBe(true);
    expect(post.headers()['x-bastion-enhance']).toBeUndefined();
    await expect(page.locator('#submitted')).toBeVisible();
    await expect(page).toHaveURL(`${baseURL}/pwa/submit`);
  });
});
