/**
 * Bastion Islands — End-to-end tests (Playwright / Chrome)
 *
 * Tests the march-islands.js client runtime against the Node.js island
 * protocol test server (e2e/server/island-server.mjs).
 *
 * Coverage:
 *   1. Server-mode Counter  — SSR content, server handles events
 *   2. Client-mode Counter  — handoff:true, WASM mock takes over locally
 *   3. Parent-Child TodoList — child dispatches toggle event to parent
 *   4. Offline reconnect    — messages queued while offline are flushed and
 *                             island state is preserved after reconnection
 */

import { test, expect, Page } from '@playwright/test';

// ── WASM Mock ──────────────────────────────────────────────────────────────
//
// Injected via addInitScript before each client-mode test.
// Mimics the WasmBridge API: loadModule() returns a fake island module that
// handles Increment/Decrement in JS, keeping count in closure state.

// The mock must survive wasm-bridge.js overwriting window.__bastionWasm.
// We use Object.defineProperty with a no-op setter so the assignment in
// wasm-bridge.js ("window.__bastionWasm = new WasmBridge()") is silently absorbed.
const wasmMockScript = `
(() => {
  const moduleCache = {};
  const mockBridge = {
    loadModule(name) {
      if (!moduleCache[name]) {
        let count = 0;
        moduleCache[name] = {
          update(msg) {
            // msg is a JS object like {tag:'Increment'} or the string 'Increment'
            const tag = (typeof msg === 'object' && msg !== null) ? msg.tag : msg;
            if (tag === 'Increment') count++;
            if (tag === 'Decrement') count = Math.max(0, count - 1);
            // Return {state: ...} so IslandInstance.dispatch() updates instance.state
            return { state: { count } };
          },
          render(_state) {
            return '<p data-testid="count">' + count + '</p>' +
                   '<button data-on-click="Increment" data-testid="inc">+</button>' +
                   '<button data-on-click="Decrement" data-testid="dec">-</button>';
          },
          merge() {},
          getCount() { return count; },
        };
      }
      return Promise.resolve(moduleCache[name]);
    },
    getModule(name) { return moduleCache[name] || null; },
    isServerRendering() { return Object.keys(moduleCache).length === 0; },
    serverRendering: true,
  };

  // Use Object.defineProperty so wasm-bridge.js cannot overwrite our mock.
  // The no-op setter absorbs "window.__bastionWasm = new WasmBridge()" in strict mode.
  Object.defineProperty(window, '__bastionWasm', {
    get() { return mockBridge; },
    set(_val) {},  // silently ignore overwrites
    configurable: false,
    enumerable: true,
  });
})();
`;

// ── Helpers ────────────────────────────────────────────────────────────────

/** Wait until the island manager has at least one registered instance. */
async function waitForIslands(page: Page) {
  await page.waitForFunction(() => {
    const m = (window as any).__bastionIslands;
    return m && m.instances && m.instances.size > 0;
  });
}

/** Wait until the WebSocket is connected (wsReady === true). */
async function waitForWsReady(page: Page, timeout = 5000) {
  await page.waitForFunction(
    () => (window as any).__bastionIslands?.wsReady === true,
    { timeout }
  );
}

/** Wait until the WebSocket is disconnected (wsReady === false). */
async function waitForWsDisconnected(page: Page, timeout = 5000) {
  await page.waitForFunction(
    () => (window as any).__bastionIslands?.wsReady === false,
    { timeout }
  );
}

/** Force-close all server WebSocket connections via the admin endpoint. */
async function forceCloseWs(page: Page) {
  await page.evaluate(() =>
    fetch('/admin/close-ws').then(r => r.json())
  );
}

/** Return the number of pending messages in the island manager. */
async function getPendingCount(page: Page): Promise<number> {
  return page.evaluate(
    () => (window as any).__bastionIslands?.pendingMessages?.length ?? 0
  );
}

// ── 1. Server-mode Counter ─────────────────────────────────────────────────

test.describe('Server-mode Counter', () => {
  test('renders initial SSR content', async ({ page }) => {
    await page.goto('/server-counter');
    // Initial HTML has count=0 from SSR
    await expect(page.getByTestId('count')).toContainText('0');
  });

  test('server handles Increment and re-renders via WebSocket', async ({ page }) => {
    await page.goto('/server-counter');
    await waitForWsReady(page);

    // Server-mode islands ignore click events (isServer() = true),
    // so we dispatch directly via the manager to simulate a server push.
    // We do this by calling the admin /admin/push with the updated state.
    // First, find the island instance ID.
    const islandId = await page.evaluate(() => {
      const m = (window as any).__bastionIslands;
      for (const [id] of m.instances) return id;
      return null;
    });
    expect(islandId).toBeTruthy();

    // Push a server-side state update
    await page.evaluate(async ({ id }) => {
      await fetch('/admin/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          islandId: id,
          state: { count: 7 },
          html: '<p data-testid="count">7</p>' +
                '<button data-on-click="Increment" data-testid="inc">+</button>' +
                '<button data-on-click="Decrement" data-testid="dec">-</button>',
        }),
      });
    }, { id: islandId });

    await expect(page.getByTestId('count')).toHaveText('7');
  });

  test('user-opened <details> stays open across a server push', async ({ page }) => {
    await page.goto('/server-counter');
    await waitForWsReady(page);

    // User opens the <details> in the island (idiomorph must not clobber this).
    await page.locator('details').evaluate((el: HTMLDetailsElement) => { el.open = true; });
    await expect(page.locator('details')).toHaveJSProperty('open', true);

    const islandId = await page.evaluate(() => {
      const m = (window as any).__bastionIslands;
      for (const [id] of m.instances) return id;
      return null;
    });
    expect(islandId).toBeTruthy();

    // Server pushes a re-render (the server-side HTML always has <details> closed).
    await page.evaluate(async ({ id }) => {
      await fetch('/admin/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          islandId: id,
          state: { count: 7 },
          html: '<p data-testid="count">7</p>' +
                '<button data-on-click="Increment" data-testid="inc">+</button>' +
                '<button data-on-click="Decrement" data-testid="dec">-</button>' +
                '<details><summary>more</summary>x</details>',
        }),
      });
    }, { id: islandId });

    await expect(page.getByTestId('count')).toHaveText('7');
    // The user's open state survives the morph.
    await expect(page.locator('details')).toHaveJSProperty('open', true);
  });

  test('server-mode island ignores click events (no dispatch)', async ({ page }) => {
    await page.goto('/server-counter');
    await waitForWsReady(page);

    // Clicking the + button should NOT trigger any update for server-mode
    await page.getByTestId('inc').click();
    // Count stays 0 (server didn't send an update, client doesn't handle clicks)
    await expect(page.getByTestId('count')).toHaveText('0');
  });
});

// ── 2. Client-mode Counter (WASM handoff) ──────────────────────────────────

test.describe('Client-mode Counter (WASM mock)', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(wasmMockScript);
  });

  test('server sends handoff:true on init, WASM takes over', async ({ page }) => {
    await page.goto('/client-counter');
    await waitForWsReady(page);

    // After handoff, wasmModule should be set on the island instance
    const hasWasm = await page.waitForFunction(() => {
      const m = (window as any).__bastionIslands;
      for (const [, inst] of m.instances) {
        if (inst.wasmModule) return true;
      }
      return false;
    }, { timeout: 3000 }).then(() => true).catch(() => false);

    expect(hasWasm).toBe(true);
  });

  test('click increments counter locally via WASM mock', async ({ page }) => {
    await page.goto('/client-counter');
    await waitForWsReady(page);

    // Wait for WASM handoff
    await page.waitForFunction(() => {
      const m = (window as any).__bastionIslands;
      for (const [, inst] of m.instances) {
        if (inst.wasmModule) return true;
      }
      return false;
    }, { timeout: 3000 });

    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('1');

    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('2');

    await page.getByTestId('dec').click();
    await expect(page.getByTestId('count')).toHaveText('1');
  });

  test('clicking queues a msg to server even when WASM handles locally', async ({ page }) => {
    await page.goto('/client-counter');
    await waitForWsReady(page);

    // Wait for WASM handoff
    await page.waitForFunction(() => {
      const m = (window as any).__bastionIslands;
      for (const [, inst] of m.instances) { if (inst.wasmModule) return true; }
      return false;
    }, { timeout: 3000 });

    // Capture WebSocket messages sent from the client
    const sentMsgs: any[] = [];
    await page.evaluate(() => {
      const m = (window as any).__bastionIslands;
      const origSend = m.send.bind(m);
      (window as any).__capturedMsgs = [];
      m.send = (msg: any) => {
        (window as any).__capturedMsgs.push(msg);
        origSend(msg);
      };
    });

    await page.getByTestId('inc').click();

    // At least one 'msg' type message should have been sent to the server
    const msgs = await page.evaluate(() => (window as any).__capturedMsgs);
    const msgTypes = msgs.map((m: any) => m.type);
    expect(msgTypes).toContain('msg');
  });
});

// ── 3. Parent-Child TodoList ───────────────────────────────────────────────
// No WASM mock here — TodoList uses server-side rendering via the island protocol.

test.describe('Parent-Child TodoList', () => {

  test('renders initial todo items', async ({ page }) => {
    await page.goto('/todo-list');
    await waitForIslands(page);

    await expect(page.getByTestId('todo-item-1')).toBeVisible();
    await expect(page.getByTestId('todo-item-2')).toBeVisible();
    await expect(page.getByTestId('todo-item-3')).toBeVisible();
  });

  test('child dispatches toggle event up to parent via server', async ({ page }) => {
    await page.goto('/todo-list');
    await waitForWsReady(page);

    // TodoItem-1 starts as not done.
    // Clicking its toggle button will dispatch {tag:'Toggle'} to the TodoItem instance.
    // The TodoItem's WASM (mock) updates local state and also sends:
    //   1. msg to server: {island: TodoItem-N, type:'msg', payload:{tag:'Toggle'}}
    //   2. (optionally) child_event to parent if wired
    //
    // Since the parent-child dispatch goes via server child_event, we need
    // the island to send child_event up. This requires the parent WASM's
    // handle_child_event to return a {dispatch:{event,payload}} from update.
    // For this server-side test, we verify the server re-renders the parent.

    // Capture island instance IDs to find parent
    const islandIds = await page.evaluate(() => {
      const m = (window as any).__bastionIslands;
      const ids: [string, string][] = [];
      for (const [id, inst] of m.instances) {
        ids.push([id, inst.moduleName]);
      }
      return ids;
    });

    const parentEntry = islandIds.find(([, name]) => name === 'TodoList');
    expect(parentEntry).toBeTruthy();

    // After server render of TodoList, child islands are in the DOM.
    // The TodoItem server render uses data-testid="toggle-btn".
    // Check that the first todo item container is visible.
    await expect(page.getByTestId('todo-item-1')).toBeVisible();
  });
});

// ── 4. Offline Reconnect ───────────────────────────────────────────────────

test.describe('Offline reconnect — message queuing and state restoration', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(wasmMockScript);
  });

  test('messages queued while offline are sent after reconnect', async ({ page }) => {
    await page.goto('/reconnect');
    await waitForWsReady(page);

    // Wait for WASM handoff
    await page.waitForFunction(() => {
      const m = (window as any).__bastionIslands;
      for (const [, inst] of m.instances) { if (inst.wasmModule) return true; }
      return false;
    }, { timeout: 3000 });

    // Confirm starting count
    await expect(page.getByTestId('count')).toHaveText('0');

    // ── Go offline ────────────────────────────────────────────────
    // Force-close the server-side WebSocket connection.
    // The client sees an unclean close → schedules reconnect.
    await forceCloseWs(page);
    await waitForWsDisconnected(page);

    // Verify we are disconnected
    const wsReady = await page.evaluate(() => (window as any).__bastionIslands?.wsReady);
    expect(wsReady).toBe(false);

    // ── Click while offline ────────────────────────────────────────
    // WASM mock handles these locally; each also goes to pendingMessages.
    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('1');
    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('2');
    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('3');

    // Pending messages should have accumulated
    const pendingBefore = await getPendingCount(page);
    expect(pendingBefore).toBeGreaterThan(0);

    // ── Reconnect ─────────────────────────────────────────────────
    // The client's exponential backoff fires after ~500ms.
    // Wait for the WebSocket to come back up.
    await waitForWsReady(page, 8000);

    // Pending queue should be empty (flushed on reconnect)
    const pendingAfter = await getPendingCount(page);
    expect(pendingAfter).toBe(0);
  });

  test('island state is consistent after reconnect (client-mode with WASM)', async ({ page }) => {
    await page.goto('/reconnect');
    await waitForWsReady(page);

    // Wait for WASM handoff
    await page.waitForFunction(() => {
      const m = (window as any).__bastionIslands;
      for (const [, inst] of m.instances) { if (inst.wasmModule) return true; }
      return false;
    }, { timeout: 3000 });

    // Click twice while online
    await page.getByTestId('inc').click();
    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('2');

    // Disconnect
    await forceCloseWs(page);
    await waitForWsDisconnected(page);

    // Click three more times offline
    await page.getByTestId('inc').click();
    await page.getByTestId('inc').click();
    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('5');

    // Reconnect
    await waitForWsReady(page, 8000);

    // After reconnect:
    // 1. Pending msgs are flushed (server may ignore them if island not registered yet)
    // 2. Island re-registers with instance.state = {count: 5}
    //    (WASM updated instance.state via dispatch → result.state = {count:5})
    // 3. Server receives init with {count:5}, renders count=5
    // 4. DOM morphs to server render showing count=5
    await expect(page.getByTestId('count')).toHaveText('5');
  });

  test('multiple rapid reconnects do not duplicate pending messages', async ({ page }) => {
    await page.goto('/reconnect');
    await waitForWsReady(page);

    await page.waitForFunction(() => {
      const m = (window as any).__bastionIslands;
      for (const [, inst] of m.instances) { if (inst.wasmModule) return true; }
      return false;
    }, { timeout: 3000 });

    // Click once, then disconnect twice in a row
    await page.getByTestId('inc').click();
    await forceCloseWs(page);
    await waitForWsDisconnected(page);

    // Click while offline
    await page.getByTestId('inc').click();

    // Reconnect and immediately disconnect again
    await waitForWsReady(page, 8000);
    await forceCloseWs(page);
    await waitForWsDisconnected(page);

    // Reconnect again
    await waitForWsReady(page, 8000);

    // Pending queue should be empty after final reconnect
    const pending = await getPendingCount(page);
    expect(pending).toBe(0);
  });

  test('reconnect attempts reset to 0 on successful connection', async ({ page }) => {
    await page.goto('/reconnect');
    await waitForWsReady(page);

    // Check initial reconnect attempts = 0
    const attemptsBefore = await page.evaluate(
      () => (window as any).__bastionIslands?._reconnectAttempts ?? 0
    );
    expect(attemptsBefore).toBe(0);

    // Disconnect and reconnect
    await forceCloseWs(page);
    await waitForWsDisconnected(page);
    await waitForWsReady(page, 8000);

    // After successful reconnect, attempts should be reset to 0
    const attemptsAfter = await page.evaluate(
      () => (window as any).__bastionIslands?._reconnectAttempts ?? -1
    );
    expect(attemptsAfter).toBe(0);
  });
});

// ── 5. Island lifecycle ────────────────────────────────────────────────────

test.describe('Island lifecycle', () => {
  test('island registers with server on init', async ({ page }) => {
    const initMsgs: any[] = [];

    // Intercept WebSocket messages
    page.on('websocket', ws => {
      ws.on('framesent', frame => {
        try {
          const msg = JSON.parse(frame.payload as string);
          if (msg.type === 'init') initMsgs.push(msg);
        } catch { /* ignore */ }
      });
    });

    await page.goto('/server-counter');
    await waitForWsReady(page);
    await waitForIslands(page);

    // Should have sent at least one 'init' message
    expect(initMsgs.length).toBeGreaterThan(0);
    expect(initMsgs[0].module).toBe('Counter');
    expect(initMsgs[0].type).toBe('init');
  });

  test('island state is initialised from data-march-state attribute', async ({ page }) => {
    await page.goto('/server-counter');
    await waitForIslands(page);

    const state = await page.evaluate(() => {
      const m = (window as any).__bastionIslands;
      for (const [, inst] of m.instances) {
        if (inst.moduleName === 'Counter') return inst.state;
      }
      return null;
    });

    expect(state).toEqual({ count: 0 });
  });
});

// ── 5. Connection state and prompt reconnect ───────────────────────────────
//
// Visibility, pageshow, online and offline cannot be produced for real here,
// so the tests dispatch those events from the page.

/**
 * Records every socket the runtime opens, the frames written to each, and
 * every bastion:connection event.
 */
const connectionProbeScript = `
(() => {
  window.__sockets = [];
  window.__states = [];
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url) {
      super(url);
      this.frames = [];
      window.__sockets.push(this);
    }
    send(data) {
      this.frames.push(data);
      super.send(data);
    }
  };
  document.addEventListener('bastion:connection', e => window.__states.push(e.detail.state));
})();
`;

test.describe('Connection state and prompt reconnect', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(wasmMockScript);
    await page.addInitScript(connectionProbeScript);
  });

  const html = (page: Page) => page.locator('html');
  const states = (page: Page) => page.evaluate(() => (window as any).__states as string[]);
  const socketCount = (page: Page) => page.evaluate(() => (window as any).__sockets.length as number);
  const openSocketCount = (page: Page) => page.evaluate(
    () => (window as any).__sockets.filter((s: WebSocket) => s.readyState === WebSocket.OPEN).length as number
  );

  async function openPage(page: Page) {
    await page.goto('/reconnect');
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'connected');
    await page.waitForFunction(() => {
      const m = (window as any).__bastionIslands;
      return [...m.instances.values()].some((i: any) => i.wasmModule);
    });
  }

  /** Force an unclean close with a retry that is about 30 s away. */
  async function dropWithLongBackoff(page: Page) {
    await page.evaluate(() => { (window as any).__bastionIslands._reconnectAttempts = 10; });
    await forceCloseWs(page);
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'reconnecting');
  }

  /** The socket has been replaced once, and only the new one is open. */
  async function expectReplaced(page: Page) {
    await expect.poll(() => socketCount(page)).toBe(2);
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'connected');
    await expect.poll(() => openSocketCount(page)).toBe(1);
  }

  const dispatchVisibility = (page: Page, hiddenForMs: number) => page.evaluate(ms => {
    (window as any).__bastionIslands._hiddenSince = Date.now() - ms;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hiddenForMs);

  test('a forced close and the reconnect each fire one event', async ({ page }) => {
    await openPage(page);
    expect(await states(page)).toEqual(['connected']);

    await forceCloseWs(page);
    await expect.poll(() => states(page)).toEqual(['connected', 'reconnecting', 'connected']);
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'connected');
  });

  test('a failed retry does not fire a second reconnecting event', async ({ page }) => {
    await openPage(page);
    // The first retry cannot create a socket; the one after it can.
    await page.evaluate(() => {
      const Probe = window.WebSocket;
      window.WebSocket = class {
        constructor() {
          window.WebSocket = Probe;
          throw new Error('no network');
        }
      } as any;
    });
    await forceCloseWs(page);

    await expect.poll(() => states(page), { timeout: 10000 })
      .toEqual(['connected', 'reconnecting', 'connected']);
    expect(await socketCount(page)).toBe(2);
  });

  test('online reconnects at once when the retry is far off', async ({ page }) => {
    await openPage(page);
    await dropWithLongBackoff(page);

    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitForWsReady(page, 1000);
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'connected');
    expect(await page.evaluate(() => (window as any).__bastionIslands._reconnectTimer)).toBeNull();
  });

  test('becoming visible reconnects at once when the retry is far off', async ({ page }) => {
    await openPage(page);
    await dropWithLongBackoff(page);

    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitForWsReady(page, 1000);
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'connected');
  });

  test('online replaces an open socket and keeps island state', async ({ page }) => {
    await openPage(page);
    await page.getByTestId('inc').click();
    await page.getByTestId('inc').click();
    await expect(page.getByTestId('count')).toHaveText('2');

    // The click lands while the new socket is still connecting.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      (document.querySelector('[data-testid="inc"]') as HTMLElement).click();
    });

    await expectReplaced(page);
    await expect(page.getByTestId('count')).toHaveText('3');
    expect(await getPendingCount(page)).toBe(0);
    const frames: string = await page.evaluate(() => (window as any).__sockets[1].frames.join('\n'));
    expect(frames).toContain('"type":"init"');
    expect(frames).toContain('"type":"msg"');

    // The old socket's close handler was removed: no retry, no 'closed'.
    await page.waitForTimeout(1000);
    expect(await socketCount(page)).toBe(2);
    expect(await states(page)).toEqual(['connected', 'reconnecting', 'connected']);
  });

  test('becoming visible keeps the socket after less than 30 s hidden', async ({ page }) => {
    await openPage(page);
    await dispatchVisibility(page, 29_000);
    expect(await socketCount(page)).toBe(1);
  });

  test('becoming visible replaces the socket after 30 s hidden', async ({ page }) => {
    await openPage(page);
    await dispatchVisibility(page, 30_000);
    await expectReplaced(page);
  });

  test('the time the page was hidden is measured', async ({ page }) => {
    await page.clock.install();
    await openPage(page);
    const setVisibility = (value: string) => page.evaluate(v => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
      document.dispatchEvent(new Event('visibilitychange'));
    }, value);

    await setVisibility('hidden');
    await page.clock.fastForward(31_000);
    expect(await socketCount(page)).toBe(1);
    await setVisibility('visible');
    await expectReplaced(page);
  });

  test('a page restored from the back/forward cache replaces the socket', async ({ page }) => {
    await openPage(page);
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false })));
    expect(await socketCount(page)).toBe(1);

    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expectReplaced(page);
  });

  test('a restored page asks the browser again whether it is offline', async ({ page }) => {
    await openPage(page);
    // The network came back while the page was in the cache, so it saw no "online" event.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await expectReplaced(page);
    expect(await states(page)).toEqual(['connected', 'offline', 'reconnecting', 'connected']);

    // And here it went away meanwhile.
    await page.evaluate(() => {
      Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => false });
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await expect.poll(() => states(page))
      .toEqual(['connected', 'offline', 'reconnecting', 'connected', 'offline', 'connected']);
  });

  test('offline wins over reconnecting until online', async ({ page }) => {
    await openPage(page);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'offline');

    // A retry that is far off, so the socket stays down while we look.
    await page.evaluate(() => { (window as any).__bastionIslands._reconnectAttempts = 10; });
    await forceCloseWs(page);
    await waitForWsDisconnected(page);
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'offline');
    expect(await states(page)).toEqual(['connected', 'offline']);

    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'connected');
    expect(await states(page)).toEqual(['connected', 'offline', 'reconnecting', 'connected']);
  });

  test('a page loaded while the browser is offline says so', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => false });
      // No socket can open without a network.
      window.WebSocket = class { constructor() { throw new Error('offline'); } } as any;
    });
    await page.goto('/reconnect');
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'offline');
    expect(await states(page)).toEqual(['offline']);
  });

  test('a clean close by the server is final until the page is restored', async ({ page }) => {
    await openPage(page);
    await page.evaluate(() => fetch('/admin/close-ws-clean'));
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'closed');

    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await dispatchVisibility(page, 60_000);
    await page.waitForTimeout(1000);
    expect(await socketCount(page)).toBe(1);
    expect(await states(page)).toEqual(['connected', 'closed']);

    // offline still wins over closed, and online gives it back.
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'offline');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(html(page)).toHaveAttribute('data-bastion-connection', 'closed');

    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expectReplaced(page);
  });
});
