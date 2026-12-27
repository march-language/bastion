// Shared by every page. Nothing here is needed to read the site.

// Colour code. Each language lists its patterns as [class, regex source].
const escape = (text) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const march = [
  ["c", String.raw`--.*`],
  ["s", String.raw`~H"""[\s\S]*?"""|"""[\s\S]*?"""|~?H?"(?:\\.|[^"\\])*"`],
  ["k", String.raw`\b(?:mod|fn|pfn|do|end|let|match|if|else|with|import|type|needs|test|describe|assert|true|false)\b`],
  ["t", String.raw`\b[A-Z]\w*\b`],
];
const LANGUAGES = {
  march,
  "march-error": march,
  html: [
    ["c", String.raw`<!--[\s\S]*?-->`],
    ["t", String.raw`\{[^{}\n]*\}`],
    ["s", String.raw`"[^"\n]*"`],
    ["k", String.raw`<\/?[\w.:]+|\/?>`],
  ],
  toml: [["c", String.raw`#.*`], ["s", String.raw`"[^"\n]*"`], ["k", String.raw`^\[.*\]$`]],
};
for (const [name, patterns] of Object.entries(LANGUAGES)) {
  const all = new RegExp(patterns.map(([, source]) => `(${source})`).join("|"), "gm");
  for (const code of document.querySelectorAll(`code.language-${name}`)) {
    const text = code.textContent;
    let html = "", at = 0;
    for (const m of text.matchAll(all)) {
      const kind = patterns[m.findIndex((group, i) => i > 0 && group !== undefined) - 1][0];
      html += escape(text.slice(at, m.index)) + `<span class="${kind}">${escape(m[0])}</span>`;
      at = m.index + m[0].length;
    }
    code.innerHTML = html + escape(text.slice(at));
  }
}

// Copy buttons: on every code block in the documentation, and on commands elsewhere.
for (const code of document.querySelectorAll(".prose pre > code, code.language-sh")) {
  const pre = code.parentElement;
  const box = document.createElement("div");
  const button = document.createElement("button");
  box.className = "cmd";
  button.className = "copy";
  button.type = "button";
  button.textContent = "Copy";
  pre.replaceWith(box);
  box.append(pre, button);
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.textContent.trim());
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(code);
      button.textContent = "Selected";
    }
    setTimeout(() => (button.textContent = "Copy"), 1600);
  });
}

// Light and dark. Without a choice, the page follows the system.
const root = document.documentElement;
document.querySelector("#theme")?.addEventListener("click", () => {
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  try { localStorage.setItem("bastion-theme", root.dataset.theme); } catch {}
});

// Landing page: send a request at the fort. The stops and answers are the ones
// guides/examples/forms/test/signup_form_test.march checks.
const runner = document.querySelector("#runner");
if (runner) {
  const buttons = [...document.querySelectorAll("[data-stop]")];
  const answer = document.querySelector("#answer");
  let timer;
  const send = (button) => {
    clearTimeout(timer);
    for (const b of buttons) b.setAttribute("aria-pressed", b === button);
    runner.style.transition = "none";
    runner.style.setProperty("--y", "785px");
    runner.getBoundingClientRect();
    runner.style.transition = "";
    runner.style.setProperty("--y", button.dataset.stop + "px");
    const wait = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 650;
    timer = setTimeout(() => answer.replaceChildren(document.getElementById(button.dataset.answer).content.cloneNode(true)), wait);
  };
  for (const button of buttons) button.addEventListener("click", () => send(button));
  send(buttons[0]);
}

// Documentation pages.
const prose = document.querySelector(".prose");
const side = document.querySelector(".side");
if (prose && side) {
  for (const table of prose.querySelectorAll("table")) {
    const box = document.createElement("div");
    box.className = "table";
    table.replaceWith(box);
    box.append(table);
  }
  const heads = [...prose.querySelectorAll("h2[id], h3[id]")];
  const toc = document.querySelector(".toc");
  const link = (href, text, name) => Object.assign(document.createElement("a"), { href, textContent: text, className: name || "" });
  const sections = heads.filter((h) => h.tagName === "H2");
  if (sections.length > 1) {
    toc.append(Object.assign(document.createElement("b"), { textContent: "On this page" }), ...sections.map((h) => link("#" + h.id, h.textContent)));
  }
  for (const h of heads) {
    const a = link("#" + h.id, "#", "anchor");
    a.setAttribute("aria-label", "Link to " + h.textContent);
    h.append(a);
  }

  // Mark the section being read in the list on the right.
  const mark = () => {
    const now = sections.findLast((h) => h.getBoundingClientRect().top < 140) || sections[0];
    for (const a of toc.querySelectorAll("a")) a.toggleAttribute("aria-current", !!now && a.hash === "#" + now.id);
  };
  if (sections.length > 1) { addEventListener("scroll", mark, { passive: true }); mark(); }

  if (/Mac|iPhone|iPad/.test(navigator.platform)) for (const key of document.querySelectorAll("kbd")) key.textContent = "⌘K";

  const menu = document.querySelector("#menu");
  menu.addEventListener("click", () => menu.setAttribute("aria-expanded", side.classList.toggle("open")));

  // Search reads the pages listed in the sidebar the first time it opens.
  const box = document.querySelector("dialog");
  const input = box.querySelector("input");
  const results = box.querySelector(".results");
  let index;
  const load = () => index ??= Promise.all([...side.querySelectorAll("a")].map(async (a) => {
    const reply = await fetch(a.href);
    const page = new DOMParser().parseFromString(await reply.text(), "text/html").querySelector(".prose");
    const parts = [{ href: a.href, title: a.textContent, text: "" }];
    for (const node of page.children) {
      if (/^H[23]$/.test(node.tagName)) parts.push({ href: a.href + "#" + node.id, title: a.textContent + ": " + node.textContent, text: "" });
      else if (!node.matches(".turn, .edit")) parts.at(-1).text += " " + node.textContent;
    }
    return parts;
  })).then((pages) => pages.flat());
  const message = (text) => results.replaceChildren(Object.assign(document.createElement("p"), { textContent: text }));
  const show = async () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return message("Type a word, such as redirect or escape.");
    let parts;
    try { parts = await load(); } catch { index = undefined; return message("Search couldn't load the pages. Check your connection and try again."); }
    const score = (p) => words.reduce((n, w) => n + (p.title.toLowerCase().includes(w) ? 5 : 0) + (p.text.toLowerCase().includes(w) ? 1 : 0), 0);
    const found = parts.filter((p) => words.every((w) => (p.title + p.text).toLowerCase().includes(w))).sort((a, b) => score(b) - score(a)).slice(0, 12);
    if (!found.length) return message("Nothing matches “" + input.value + "”.");
    results.replaceChildren(...found.map((p) => {
      const a = link(p.href, p.title);
      const at = Math.max(0, p.text.toLowerCase().indexOf(words[0]) - 30);
      a.append(Object.assign(document.createElement("small"), { textContent: p.text.slice(at, at + 140).trim() }));
      a.addEventListener("click", () => box.close());
      return a;
    }));
  };
  const open = () => { box.showModal(); input.select(); show(); };
  for (const b of document.querySelectorAll("[data-search]")) b.addEventListener("click", open);
  input.addEventListener("input", show);
  box.addEventListener("click", (e) => e.target === box && box.close());
  box.addEventListener("keydown", (e) => {
    const list = [...results.querySelectorAll("a")];
    const at = list.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); list[Math.min(at + 1, list.length - 1)]?.focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); (at > 0 ? list[at - 1] : input).focus(); }
    if (e.key === "Enter" && e.target === input) list[0]?.click();
  });
  addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); box.open ? box.close() : open(); }
  });
}
