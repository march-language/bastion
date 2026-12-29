/**
 * Bastion Islands Client Runtime
 *
 * Discovers <div data-march-island="ModuleName"> elements in the DOM,
 * opens a single multiplexed WebSocket to the server, and manages
 * island lifecycle (state sync, event dispatch, DOM morphing).
 *
 * Dataflow modes (data-march-dataflow attribute):
 *   "server" — server owns state, no event listeners attached.
 *              State arrives via WebSocket only.
 *   "client" — island owns state, handles events locally.
 *              Optional: wire up data-march-channel for last-write-wins sync.
 *
 * Parent-child binding (data-march-parent / data-march-on-event):
 *   Children dispatch events upward via dispatchToParent().
 *   The runtime walks the data-march-parent chain to find the handler.
 *   There is no global island-to-island message bus.
 *
 * Event attributes (new style, preferred):
 *   data-on-click="MsgName"        → dispatches {tag:"MsgName"} on click
 *   data-on-change="MsgName"       → dispatches {tag:"MsgName",value:...} on change
 *   data-on-input="MsgName"        → dispatches {tag:"MsgName",value:...} on input
 *   data-on-submit="MsgName"       → dispatches {tag:"MsgName",data:{...}} on form submit
 *   data-on-keydown="MsgName"      → dispatches {tag:"MsgName",key:...,value:...} on keydown
 *   data-on-keydown-key="Enter"    → optional key filter for data-on-keydown
 *
 * Legacy event attributes (still supported for backward compatibility):
 *   data-msg="MsgName"
 *   data-msg-input="MsgName"
 *   data-msg-change="MsgName"
 *   data-msg-submit="MsgName"
 *   data-msg-keydown="MsgName"
 *
 * Connection state: <html data-bastion-connection="…"> is "connected",
 * "reconnecting", "offline" (the browser says so) or "closed" (the server
 * closed the socket cleanly). Each change also fires a "bastion:connection"
 * event on document with detail {state}.
 */

(() => {
  'use strict';

  // ── Constants ─────────────────────────────────────────────────

  const WS_PATH = '/_bastion/ws';
  const RECONNECT_BASE_MS = 500;
  const RECONNECT_MAX_MS = 30000;
  const RECONNECT_JITTER = 0.3;
  // Hidden this long, an open socket is replaced: iOS can suspend a page and
  // leave a dead socket that still reads as open.
  const STALE_HIDDEN_MS = 30000;

  // ── Island Instance ─────────────────────────────────────────────

  // A Content-Security-Policy without 'unsafe-inline' blocks a <style> tag, which
  // then has no sheet. It doesn't block sheets that a script builds.
  function adoptIfBlocked(style, css) {
    if (style.sheet || !document.adoptedStyleSheets) return;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }

  class IslandInstance {
    /**
     * @param {HTMLElement} el - The DOM element with data-march-island
     * @param {IslandManager} manager - The owning manager
     */
    constructor(el, manager) {
      this.el = el;
      this.manager = manager;
      this.moduleName = el.dataset.marchIsland;
      this.instanceId = `${this.moduleName}-${manager.nextId()}`;
      this.state = this._parseInitialState(el);
      this.wasmModule = null;
      this.wasmLoading = null;
      this.clientOnly = el.hasAttribute('data-march-client-only');

      // "server" | "client" — default to "client" for backward compat
      this.dataflow = (el.dataset.marchDataflow || 'client').toLowerCase();

      // Optional channel topic for Client-mode sync (last-write-wins)
      this.channelTopic = el.dataset.marchChannel || null;

      // Parent-child relationship
      this.parentId = el.dataset.marchParent || null;
      this.onEvent  = el.dataset.marchOnEvent || null;

      el.dataset.marchInstanceId = this.instanceId;
    }

    /**
     * Safely parse initial state from the element's data attribute.
     * Falls back to empty object on parse failure.
     */
    _parseInitialState(el) {
      const raw = el.dataset.marchState;
      if (!raw) return {};
      try {
        return JSON.parse(raw);
      } catch (e) {
        console.warn(`[bastion] Failed to parse initial state for ${this.moduleName}:`, e);
        return {};
      }
    }

    /**
     * True if this is a Server-mode island (server owns state; no local
     * WASM module is loaded). Server-owned islands can still dispatch
     * DOM events — see dispatch() — the events are sent to the server
     * for authoritative update+render instead of being applied locally.
     */
    isServer() {
      return this.dataflow === 'server';
    }

    /**
     * Called when the server pushes a full state replacement.
     * Server-mode: always apply. Client-mode: apply and re-render.
     * @param {Object} newState
     */
    onStateUpdate(newState) {
      this.state = newState;
      if (this.wasmModule) {
        this.scheduleRerender();
      }
    }

    /**
     * Apply a server `update` frame: rendered HTML and/or new state.
     *
     * With the WASM module loaded the island renders from its own state, so
     * the server HTML would be overwritten by the WASM re-render straight
     * away: skip it and re-render once. A state-only frame answers a message
     * the browser already applied locally (sent with `local: true`), so the
     * DOM is current and only the state snapshot changes.
     * @param {Object} msg - {html?, state, handoff?}
     */
    onServerUpdate(msg) {
      if (msg.state !== undefined) this.state = msg.state;
      if (msg.html === undefined) return;
      if (this.wasmModule) {
        this.scheduleRerender();
      } else {
        this.scheduleMorph(msg.html);
      }
    }

    /**
     * Called when the server sends a "props" update (parent pushed new props).
     * Equivalent to a state update from the parent's perspective.
     * @param {Object} newProps
     */
    onPropsUpdate(newProps) {
      this.state = newProps;
      if (this.wasmModule) {
        this.rerender();
      }
    }

    /**
     * Called when server sends a merge response (CRDT reconciliation).
     * @param {Object} remoteState
     */
    onMerge(remoteState, html) {
      this.state = remoteState;
      if (this.wasmModule) {
        this.wasmModule.merge && this.wasmModule.merge(remoteState);
        this.scheduleRerender();
      } else if (html !== undefined) {
        this.scheduleMorph(html);
      }
    }

    /**
     * Dispatch a user-initiated message from a DOM event.
     *
     * For Client-mode islands:
     *   1. If WASM is loaded, apply update optimistically and re-render.
     *   2. Check if update returned a dispatch tuple {state, dispatch}.
     *      If so, walk up the parent chain and call handle_child_event.
     *   3. If a channel is wired, push state to the channel topic.
     *   4. Also send to the WebSocket server for persistence.
     *
     * For Server-mode islands: there is no local wasmModule, so step 1-3
     * above are skipped naturally (the `if (this.wasmModule)` guard below
     * is false). Only step 4 runs: the message is sent to the server, which
     * runs the authoritative update+render and pushes an "update" message
     * back — handled by onServerUpdate(), independent of
     * wasmModule. This is the "Server-authoritative" pattern from
     * specs/islands.md: update only runs server-side, but the client still
     * originates the event.
     *
     * @param {string|Object} msgPayload
     */
    dispatch(msgPayload) {
      if (this.wasmModule) {
        // Use updateWithCmd if available (islands that return (State, Cmd) tuples).
        // Falls back to plain update() for islands that just return State.
        const { updated, cmd } = this.wasmModule.updateWithCmd
          ? this.wasmModule.updateWithCmd(msgPayload)
          : { updated: this.wasmModule.update(msgPayload), cmd: null };

        if (updated) {
          const html = this.wasmModule.render();
          if (html !== null) this.morph(html);

          // Channel sync (last-write-wins, no CRDT)
          if (this.channelTopic) {
            this.manager.channelPush(this.channelTopic, this.state);
          }
        }

        // Execute any Cmd produced by the island's update function
        if (cmd) {
          executeCmd(this, cmd);
        }
      }

      // A local render can still be synced by islands with server handlers.
      if (!this.clientOnly) {
        const serverMsg = {
          island: this.instanceId,
          type: 'msg',
          payload: msgPayload
        };
        if (this.wasmModule) serverMsg.local = true;
        this.manager.send(serverMsg);
      }

      // Notify any Bastion.onDispatch() listeners registered for this island type
      const listeners = this.manager._dispatchListeners &&
        this.manager._dispatchListeners.get(this.moduleName);
      if (listeners && listeners.length > 0) {
        const snapshot = this.state;
        listeners.forEach(cb => {
          try { cb(this.instanceId, msgPayload, snapshot); } catch (e) {
            console.warn('[bastion] onDispatch listener threw:', e);
          }
        });
      }
    }

    /**
     * Re-render using the WASM module if available.
     */
    rerender() {
      if (this.wasmModule && typeof this.wasmModule.render === 'function') {
        try {
          const html = this.wasmModule.render(this.state);
          this.morph(html);
        } catch (e) {
          console.warn(`[bastion] WASM render failed for ${this.moduleName}:`, e);
        }
      }
    }

    /**
     * Morph the island element's inner DOM to match newHTML.
     * Uses Idiomorph when available, falls back to innerHTML.
     * @param {string} newHTML
     */
    /**
     * Morph to server HTML on the next animation frame. Several pushes for
     * this island inside one frame cost one morph (the last HTML wins); the
     * browser would not paint the intermediate ones anyway. A hidden tab gets
     * no animation frames, so there the morph runs at once.
     * @param {string} newHTML
     */
    scheduleMorph(newHTML) {
      this._pendingHtml = newHTML;
      this._pendingRerender = false;
      this._scheduleFlush();
    }

    /** Re-render via WASM on the next animation frame (coalesced). */
    scheduleRerender() {
      this._pendingHtml = undefined;
      this._pendingRerender = true;
      this._scheduleFlush();
    }

    _scheduleFlush() {
      if (this._flushScheduled) return;
      if (typeof requestAnimationFrame !== 'function' || document.hidden) {
        this._flushPending();
        return;
      }
      this._flushScheduled = true;
      requestAnimationFrame(() => this._flushPending());
    }

    _flushPending() {
      this._flushScheduled = false;
      const html = this._pendingHtml;
      const rerender = this._pendingRerender;
      this._pendingHtml = undefined;
      this._pendingRerender = false;
      if (html !== undefined) {
        this.morph(html);
      } else if (rerender) {
        this.rerender();
      }
    }

    morph(newHTML) {
      // A direct morph supersedes any server HTML still waiting for a frame.
      this._pendingHtml = undefined;
      this._pendingRerender = false;
      if (typeof Idiomorph !== 'undefined' && Idiomorph.morph) {
        Idiomorph.morph(this.el, newHTML, {
          morphStyle: 'innerHTML',
          ignoreActiveValue: true,
          callbacks: {
            // A user-toggled <details> keeps its open state across server pushes.
            // The server may still *add* open; only removals are ignored.
            beforeAttributeUpdated: (attr, node, mutationType) =>
              !(attr === 'open' && mutationType === 'remove' && node.tagName === 'DETAILS')
          }
        });
      } else {
        this.el.innerHTML = newHTML;
      }
    }

    /**
     * Clean up this island instance.
     */
    destroy() {
      if (!this.clientOnly) {
        this.manager.send({
          island: this.instanceId,
          type: 'destroy'
        });
      }
      delete this.el.dataset.marchInstanceId;
    }
  }

  // ── Island Manager ──────────────────────────────────────────────

  class IslandManager {
    constructor() {
      /** @type {Map<string, IslandInstance>} */
      this.instances = new Map();
      this._idCounter = 0;
      /** @type {WebSocket|null} */
      this.ws = null;
      this.wsReady = false;
      /** @type {Array<Object>} - queued while disconnected */
      this.pendingMessages = [];
      /** @type {Array<Object>} - sent this tick, flushed as one frame */
      this._outbox = [];
      this._flushQueued = false;
      this._reconnectAttempts = 0;
      this._reconnectTimer = null;
      /** @type {string|null} - mirrors <html data-bastion-connection> */
      this._connection = null;
      this._offline = false;
      this._serverClosed = false;
      /** @type {number|null} - Date.now() when the page was last hidden */
      this._hiddenSince = null;
      this._observer = null;
      /** @type {IntersectionObserver|null} - watches data-march-hydrate="on-visible" islands */
      this._visibilityObserver = null;
    }

    nextId() {
      return ++this._idCounter;
    }

    // ── Initialization ──────────────────────────────────────────

    init() {
      // A page opened without a network gets no "offline" event.
      if (navigator.onLine === false) {
        this._offline = true;
        this._setConnection('offline');
      }
      this.connectWebSocket();
      this._startVisibilityObserver();
      this.discoverIslands();
      this.bindGlobalEvents();
      this._startObserver();
    }

    /**
     * Scan the DOM for uninitialized island elements and schedule hydration
     * according to the element's data-march-hydrate attribute.
     *
     * Hydration strategies (data-march-hydrate):
     *   (absent)        — hydrate immediately (eager, default)
     *   "lazy"          — hydrate after the page load event (or immediately
     *                     if page is already loaded)
     *   "idle"          — hydrate during the browser's idle period via
     *                     requestIdleCallback (falls back to setTimeout)
     *   "interaction"   — hydrate on first click, focus, or keypress on the
     *                     element or its descendants
     *   "on-visible"    — hydrate when the element scrolls into the viewport
     *                     (IntersectionObserver with 10% threshold)
     *
     * Hydration order: parents before children. DOM order naturally guarantees
     * this for nested islands — querySelectorAll returns nodes in document order,
     * so a parent <div> always appears before its nested children.
     */
    discoverIslands() {
      const elements = document.querySelectorAll('[data-march-island]');
      elements.forEach(el => {
        if (el.dataset.marchInstanceId) return;  // already initialized
        if (el.dataset.marchHydratePending) return;  // already scheduled

        const strategy = (el.dataset.marchHydrate || '').toLowerCase();

        if (!strategy || strategy === 'eager') {
          this._hydrateOne(el);
        } else {
          this._scheduleHydration(el, strategy);
        }
      });
    }

    /**
     * Perform the actual hydration of a single island element.
     * Registers the instance, injects CSS, loads WASM, and notifies the server.
     * @param {HTMLElement} el
     */
    _hydrateOne(el) {
      // Guard: may have been hydrated by a parallel deferred trigger
      if (el.dataset.marchInstanceId) return;

      // Clear the pending marker set by _scheduleHydration
      delete el.dataset.marchHydratePending;

      const instance = new IslandInstance(el, this);
      this.instances.set(instance.instanceId, instance);

      // Inject scoped CSS on first hydration
      this._injectScopedCss(instance);

      if (!instance.clientOnly) this.send(this._initMsg(instance));
      this._loadWasm(instance);
    }

    /**
     * Schedule hydration of an element using the specified strategy.
     * Marks the element as pending so discoverIslands doesn't re-schedule it.
     * @param {HTMLElement} el
     * @param {string} strategy - "lazy" | "idle" | "interaction" | "on-visible"
     */
    _scheduleHydration(el, strategy) {
      el.dataset.marchHydratePending = '1';

      switch (strategy) {
        case 'lazy': {
          // After the page load event (or immediately if already loaded)
          if (document.readyState === 'complete') {
            // Already past load — hydrate on next tick to avoid blocking paint
            setTimeout(() => this._hydrateOne(el), 0);
          } else {
            const onLoad = () => {
              window.removeEventListener('load', onLoad);
              this._hydrateOne(el);
            };
            window.addEventListener('load', onLoad);
          }
          break;
        }

        case 'idle': {
          // Hydrate during the browser's next idle period
          if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(() => this._hydrateOne(el), { timeout: 2000 });
          } else {
            // Safari fallback
            setTimeout(() => this._hydrateOne(el), 200);
          }
          break;
        }

        case 'interaction': {
          // Hydrate on the first user interaction with the element or its children
          const events = ['click', 'focus', 'keypress', 'touchstart', 'pointerdown'];
          const handler = () => {
            events.forEach(evt => el.removeEventListener(evt, handler, true));
            this._hydrateOne(el);
          };
          events.forEach(evt => el.addEventListener(evt, handler, { once: true, capture: true, passive: true }));
          break;
        }

        case 'on-visible': {
          // Hydrate when the element enters the viewport (10% visible threshold)
          if (this._visibilityObserver) {
            this._visibilityObserver.observe(el);
          } else {
            // IntersectionObserver not available — hydrate immediately
            this._hydrateOne(el);
          }
          break;
        }

        default: {
          // Unknown strategy — fall back to eager
          console.warn(`[bastion] Unknown hydration strategy "${strategy}", falling back to eager`);
          this._hydrateOne(el);
        }
      }
    }

    /**
     * Create a shared IntersectionObserver for on-visible island hydration.
     * Hydrates when at least 10% of the island element is visible.
     */
    _startVisibilityObserver() {
      if (this._visibilityObserver) return;
      if (typeof IntersectionObserver === 'undefined') return;

      this._visibilityObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            this._visibilityObserver.unobserve(entry.target);
            this._hydrateOne(entry.target);
          }
        });
      }, { threshold: 0.1 });
    }

    /**
     * Inject an island's scoped CSS into the document <head> on first hydration.
     * Creates a single <style> tag per island module (deduped by id).
     * @param {IslandInstance} instance
     */
    _injectScopedCss(instance) {
      const css = instance.el.dataset.marchIslandCss;
      if (!css) return;

      const styleId = `bastion-css-${instance.moduleName}`;
      if (document.getElementById(styleId)) return;

      const style = document.createElement('style');
      style.id = styleId;
      style.setAttribute('data-bastion-island', instance.moduleName);
      style.textContent = css;
      document.head.appendChild(style);
      adoptIfBlocked(style, css);
    }

    /**
     * Clean up islands whose elements have been removed from the DOM.
     */
    pruneIslands() {
      for (const [id, instance] of this.instances) {
        if (!document.body.contains(instance.el)) {
          instance.destroy();
          this.instances.delete(id);
        }
      }
    }

    // ── WebSocket ───────────────────────────────────────────────

    connectWebSocket() {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }

      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}${WS_PATH}`;

      try {
        this.ws = new WebSocket(url);
      } catch (e) {
        console.warn('[bastion] WebSocket creation failed:', e);
        this._scheduleReconnect();
        return;
      }

      this.ws.onopen = () => {
        this.wsReady = true;
        this._reconnectAttempts = 0;
        this._serverClosed = false;
        this._setConnection('connected');

        // (Re-)register every live island, with its current state and
        // channel, then replay what was queued while disconnected. Queued
        // inits are dropped: the loop below already covers every live island
        // (sending both would make the server render each island twice).
        const batch = [];
        for (const [, instance] of this.instances) {
          if (!instance.clientOnly) batch.push(this._initMsg(instance));
        }
        for (const msg of this.pendingMessages) {
          if (msg.type !== 'init') batch.push(msg);
        }
        for (const msg of this._outbox) {
          if (msg.type !== 'init') batch.push(msg);
        }
        this.pendingMessages = [];
        this._outbox = [];
        this._writeFrame(batch);
      };

      this.ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch (e) {
          console.warn('[bastion] Failed to parse WebSocket message:', e);
          return;
        }
        // The server answers each frame with one frame: a single message, or
        // an array when the frame touched several islands.
        if (Array.isArray(msg)) {
          for (let i = 0; i < msg.length; i++) this._handleMessage(msg[i]);
        } else {
          this._handleMessage(msg);
        }
      };

      this.ws.onclose = (event) => {
        this.wsReady = false;
        if (!event.wasClean) {
          this._scheduleReconnect();
        } else {
          this._serverClosed = true;
          this._setConnection('closed');
        }
      };

      this.ws.onerror = () => {
        // onclose fires after this, triggering reconnection
      };
    }

    /**
     * Handle an incoming WebSocket message from the server.
     * @param {Object} msg
     */
    _handleMessage(msg) {
      if (msg.type === 'ping') {
        this.send({ type: 'pong' });
        return;
      }

      // A channel broadcast: one frame per (topic, module), byte-identical
      // for every subscriber, so it names no island. Apply it to every
      // instance of that module on that topic.
      if (msg.type === 'push') {
        for (const [, inst] of this.instances) {
          if (inst.channelTopic === msg.topic && inst.moduleName === msg.module) {
            inst.onServerUpdate(msg);
          }
        }
        return;
      }

      // Before the instance lookup: an error about a channel_push names no
      // island, and an island may be gone by the time its error arrives.
      if (msg.type === 'error') {
        console.warn(`[bastion] server error for ${msg.island || 'island socket'}:`, msg.payload);
        return;
      }

      const instance = this.instances.get(msg.island);
      if (!instance) return;

      switch (msg.type) {
        case 'update':
          // HTML and state in one frame (state only after a local render).
          instance.onServerUpdate(msg);
          if (msg.handoff) this._loadWasm(instance);
          break;
        case 'state':
          instance.onStateUpdate(msg.payload);
          break;
        case 'props':
          // Parent pushed updated props to this child island
          instance.onPropsUpdate(msg.payload);
          break;
        case 'merge':
          instance.onMerge(msg.payload, msg.html);
          break;
        case 'render':
          // Server-rendered HTML (older servers; current ones send 'update').
          instance.scheduleMorph(msg.payload);
          if (msg.handoff) this._loadWasm(instance);
          break;
        default:
          console.warn(`[bastion] Unknown message type: ${msg.type}`);
      }
    }

    _loadWasm(instance) {
      if (instance.isServer() || instance.wasmModule || instance.wasmLoading ||
          !window.__bastionWasm) return;

      instance.wasmLoading = window.__bastionWasm.loadModule(instance.moduleName)
        .then(wasmMod => {
          if (!wasmMod || !this.instances.has(instance.instanceId)) return;
          instance.wasmModule = wasmMod.instantiate?.(instance.state) ?? wasmMod;
          const html = instance.wasmModule.render(instance.state);
          if (html !== null) instance.morph(html);
        })
        .catch(e => console.warn(`[bastion/wasm] hydration failed for ${instance.moduleName}:`, e))
        .finally(() => { instance.wasmLoading = null; });
    }

    /**
     * The init message for an island: its module, current state and, when
     * present, the channel topic IslandSocket subscribes it to.
     * @param {IslandInstance} instance
     */
    _initMsg(instance) {
      const msg = {
        island: instance.instanceId,
        type: 'init',
        module: instance.moduleName,
        payload: instance.state
      };
      if (instance.channelTopic) msg.channel = instance.channelTopic;
      return msg;
    }

    /**
     * Schedule reconnection with exponential backoff and jitter.
     */
    _scheduleReconnect() {
      this._setConnection('reconnecting');
      if (this._reconnectTimer) return;

      const base = Math.min(
        RECONNECT_BASE_MS * Math.pow(2, this._reconnectAttempts),
        RECONNECT_MAX_MS
      );
      const jitter = base * RECONNECT_JITTER * (Math.random() * 2 - 1);
      const delay = Math.max(0, base + jitter);

      this._reconnectAttempts++;
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        this.connectWebSocket();
      }, delay);
    }

    /**
     * Drop the current socket, whatever its state, and open a new one now.
     * Does nothing after the server has closed the socket cleanly.
     */
    _reconnectNow() {
      if (this._serverClosed) {
        this._setConnection('closed');
        return;
      }
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      this._reconnectAttempts = 0;
      this._hiddenSince = null;

      const old = this.ws;
      if (old) {
        // Handlers first, so closing it cannot schedule a second reconnect.
        old.onopen = old.onmessage = old.onclose = old.onerror = null;
        old.close();
      }
      this.wsReady = false;
      this._setConnection('reconnecting');
      this.connectWebSocket();
    }

    /**
     * Publish the connection state. "offline" wins over "reconnecting" and
     * "closed" until the browser reports "online".
     * @param {'connected'|'offline'|'reconnecting'|'closed'} state
     */
    _setConnection(state) {
      if (this._offline && state !== 'connected') state = 'offline';
      if (state === this._connection) return;
      this._connection = state;
      document.documentElement.setAttribute('data-bastion-connection', state);
      document.dispatchEvent(new CustomEvent('bastion:connection', { detail: { state } }));
    }

    /**
     * Send a message over the WebSocket. Queues if not connected.
     * @param {Object} msg
     */
    send(msg) {
      // Everything sent in one tick (a msg plus its channel_push, a burst of
      // hydrations, a parent's child_event) goes out as ONE frame at the end
      // of the tick: one WebSocket frame, one server read and parse, and one
      // response frame back.
      this._outbox.push(msg);
      if (!this._flushQueued) {
        this._flushQueued = true;
        queueMicrotask(() => this._flushOutbox());
      }
    }

    _flushOutbox() {
      this._flushQueued = false;
      const batch = this._outbox;
      if (batch.length === 0) return;
      this._outbox = [];
      if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
        this._writeFrame(batch);
      } else {
        for (const msg of batch) this.pendingMessages.push(msg);
      }
    }

    /**
     * Write messages as one frame: a bare object for one, an array for more.
     * On failure they are queued for the next connection.
     * @param {Array<Object>} batch
     */
    _writeFrame(batch) {
      if (batch.length === 0) return;
      try {
        this.ws.send(JSON.stringify(batch.length === 1 ? batch[0] : batch));
      } catch (e) {
        for (const msg of batch) this.pendingMessages.push(msg);
      }
    }

    /**
     * Push state to a channel topic for last-write-wins sync.
     * Called after a Client-mode island updates its local state.
     * @param {string} topic
     * @param {Object} state
     */
    channelPush(topic, state) {
      this.send({
        type: 'channel_push',
        topic: topic,
        payload: state
      });
    }

    // ── Parent-child dispatch ───────────────────────────────────

    /**
     * Walk the data-march-parent chain from the given parent ID upward
     * and call handle_child_event on the first ancestor that matches.
     *
     * If the parent's WASM module has handle_child_event, call it locally
     * and re-render the parent. Also send a child_event message to the server
     * so the server-side state stays in sync.
     *
     * If no ancestor handles the event, the event is dropped (no silent
     * propagation to the server, per spec).
     *
     * @param {string} parentId   - Instance ID of the immediate parent
     * @param {string} onEvent    - Event handler name registered on the parent
     * @param {Object} dispatchObj - {event: string, payload: Object}
     */
    dispatchToParent(parentId, onEvent, dispatchObj) {
      const parentInstance = this.instances.get(parentId);
      if (!parentInstance) return;

      // Local WASM handle_child_event (Phase 4+)
      const handledLocally = !!(parentInstance.wasmModule &&
        typeof parentInstance.wasmModule.handle_child_event === 'function');
      if (handledLocally) {
        const eventName = typeof dispatchObj === 'object' ? dispatchObj.event : dispatchObj;
        const payload = typeof dispatchObj === 'object' ? (dispatchObj.payload || {}) : {};
        const newState = parentInstance.wasmModule.handle_child_event(eventName, payload);
        if (newState !== undefined) {
          parentInstance.state = newState;
          parentInstance.rerender();
        }
      }

      // Send to server so server-side parent state stays in sync
      const eventName = typeof dispatchObj === 'object' ? dispatchObj.event : String(dispatchObj);
      const payload   = typeof dispatchObj === 'object' ? (dispatchObj.payload || {}) : {};
      const serverMsg = {
        island: parentId,
        type: 'child_event',
        event: eventName,
        payload: payload
      };
      // Already rendered locally: the server answers with state only.
      if (handledLocally) serverMsg.local = true;
      this.send(serverMsg);
    }

    // ── Event Delegation ────────────────────────────────────────

    /**
     * Bind global event listeners that route DOM events to island dispatches.
     *
     * Supports both new data-on-* attributes and legacy data-msg* attributes.
     */
    bindGlobalEvents() {
      // ── Network and page lifecycle ────────────────────────────
      window.addEventListener('offline', () => {
        this._offline = true;
        this._setConnection('offline');
      });
      window.addEventListener('online', () => {
        this._offline = false;
        this._reconnectNow();
      });
      if (document.visibilityState === 'hidden') this._hiddenSince = Date.now();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this._hiddenSince = Date.now();
          return;
        }
        const stale = this._hiddenSince !== null &&
          Date.now() - this._hiddenSince >= STALE_HIDDEN_MS;
        this._hiddenSince = null;
        // A socket that is already connecting is left to finish.
        const down = !this.ws || this.ws.readyState > WebSocket.OPEN;
        if (stale || down) this._reconnectNow();
      });
      window.addEventListener('pageshow', (e) => {
        if (!e.persisted) return;
        // Restored from the back/forward cache: the browser may have closed
        // the socket itself, so even a clean close is not final here.
        this._serverClosed = false;
        // Nor did the page see "online" or "offline" while it was there.
        this._offline = navigator.onLine === false;
        this._reconnectNow();
      });

      // ── Click ─────────────────────────────────────────────────
      document.addEventListener('click', (e) => {
        // New style: data-on-click
        const onClickEl = e.target.closest('[data-on-click]');
        if (onClickEl) {
          e.preventDefault();
          const instance = this._findIslandForElement(onClickEl);
          if (instance) {
            instance.dispatch({ tag: onClickEl.dataset.onClick });
          }
          return;
        }

        // Legacy: data-msg
        const msgEl = e.target.closest('[data-msg]');
        if (msgEl) {
          e.preventDefault();
          const instance = this._findIslandForElement(msgEl);
          if (instance) {
            let msg = msgEl.dataset.msg;
            try { msg = JSON.parse(msg); } catch (_) { msg = { tag: msg }; }
            instance.dispatch(msg);
          }
        }
      });

      // ── Input ──────────────────────────────────────────────────
      document.addEventListener('input', (e) => {
        const target = e.target;

        // New style: data-on-input
        if (target.dataset.onInput) {
          const instance = this._findIslandForElement(target);
          if (instance) {
            instance.dispatch({ tag: target.dataset.onInput, value: target.value });
          }
          return;
        }

        // Legacy: data-msg-input
        if (target.dataset.msgInput) {
          const instance = this._findIslandForElement(target);
          if (instance) {
            instance.dispatch({ type: target.dataset.msgInput, value: target.value });
          }
        }
      });

      // ── Change ─────────────────────────────────────────────────
      document.addEventListener('change', (e) => {
        const target = e.target;

        // New style: data-on-change
        if (target.dataset.onChange) {
          const instance = this._findIslandForElement(target);
          if (instance) {
            const value = target.type === 'checkbox' ? target.checked : target.value;
            instance.dispatch({ tag: target.dataset.onChange, value: value });
          }
          return;
        }

        // Legacy: data-msg-change
        if (target.dataset.msgChange) {
          const instance = this._findIslandForElement(target);
          if (instance) {
            const value = target.type === 'checkbox' ? target.checked : target.value;
            instance.dispatch({ type: target.dataset.msgChange, value: value });
          }
        }
      });

      // ── Submit ─────────────────────────────────────────────────
      document.addEventListener('submit', (e) => {
        // New style: data-on-submit (on the <form> element)
        const onSubmitForm = e.target.closest('[data-on-submit]');
        if (onSubmitForm) {
          e.preventDefault();
          const formData = new FormData(onSubmitForm);
          const data = Object.fromEntries(formData.entries());
          const instance = this._findIslandForElement(onSubmitForm);
          if (instance) {
            instance.dispatch({ tag: onSubmitForm.dataset.onSubmit, data: data });
          }
          return;
        }

        // Legacy: data-msg-submit
        const msgForm = e.target.closest('[data-msg-submit]');
        if (msgForm) {
          e.preventDefault();
          const formData = new FormData(msgForm);
          const data = Object.fromEntries(formData.entries());
          const instance = this._findIslandForElement(msgForm);
          if (instance) {
            instance.dispatch({ type: msgForm.dataset.msgSubmit, data: data });
          }
        }
      });

      // ── Keydown ────────────────────────────────────────────────
      document.addEventListener('keydown', (e) => {
        const target = e.target;

        // New style: data-on-keydown
        if (target.dataset.onKeydown) {
          const keyFilter = target.dataset.onKeydownKey;
          if (keyFilter && e.key !== keyFilter) return;
          const instance = this._findIslandForElement(target);
          if (instance) {
            instance.dispatch({ tag: target.dataset.onKeydown, key: e.key, value: target.value || '' });
          }
          return;
        }

        // Legacy: data-msg-keydown
        if (target.dataset.msgKeydown) {
          const keyFilter = target.dataset.msgKeydownKey;
          if (keyFilter && e.key !== keyFilter) return;
          const instance = this._findIslandForElement(target);
          if (instance) {
            instance.dispatch({ type: target.dataset.msgKeydown, key: e.key, value: target.value || '' });
          }
        }
      });
    }

    /**
     * Find the IslandInstance that owns a given DOM element.
     * Walks up the DOM to find the nearest enclosing island wrapper.
     * @param {HTMLElement} el
     * @returns {IslandInstance|null}
     */
    _findIslandForElement(el) {
      const islandEl = el.closest('[data-march-island]');
      if (!islandEl || !islandEl.dataset.marchInstanceId) return null;
      return this.instances.get(islandEl.dataset.marchInstanceId) || null;
    }

    // ── MutationObserver ────────────────────────────────────────

    _startObserver() {
      if (this._observer) return;

      let pending = false;
      this._observer = new MutationObserver(() => {
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          this.discoverIslands();
          this.pruneIslands();
        });
      });

      this._observer.observe(document.body, {
        childList: true,
        subtree: true
      });
    }
  }

  // ── Cmd Executor ────────────────────────────────────────────────
  //
  // Interprets the JSON Cmd envelope produced by island update functions
  // (via march_island_update_cmd / march_island_last_cmd WASM exports).
  //
  // Cmd JSON schema — see lib/cmd.march for the canonical type definition.

  /**
   * Execute a single Cmd on behalf of the given IslandInstance.
   * Non-recursive; Batch is handled by iterating the list.
   *
   * @param {IslandInstance} instance
   * @param {Object} cmd        - Parsed cmd JSON, must have a "tag" field
   */
  function executeCmd(instance, cmd) {
    if (!cmd || !cmd.tag) return;

    switch (cmd.tag) {
      // ── No-op ────────────────────────────────────────────────────────
      case 'None':
        break;

      // ── Batch ────────────────────────────────────────────────────────
      case 'Batch':
        if (Array.isArray(cmd.cmds)) {
          cmd.cmds.forEach(c => executeCmd(instance, c));
        }
        break;

      // ── HTTP ─────────────────────────────────────────────────────────
      case 'HttpGet':
        if (cmd.url) {
          fetch(cmd.url, { credentials: 'same-origin' })
            .then(r => r.text())
            .then(body => {
              if (cmd.ref && instance.wasmModule &&
                  typeof instance.wasmModule.exports.march_island_deliver_cmd === 'function') {
                const m = instance.manager;
                const result = { ref: cmd.ref, ok: true, body };
                instance.dispatch(result);
              }
            })
            .catch(err => {
              if (cmd.ref) {
                instance.dispatch({ ref: cmd.ref, ok: false, body: err.message });
              }
            });
        }
        break;

      case 'HttpPost':
        if (cmd.url) {
          fetch(cmd.url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: cmd.body || '',
          })
            .then(r => r.text())
            .then(body => {
              if (cmd.ref) instance.dispatch({ ref: cmd.ref, ok: true, body });
            })
            .catch(err => {
              if (cmd.ref) instance.dispatch({ ref: cmd.ref, ok: false, body: err.message });
            });
        }
        break;

      // ── Timers ───────────────────────────────────────────────────────
      case 'After':
        if (typeof cmd.ms === 'number' && cmd.msg != null) {
          setTimeout(() => instance.dispatch(cmd.msg), cmd.ms);
        }
        break;

      case 'Every':
        if (typeof cmd.ms === 'number' && cmd.msg != null) {
          setInterval(() => instance.dispatch(cmd.msg), cmd.ms);
        }
        break;

      // ── DOM ──────────────────────────────────────────────────────────
      case 'Focus':
        if (cmd.id) {
          const el = document.getElementById(cmd.id);
          if (el && typeof el.focus === 'function') el.focus();
        }
        break;

      case 'Blur':
        if (cmd.id) {
          const el = document.getElementById(cmd.id);
          if (el && typeof el.blur === 'function') el.blur();
        }
        break;

      // ── Navigation ───────────────────────────────────────────────────
      case 'PushUrl':
        if (cmd.path && typeof history.pushState === 'function') {
          history.pushState({}, '', cmd.path);
        }
        break;

      case 'ReplaceUrl':
        if (cmd.path && typeof history.replaceState === 'function') {
          history.replaceState({}, '', cmd.path);
        }
        break;

      // ── localStorage ────────────────────────────────────────────────
      case 'StoreLocal':
        if (cmd.key != null && cmd.value != null) {
          try { localStorage.setItem(cmd.key, cmd.value); } catch (_) {}
        }
        break;

      case 'LoadLocal':
        if (cmd.key != null) {
          let value = null;
          try { value = localStorage.getItem(cmd.key); } catch (_) {}
          if (cmd.ref) {
            instance.dispatch({ ref: cmd.ref, value: value !== null ? value : undefined });
          }
        }
        break;

      case 'RemoveLocal':
        if (cmd.key != null) {
          try { localStorage.removeItem(cmd.key); } catch (_) {}
        }
        break;

      // ── Channel ──────────────────────────────────────────────────────
      case 'ChannelPush':
        if (cmd.event != null && cmd.payload != null && instance.channelTopic) {
          instance.manager.send({
            type: 'channel_push',
            topic: instance.channelTopic,
            event: cmd.event,
            payload: cmd.payload,
          });
        }
        break;

      default:
        console.warn(`[bastion/cmd] unknown Cmd tag: ${cmd.tag}`);
    }
  }

  // ── Boot ────────────────────────────────────────────────────────

  const manager = new IslandManager();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => manager.init());
  } else {
    manager.init();
  }

  // ── Public API ───────────────────────────────────────────────────
  //
  // window.Bastion.getIsland(moduleName) → IslandHandle
  //
  // Allows host-page JS (outside Bastion) to send messages into specific
  // island instances and read their current state snapshots.
  //
  // This is different from the removed window.marchIslands.send global bus —
  // each call targets a named island type, not a broadcast to all islands.
  //
  // Example:
  //   const searchBar = Bastion.getIsland("MyApp.Islands.SearchBar");
  //   searchBar.send({ tag: "SetQuery", value: "new search term" });
  //   const state = searchBar.getState();
  //   console.log(state.results.length);
  //
  //   // All instances of this island type (e.g. multiple on the page):
  //   Bastion.getIsland("MyApp.Islands.Counter").all().forEach(h => {
  //     h.send({ tag: "Reset" });
  //   });

  /**
   * A handle for sending messages to a named island type.
   * Wraps all currently-hydrated instances with that module name.
   */
  class IslandHandle {
    /**
     * @param {string} moduleName
     * @param {IslandManager} mgr
     */
    constructor(moduleName, mgr) {
      this._moduleName = moduleName;
      this._mgr = mgr;
    }

    /** Collect all live instances of this island type. */
    _instances() {
      const result = [];
      for (const [, inst] of this._mgr.instances) {
        if (inst.moduleName === this._moduleName) result.push(inst);
      }
      return result;
    }

    /**
     * Send a JSON-compatible message to all instances of this island type.
     *
     * msg can be:
     *   a plain string         → zero-payload variant, e.g. "Increment"
     *   { tag: "Name" }        → zero-payload variant (tag form)
     *   { tag: "Name", ...kv } → payloaded variant
     *
     * Each instance calls its dispatch() — WASM update + server sync.
     *
     * @param {string|Object} msg
     */
    send(msg) {
      const instances = this._instances();
      if (instances.length === 0) {
        console.warn(`[bastion] Bastion.getIsland("${this._moduleName}").send() — no hydrated instances found`);
        return;
      }
      instances.forEach(inst => inst.dispatch(msg));
    }

    /**
     * Return the current state snapshot of the first (or only) instance.
     * Returns null if no instances are hydrated yet.
     *
     * @returns {Object|null}
     */
    getState() {
      const instances = this._instances();
      return instances.length > 0 ? instances[0].state : null;
    }

    /**
     * Return per-instance handles when multiple instances of the same
     * island type exist on the page.
     *
     * @returns {Array<{instanceId: string, send: Function, getState: Function}>}
     */
    all() {
      return this._instances().map(inst => ({
        instanceId: inst.instanceId,
        el: inst.el,
        send: (msg) => inst.dispatch(msg),
        getState: () => inst.state,
      }));
    }

    /** Number of currently-hydrated instances of this island type. */
    get count() {
      return this._instances().length;
    }
  }

  window.Bastion = {
    /**
     * Get a handle to all instances of a named island type.
     *
     * @param {string} moduleName - PascalCase island module name,
     *   e.g. "MyApp.Islands.SearchBar" or just "SearchBar"
     * @returns {IslandHandle}
     */
    getIsland(moduleName) {
      return new IslandHandle(moduleName, manager);
    },

    /**
     * Register a callback that fires whenever an island of the named type
     * dispatches a message. Useful for observing island activity from host JS.
     *
     * Returns an unsubscribe function.
     *
     * @param {string} moduleName
     * @param {Function} cb - fn(instanceId, msg, state)
     * @returns {Function} unsubscribe
     */
    onDispatch(moduleName, cb) {
      // Store in a manager-level listener map
      if (!manager._dispatchListeners) manager._dispatchListeners = new Map();
      const key = moduleName;
      const listeners = manager._dispatchListeners.get(key) || [];
      listeners.push(cb);
      manager._dispatchListeners.set(key, listeners);
      // Return unsubscribe
      return () => {
        const current = manager._dispatchListeners.get(key) || [];
        manager._dispatchListeners.set(key, current.filter(l => l !== cb));
      };
    },

    /** Version string for runtime detection. */
    version: '0.1.0',
  };

  // Internal debug handle — use window.Bastion for production use.
  window.__bastionIslands = manager;

  // ── Typeahead keyboard navigation ──────────────────────────────────────
  // For a server-owned island containing a text <input> plus a list of result
  // <a href> links (e.g. the package-search dropdown), let the keyboard drive it:
  //   ArrowDown / ArrowUp  — move a highlight through the result links (wraps)
  //   Enter                — follow the highlighted link (or the first result)
  //   Escape               — clear the query + highlight and close the dropdown
  // Purely client-side (no server round-trip) so it stays responsive; the
  // highlight is re-derived from the live DOM on every keystroke, so it survives
  // the server re-rendering the dropdown as the query changes.
  (function typeaheadKeys() {
    var HL_BG = 'rgba(34,211,238,0.12)';
    function islandOf(el) { return el && el.closest ? el.closest('[data-march-island]') : null; }
    function resultLinks(island) {
      return island ? Array.prototype.slice.call(island.querySelectorAll('a[href]')) : [];
    }
    function activeIndex(links) {
      for (var i = 0; i < links.length; i++) {
        if (links[i].getAttribute('data-kbd-active') === '1') return i;
      }
      return -1;
    }
    function setActive(links, idx) {
      for (var i = 0; i < links.length; i++) {
        if (i === idx) {
          links[i].setAttribute('data-kbd-active', '1');
          links[i].style.background = HL_BG;
          if (links[i].scrollIntoView) links[i].scrollIntoView({ block: 'nearest' });
        } else {
          links[i].removeAttribute('data-kbd-active');
          links[i].style.background = '';
        }
      }
    }
    document.addEventListener('keydown', function (e) {
      var t = e.target;
      if (!t || (t.tagName !== 'INPUT' && t.tagName !== 'TEXTAREA')) return;
      var island = islandOf(t);
      if (!island) return;
      var links = resultLinks(island);
      var idx = activeIndex(links);
      if (e.key === 'ArrowDown') {
        if (!links.length) return;
        e.preventDefault();
        setActive(links, idx < 0 ? 0 : (idx + 1) % links.length);
      } else if (e.key === 'ArrowUp') {
        if (!links.length) return;
        e.preventDefault();
        setActive(links, idx <= 0 ? links.length - 1 : idx - 1);
      } else if (e.key === 'Enter') {
        var target = idx >= 0 ? links[idx] : links[0];
        if (target && target.href) { e.preventDefault(); window.location.href = target.href; }
      } else if (e.key === 'Escape') {
        setActive(links, -1);
        if (t.value) { t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); }
        t.blur();
      }
    }, true);
  })();

  // ── Typeahead: click-outside closes the dropdown ───────────────────────
  // The search island renders its result dropdown as the input's next
  // sibling (an absolutely-positioned overlay). A pointerdown anywhere
  // outside the island hides that overlay — the typed text stays put.
  // Focusing back into the input restores it, and the next server re-render
  // (on the next keystroke) rebuilds it fresh. Purely client-side.
  (function typeaheadClickOutside() {
    function overlayOf(island) {
      var input = island.querySelector('input, textarea');
      return input ? input.nextElementSibling : null;
    }
    function hide(island) {
      var o = overlayOf(island);
      if (o) o.style.display = 'none';
      var hl = island.querySelectorAll('a[data-kbd-active]');
      for (var i = 0; i < hl.length; i++) { hl[i].removeAttribute('data-kbd-active'); hl[i].style.background = ''; }
    }
    function show(island) {
      var o = overlayOf(island);
      if (o) o.style.display = '';
    }
    document.addEventListener('pointerdown', function (e) {
      var inside = e.target && e.target.closest ? e.target.closest('[data-march-island]') : null;
      var islands = document.querySelectorAll('[data-march-island]');
      for (var i = 0; i < islands.length; i++) {
        if (islands[i] !== inside) hide(islands[i]);
      }
    }, true);
    document.addEventListener('focusin', function (e) {
      var t = e.target;
      if (!t || (t.tagName !== 'INPUT' && t.tagName !== 'TEXTAREA')) return;
      var island = t.closest ? t.closest('[data-march-island]') : null;
      if (island) show(island);
    }, true);
  })();

})();
