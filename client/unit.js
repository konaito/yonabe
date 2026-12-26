// 会話のコンテナが止まっているときの画面（lib/unit-page.ts）で動くスクリプト。
// ページの中に直に書くので、export と、HTML を閉じる文字列を書かない

/** @typedef {{ env: string, phase: string, text: Record<string, string>, every: number, limit: number }} Unit */

/**
 * @param {Window & typeof globalThis} w
 * @param {Unit} on
 */
function watchUnit(w, on) {
  const { document, location } = w;
  /** @param {string} id */
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const main = /** @type {HTMLElement} */ (document.querySelector("main"));
  const start = /** @type {HTMLButtonElement} */ ($("start"));
  const flag = `yonabe-unit-reloaded:${on.env}`;
  /** @param {string} s @param {number} status */
  const fill = (s, status) => s.replace("{status}", String(status));
  const reloadedWithin = 60_000;
  let reloaded = true;
  try {
    reloaded = Date.now() - Number(w.sessionStorage.getItem(flag) ?? 0) < reloadedWithin;
    w.sessionStorage.removeItem(flag);
  } catch {}
  let until = 0;

  /** @param {string} phase @param {string} [error] */
  function show(phase, error = "") {
    main.dataset.unitPhase = phase;
    const shown = phase === "waited" ? "starting" : phase;
    $("title").textContent = on.text[shown] ?? on.text.stopped;
    $("note").textContent = phase === "waited" ? on.text.waited : on.text[`${shown}_note`] ?? "";
    $("error").textContent = error;
    start.hidden = phase !== "stopped";
    $("reload").hidden = phase !== "waited";
  }

  /** 自動で読み込み直すのは、この画面を開いてから1回だけ。控えを置けなければ読み込み直さない */
  function reloadOnce() {
    if (reloaded) return false;
    try {
      const at = String(Date.now());
      w.sessionStorage.setItem(flag, at);
      if (w.sessionStorage.getItem(flag) !== at) return false;
    } catch {
      return false;
    }
    reloaded = true;
    location.reload();
    return true;
  }

  function later() {
    if (Date.now() >= until) return show("waited");
    w.setTimeout(tick, on.every);
  }

  async function tick() {
    /** @type {{ phase: string, error?: string | null }} */
    let view;
    try {
      const r = await w.fetch(`/action/api/environments/${on.env}`, { cache: "no-store" });
      if (!r.ok) throw new Error(fill(on.text.failed, r.status));
      view = await r.json();
    } catch (e) {
      $("error").textContent = e instanceof Error && e.message ? e.message : on.text.unreachable;
      return later();
    }
    if (view.phase === "running") {
      if (!reloadOnce()) show("waited");
      return;
    }
    show(view.phase === "stopping" ? "stopping" : view.phase === "starting" ? "starting" : "stopped", view.error ?? "");
    if (view.phase === "starting" || view.phase === "stopping") later();
  }

  start.addEventListener("click", async () => {
    start.disabled = true;
    try {
      const r = await w.fetch(`/action/api/environments/${on.env}/start`, { method: "POST" });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) return show("stopped", body.error || fill(on.text.failed, r.status));
      reloaded = false;
      until = Date.now() + on.limit;
      show("starting");
      later();
    } catch {
      show("stopped", on.text.unreachable);
    } finally {
      start.disabled = false;
    }
  });
  $("reload").addEventListener("click", () => location.reload());

  show(on.phase);
  if (on.phase !== "stopped") {
    until = Date.now() + on.limit;
    void tick();
  }
}
