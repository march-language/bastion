// form_enhance_host.mjs — the browser operations form_enhance.march uses.
//
// Each export is one operation and decides nothing; what to do, and when, is in
// form_enhance.march and lib/view/form_rules.march. After editing, run
// `python3 scripts/build_march_js.py`.
//
// A March closure is called as f._0(f, ...args). It returns a promise when it
// waits for something. March awaits the exports declared `blocking` in the
// extern block. An attribute or a header that is absent is "".

const option = (value) => (value === null ? { $: "None" } : { $: "Some", _0: value });
const list = (values) =>
  Array.from(values).reduceRight((rest, value) => ({ $: "Cons", _0: value, _1: rest }), { $: "Nil" });

// ── Errors ─────────────────────────────────────────────────────────

/** The work's result as Ok, or what it threw as Err. */
export const attempt = async (work) => {
  try {
    return { $: "Ok", _0: await work._0(work) };
  } catch (error) {
    return { $: "Err", _0: error };
  }
};
export const rethrow = (error) => { throw error; };
export const warn = (message, error) => console.warn(message, error);
export const error = (message, detail) => console.error(message, detail);

// ── The page ───────────────────────────────────────────────────────

export const hasGlobal = (name) => Boolean(window[name]);
export const globalMemberType = (name, member) => typeof window[name]?.[member];
export const exposeInit = (name, init) => { window[name] = { init: () => { init._0(init); } }; };
export const readyState = () => document.readyState;
export const pagePath = () => window.location.pathname;
export const pageOrigin = () => window.location.origin;
export const originOf = (url) => new URL(url, document.baseURI).origin;
export const visit = (url) => { window.location.href = url; };

// ── Events ─────────────────────────────────────────────────────────

export const listener = (handler) => (event) => handler._0(handler, event);
export const listen = (name, listener, capture) => document.addEventListener(name, listener, { capture });
export const onPageShowOnce = (work) => window.addEventListener("pageshow", () => work._0(work), { once: true });
export const target = (event) => event.target;
export const preventDefault = (event) => event.preventDefault();
/** Dispatch a cancelable event; false if a listener cancelled it. */
export const dispatchFailure = (form, name, reason, status) =>
  form.dispatchEvent(new CustomEvent(name, { bubbles: true, cancelable: true, detail: { reason, status } }));

// ── The request ────────────────────────────────────────────────────

export const newHeaders = (pairs) => {
  const headers = new Headers();
  for (let rest = pairs; rest.$ === "Cons"; rest = rest._1) headers.set(rest._0._0, rest._0._1);
  return headers;
};
export const formData = (form) => new FormData(form);
export const urlEncoded = (body) => new URLSearchParams(body).toString();
export const fetchReply = (url, method, headers, body) => fetch(url, { method, headers, body, redirect: "manual" });
export const kind = (response) => response.type;
export const status = (response) => response.status;
export const header = (response, name) => response.headers.get(name) ?? "";
export const text = (response) => response.text();

// ── Elements ───────────────────────────────────────────────────────

export const tagName = (element) => String(element.tagName);
export const hasAttribute = (element, name) => element.hasAttribute(name);
export const getAttribute = (element, name) => element.getAttribute(name) ?? "";
export const setAttribute = (element, name, value) => element.setAttribute(name, value);
export const removeAttribute = (element, name) => element.removeAttribute(name);
export const setDisabled = (button, disabled) => { button.disabled = disabled; };
export const setText = (element, text) => { element.textContent = text; };
// Trimmed here because March's String.trim leaves some of the spaces trim() removes.
export const setTrimmedHtml = (element, html) => { element.innerHTML = html.trim(); };
export const focus = (element) => element.focus();

export const closest = (element, selector) => option(element.closest(selector));
export const query = (element, selector) => option(element.querySelector(selector));
export const queryAll = (element, selector) => list(element.querySelectorAll(selector));
export const firstChild = (element) => option(element.firstElementChild);
export const newElement = (tag) => document.createElement(tag);
export const prepend = (parent, child) => parent.prepend(child);
export const remove = (element) => element.remove();
export const morph = (element, replacement) =>
  window.Idiomorph.morph(element, replacement, { morphStyle: "outerHTML" });
export const swap = (element, replacement) => { element.outerHTML = replacement.outerHTML; };
