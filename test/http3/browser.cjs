// Chromium against h3_server.march: it starts on HTTP/2, moves to HTTP/3 by
// itself (Alt-Svc), and a page it loaded over HTTP/3 opens a WebSocket.
//
//     node browser.cjs PORT SPKI     SPKI: the certificate's key hash, trusted
const { chromium } = require('playwright');
const [, , port, spki] = process.argv;

(async () => {
  const browser = await chromium.launch({ args: [
    '--ignore-certificate-errors-spki-list=' + spki, '--no-proxy-server',
    // For a certificate that no public authority signed, Chromium only speaks
    // HTTP/3 when some origin is forced to. This one is never used.
    '--origin-to-force-quic-on=localhost:1',
    '--host-resolver-rules=MAP localhost 127.0.0.1'] });
  const page = await (await browser.newContext()).newPage();
  const seen = [];
  for (let i = 0; i < 20 && seen.at(-1) !== 'h3'; i++) {
    await page.goto(`https://localhost:${port}/page?${i}`);
    seen.push(await page.evaluate(() => performance.getEntriesByType('navigation')[0].nextHopProtocol));
    await page.waitForTimeout(250);
  }
  await page.waitForFunction(() => document.title !== 'waiting', null, { timeout: 5000 }).catch(() => {});
  const ok = [[seen[0] === 'h2', 'Chromium starts on HTTP/2', seen], [seen.at(-1) === 'h3', '... and moves to HTTP/3', seen],
    [await page.title() === 'open', 'a page loaded over HTTP/3 opens a WebSocket', await page.title()]];
  for (const [good, name, got] of ok) console.log(good ? 'ok   ' + name : `FAIL ${name}: ${got}`);
  await browser.close();
  process.exit(ok.every(([good]) => good) ? 0 : 1);
})().catch((e) => { console.error('FAIL browser: ' + e); process.exit(1); });
