// 写しを読む画面（t3 の /guest）の上に、写しの時刻と「起こして続ける」を出すスクリプト（lib/transcript-view.ts）。
// ページの中に直に書くので、export と、HTML を閉じる文字列を書かない

/** @typedef {{ env: string, path: string, copiedAt: number, partial: boolean, halted: string | null, lang: string, text: Record<string, string>, every: number, limit: number }} Reading */

/**
 * @param {Window & typeof globalThis} w
 * @param {Reading} on
 */
function readTranscript(w, on) {
  const { document, location } = w;
  /** @param {string} tag @param {Record<string, string>} attrs @param {(string | Node)[]} kids */
  const el = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...kids);
    return e;
  };
  // 期限と「持ち主が承認する」は t3 のゲスト共有の文で、この画面には当てはまらない
  const style = el(
    "style",
    {},
    `body{display:flex;flex-direction:column;height:100dvh}
#root{flex:1;min-height:0}
#root .h-dvh{height:100%}
#root header>span.tabular-nums,#root form p.text-muted-foreground{visibility:hidden}
#action-read{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:12px 16px;border-bottom:1px solid var(--border);background:var(--background);color:var(--foreground);font-size:14px;line-height:20px}
#action-read p{margin:0;overflow-wrap:anywhere}
#action-read>div:first-child{flex:1 1 240px;min-width:0}
#action-read .sub{color:var(--muted-foreground)}
#action-read [role=alert]{color:var(--destructive)}
#action-read>div:last-child{display:flex;flex-wrap:wrap;gap:8px}
#action-read button,#action-read a{padding:4px 12px;border:1px solid var(--border);border-radius:6px;background:var(--background);color:inherit;font:inherit;text-decoration:none;cursor:pointer}
#action-read button{border-color:var(--primary);background:var(--primary);color:var(--primary-foreground)}
#action-read button:disabled{opacity:.5;cursor:default}
#action-read :focus-visible{outline:2px solid var(--ring);outline-offset:2px}`,
  );
  const time = new Intl.DateTimeFormat(on.lang, { dateStyle: "medium", timeStyle: "short" }).format(on.copiedAt);
  const status = el("p", { role: "status" }, on.text.title);
  const error = el("p", { role: "alert" });
  const start = /** @type {HTMLButtonElement} */ (el("button", { type: "button" }, on.text.start));
  const note = [on.halted ? on.text[`halted_${on.halted}`] : "", on.text.copied.replace("{time}", time), on.text.without, on.partial ? on.text.partial : ""].filter(Boolean).join(" ");
  const bar = el(
    "section",
    { id: "action-read", "data-phase": "stopped", "data-copied-at": String(on.copiedAt), "aria-label": on.text.title },
    el("div", {}, status, el("p", { class: "sub" }, note), error),
    el("div", {}, start, el("a", { href: "/action" }, on.text.actionPage)),
  );
  document.head.append(style);
  document.body.prepend(bar);

  let until = 0;
  /** @param {string} phase @param {string} [reason] */
  function show(phase, reason = "") {
    bar.dataset.phase = phase;
    status.textContent = phase === "stopped" ? on.text.title : on.text[phase];
    error.textContent = reason;
    start.disabled = phase === "starting";
  }
  function later() {
    if (Date.now() >= until) return show("stopped", on.text.waited);
    w.setTimeout(tick, on.every);
  }
  async function tick() {
    /** @type {{ phase: string, error?: string | null }} */
    let view;
    try {
      const r = await w.fetch(`/action/api/environments/${on.env}`, { cache: "no-store" });
      if (!r.ok) throw new Error();
      view = await r.json();
    } catch {
      error.textContent = on.text.unreachable;
      return later();
    }
    if (view.phase === "running") return location.assign(on.path);
    if (view.phase === "stopped") return show("stopped", view.error || on.text.failed);
    show("starting");
    later();
  }
  start.addEventListener("click", async () => {
    show("starting");
    try {
      const r = await w.fetch(`/action/api/environments/${on.env}/start`, { method: "POST" });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) return show("stopped", body?.error || on.text.failed);
      until = Date.now() + on.limit;
      later();
    } catch {
      show("stopped", on.text.unreachable);
    }
  });
}
