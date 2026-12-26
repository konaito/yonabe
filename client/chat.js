// t3 の画面に足すスクリプト。npm の t3 は改変せず、Worker が中継する HTML から読み込む。
// 行の DOM は t3 の React が持つので、t3 の要素は消したり動かしたりしない。隠すときは id を書いた CSS で隠す。
// 例外が出たら足したものを全部外す。目印の行は t3 の吹き出しに戻り、開くと /action/links/<id> へのリンクが出る。

/** @typedef {import("../lib/links").LinkView} LinkView */
/** @typedef {import("../lib/links").Link} Link */
/** @typedef {import("../lib/links").Utterance} Utterance */
/** @typedef {import("../lib/links").After} After */
/** 台にある対象のつなぎには unit: true が付く @typedef {Link & { unit?: boolean }} ShownLink */
/** @typedef {{ env: string, id: string }} Thread */
/** @typedef {Pick<Storage, "getItem" | "setItem" | "removeItem">} DraftStore */
/** @typedef {{ innerText: string, querySelector: (selector: string) => unknown }} DraftBox */
/** @typedef {{ storage: DraftStore | null, now: number, clear: () => void, settle: () => Promise<unknown>, replace: (path: string) => void }} Leaving */
/** @typedef {{ kind: "text" | "strong" | "code", text: string } | { kind: "link", text: string, href: string }} Inline */
/** @typedef {{ kind: "p", text: Inline[] } | { kind: "h", level: number, text: Inline[] } | { kind: "code", text: string } | { kind: "ul" | "ol", start: number, items: { depth: number, text: Inline[] }[] }} Block */

const POLL_MS = 2000;
/** コンテナが途中で止まると t3 の画面は動いている表示のまま残るので、何も変わらなければ間隔を広げる */
const SLOW_POLL_MS = 15_000;
const SLOW_AFTER_MS = 3 * 60_000;
/** t3 の「動いている」印が消えてから、頼みが控えに載るまでの余裕。Durable Object の見回りは1分ごと */
const AFTER_TURN_MS = 90_000;
const AFTER_OPEN_MS = 10_000;
const FAILURE_SHOWN_MS = 10 * 60_000;
const STILL_FRAMES = 3;
const REREAD_MS = 3000;
const REREADS = 5;
const START_FRAMES = 900;
const PICK_FRAMES = 180;
/** lib/page.ts の「開く」と「起動して開く」の行き先に付く */
const NO_PROJECT_HASH = "#no-project";
const ID = /^[A-Za-z0-9:._-]{1,200}$/;
const NOT_THREADS = new Set(["draft", "settings", "projects", "linked"]);
export const DRAFT_KEY = "action-draft";
const DRAFT_MS = 2 * 60_000;

// 製品の名前が Yonabe だったときに始めた会話には、古い道の目印が残っている（#113、lib/legacy-names.ts）
const MARKER = /\[Project changed to ([\w.-]+\/[\w.-]+)\]\(\/(?:action|yonabe)\/links\/(l_[\w-]+)\)/;
const MARKER_LINK = 'a[href^="/action/links/"],a[href^="/yonabe/links/"]';

/** @param {string} text */
export function markerIn(text) {
  const m = MARKER.exec(text);
  return m && { repo: m[1], id: m[2] };
}

/**
 * t3 の会話の道は /<環境>/<会話> と /threads/<環境>/<会話> の2つ
 * @param {string} path
 * @returns {Thread | null}
 */
export function threadIn(path) {
  if (!/^\/[^/]/.test(path)) return null;
  const parts = path.split(/[?#]/)[0].split("/").filter(Boolean);
  if (parts[0] === "threads") parts.shift();
  if (parts.length !== 2 || NOT_THREADS.has(parts[0])) return null;
  try {
    const [env, id] = parts.map((p) => decodeURIComponent(p));
    return ID.test(env) && ID.test(id) ? { env, id } : null;
  } catch {
    return null;
  }
}

/** @param {Thread} t */
export const pathOf = (t) => `/${encodeURIComponent(t.env)}/${encodeURIComponent(t.id)}`;

/** lib/page.ts の「repo を開く」の行き先に付く。t3 は「/」で、最後に使ったプロジェクトの下書きを開く @param {string} hash */
export function repoInHash(hash) {
  const m = /^#repo=([\w.-]+\/[\w.-]+)$/.exec(hash);
  return m && m[1];
}

/** @param {{ visible: boolean, noProject: boolean, sinceTurn: number, sinceOpen: number, state: string | null }} s */
export const shouldAsk = (s) => s.visible && s.noProject && (s.state === "starting" || s.state === "ready" || s.sinceTurn < AFTER_TURN_MS || s.sinceOpen < AFTER_OPEN_MS);

/** @param {number} sinceChange */
export const pollEvery = (sinceChange) => (sinceChange < SLOW_AFTER_MS ? POLL_MS : SLOW_POLL_MS);

/** @param {string[]} ids @param {string | null} current */
export const hideRule = (ids, current) =>
  ids
    .filter((id) => id !== current && ID.test(id))
    .map((id) => `li[data-thread-item$=":${id}"]{display:none}`)
    .join("");

/** メンションなどの部品は文にすると失われるので、部品の入った文は取らずに入力欄に残す @param {DraftBox | null} box */
export const draftIn = (box) => (!box || box.querySelector('[contenteditable="false"]') ? "" : box.innerText.trim());

/** @param {DraftStore | null} storage @param {string} to @param {string} text @param {number} now */
export function stashDraft(storage, to, text, now) {
  if (!storage || !text) return false;
  const value = JSON.stringify({ to, text, at: now });
  try {
    storage.setItem(DRAFT_KEY, value);
    return storage.getItem(DRAFT_KEY) === value;
  } catch {
    return false;
  }
}

/** @param {string} raw @returns {unknown} */
function parseStash(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** @param {DraftStore | null} storage @param {string | null} here @param {number} now @param {(text: string) => boolean} put */
export function takeStashed(storage, here, now, put) {
  try {
    const raw = storage?.getItem(DRAFT_KEY);
    if (!storage || typeof raw !== "string") return false;
    const d = /** @type {{ to?: unknown, text?: unknown, at?: unknown } | null} */ (parseStash(raw));
    const text = d && typeof d.to === "string" && d.to === here && typeof d.text === "string" && typeof d.at === "number" && Math.abs(now - d.at) <= DRAFT_MS ? d.text : "";
    if (text && !put(text)) return false;
    storage.removeItem(DRAFT_KEY);
    return Boolean(text);
  } catch {
    return false;
  }
}

/**
 * t3 は入力欄の下書きを遅らせて localStorage に書き、beforeunload でまとめて書き出す。消したことが t3 に届く前に移ると、元の会話に同じ文が残る
 * @param {Leaving} tab @param {Thread} to @param {string} text @param {boolean} take
 */
export async function leave(tab, to, text, take) {
  if (stashDraft(tab.storage, to.id, text, tab.now) && take) {
    tab.clear();
    await tab.settle();
  }
  tab.replace(pathOf(to));
}

/**
 * 台にある対象のコミットしていない変更は、止めた台の退避にしか残らない。戻した対象は履歴に出ず、画面から開けないので、残るものに入れない
 * @param {After | null | undefined} after @param {boolean} onUnit
 */
export function keptAfter(after, onUnit) {
  const changes = Boolean(after?.changes);
  return { branch: after?.branch ?? null, pr: after?.pr ?? null, changes: changes && !onUnit, lost: changes && onUnit };
}

/**
 * @param {string} text
 * @returns {Inline[]}
 */
export function parseInline(text) {
  /** @type {Inline[]} */
  const out = [];
  const token = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/[^\s<>()`"\u3001\u3002\uff09\u300d]+)/g;
  let from = 0;
  for (const m of text.matchAll(token)) {
    if (m.index > from) out.push({ kind: "text", text: text.slice(from, m.index) });
    from = m.index + m[0].length;
    const href = m[5] ?? m[6];
    if (m[2] !== undefined) out.push({ kind: "code", text: m[2].trim() });
    else if (m[3] !== undefined) out.push({ kind: "strong", text: m[3] });
    else if (/^https?:\/\//i.test(href)) out.push({ kind: "link", text: m[4] ?? href, href });
    else out.push({ kind: "text", text: m[4] });
  }
  if (from < text.length) out.push({ kind: "text", text: text.slice(from) });
  return out;
}

/**
 * Claude の返事に出る Markdown のうち、段落、見出し、箇条書き、コードだけを読む。ほかの書き方は文のまま出す
 * @param {string} source
 * @returns {Block[]}
 */
export function parseMarkdown(source) {
  /** @type {Block[]} */
  const out = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  /** @type {string[]} */
  let para = [];
  const flush = () => {
    if (para.length) out.push({ kind: "p", text: parseInline(para.join("\n")) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      flush();
      const body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i]);
      out.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const item = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      out.push({ kind: "h", level: heading[1].length, text: parseInline(heading[2]) });
    } else if (item) {
      flush();
      const kind = item[3] === undefined ? "ul" : "ol";
      const depth = Math.min(4, Math.floor(item[1].length / 2));
      const last = out.at(-1);
      const list = last && (last.kind === "ul" || last.kind === "ol") && (last.kind === kind || depth > 0) ? last : null;
      if (list) list.items.push({ depth, text: parseInline(item[4]) });
      else out.push({ kind, start: Number(item[3] ?? 1), items: [{ depth, text: parseInline(item[4]) }] });
    } else if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  return out;
}

const STYLE = `
.action-link{display:none}
.action-said{font-size:.875rem;line-height:1.625;overflow-wrap:anywhere;color:color-mix(in oklab,var(--foreground) 90%,transparent)}
.action-said[data-role=user]{width:fit-content;max-width:80%;margin:0 0 2.75rem auto;padding:.75rem;border-radius:1rem;background:var(--message-surface,var(--muted));color:var(--contrast-message-foreground,var(--foreground))}
.action-said[data-role=assistant]{padding:.125rem .25rem;margin:0 0 2.875rem}
.action-said p{white-space:pre-wrap}
.action-said .action-code{margin:.65rem 0;padding:.8rem .9rem;overflow-x:auto;white-space:pre-wrap;font-size:.8125rem;line-height:1.375;border:1px solid color-mix(in oklab,var(--border) 70%,transparent);border-radius:.5rem;background:var(--secondary)}
.action-note{container:action-note/inline-size;display:flex;align-items:center;gap:.5rem;min-width:0;min-height:2rem;margin-bottom:1rem;font-size:.75rem;line-height:1rem;color:var(--muted-foreground)}
.action-note::before,.action-note::after{content:"";flex:1 1 1.5rem;min-width:1.5rem;height:1px;background:color-mix(in oklab,var(--border) 70%,transparent)}
.action-note>span{min-width:0;overflow-wrap:anywhere;word-break:auto-phrase;text-wrap:balance;text-align:center}
.action-note>.action-line{display:flex;white-space:pre}
.action-note>.action-line.action-short{display:none}
.action-line>span{flex:none}
.action-line>.action-repo{flex:0 1 auto;min-width:3rem;overflow:hidden;text-overflow:ellipsis}
@container action-note (max-width:32rem){.action-note>.action-line{display:none}.action-note>.action-line.action-short{display:flex}}
.action-back{position:relative;flex:none;padding:.25rem .375rem;border:0;border-radius:.375rem;background:none;font:inherit;color:inherit;opacity:.65;cursor:pointer}
.action-back::after{content:"";position:absolute;inset:50% auto auto 50%;width:max(100%,2.75rem);height:2.75rem;transform:translate(-50%,-50%)}
.action-back:hover,.action-back:focus-visible{opacity:1;color:var(--foreground)}
.action-back:focus-visible,.action-dialog button:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.action-dialog{box-sizing:border-box;position:fixed;margin:0;width:min(22.5rem,calc(100vw - 2rem));max-height:calc(100dvh - 2rem);padding:1rem;border:1px solid var(--border);border-radius:.75rem;background:var(--popover);color:var(--popover-foreground);box-shadow:0 8px 24px rgb(0 0 0 / .12);font-size:.875rem;line-height:1.25rem}
.action-dialog::backdrop{background:rgb(0 0 0 / .16)}
.action-dialog h2{margin:0 0 .5rem;font-size:1rem;line-height:1.5rem;font-weight:600}
.action-dialog p{margin:0 0 .25rem;color:var(--muted-foreground);overflow-wrap:anywhere}
.action-dialog p[role=alert]{color:var(--destructive)}
.action-dialog p[hidden]{display:none}
.action-dialog a{color:inherit;text-decoration:underline;text-underline-offset:3px}
.action-dialog div{display:flex;justify-content:flex-end;gap:.5rem;margin-top:1rem}
.action-dialog button{min-height:2rem;padding:.25rem .75rem;border:1px solid var(--border);border-radius:var(--control-radius,.5rem);background:var(--popover);color:inherit;font:inherit;font-weight:500;cursor:pointer}
.action-dialog button[data-action-part=confirm]{border-color:var(--primary);background:var(--primary);color:var(--primary-foreground)}
.action-dialog button:disabled{opacity:.64;cursor:default}
@media (pointer:coarse){.action-dialog button{min-height:2.75rem;padding-inline:1rem}}
`;

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, string>} attrs
 * @param {(Node | string)[]} children
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

/** @param {Inline[]} parts */
const inlineNodes = (parts) =>
  parts.map((p) =>
    p.kind === "text" ? p.text : p.kind === "link" ? el("a", { href: p.href, target: "_blank", rel: "noopener noreferrer" }, p.text) : el(p.kind, {}, p.text),
  );

/** @param {Block} b */
function blockNode(b) {
  if (b.kind === "p") return el("p", {}, ...inlineNodes(b.text));
  if (b.kind === "h") return el(/** @type {"h4"} */ (`h${b.level}`), {}, ...inlineNodes(b.text));
  if (b.kind === "code") return el("pre", { class: "action-code" }, el("code", {}, b.text));
  const items = b.items.map((i) => el("li", i.depth ? { style: `margin-inline-start:${i.depth * 1.25}em` } : {}, ...inlineNodes(i.text)));
  return el(b.kind, b.kind === "ol" ? { start: String(b.start) } : {}, ...items);
}

const composer = () => /** @type {HTMLElement | null} */ (document.querySelector('[data-testid="composer-editor"]'));
const scroller = () => document.querySelector(".messages-timeline-scroll");
/** t3 は画面の言葉を訳すので、文でなくアイコンで見分ける */
const onNoProject = () => document.querySelector("nav ol .lucide-message-square-dashed") !== null;
const frame = () => new Promise((r) => requestAnimationFrame(r));
/** t3 の「or start without a project」と、プロジェクトが1つも無いときの「Start without a project」 */
const withoutProjectButton = () =>
  /** @type {HTMLElement | null} */ (
    document.querySelector('main p > button[data-base-ui-tooltip-trigger]:not([data-draft-project-trigger]), main button:has(> .lucide-message-square-dashed)')
  );
const isWorking = () => Boolean(scroller()?.querySelector('[data-timeline-row-kind="working"]'));

/** @param {Record<string, string>} T @param {string} lang */
export function start(T, lang) {
  /** @param {string} key @param {Record<string, string | number>} [vars] */
  const t = (key, vars = {}) => T[key].replace(/\{(\w+)\}/g, (all, k) => String(vars[k] ?? all));

  const base = el("style", { "data-action-part": "base" }, STYLE);
  const rowCss = el("style", { "data-action-part": "row" });
  const hideCss = el("style", { "data-action-part": "hide" });
  document.head.append(base, rowCss, hideCss);

  /** @type {Map<string, LinkView | "loading" | "failed">} */
  const views = new Map();
  /** @type {string[]} */
  let hidden = [];
  /** @type {Thread | null} */
  let here = null;
  let openedAt = 0;
  let workedAt = -Infinity;
  let changedAt = 0;
  let wasWorking = false;
  /** @type {string | null} */
  let dismissed = null;
  /** @type {{ key: string, row: string, node: HTMLElement } | null} */
  let drawn = null;
  /** @type {{ key: string, node: HTMLElement } | null} */
  let note = null;
  /** @type {HTMLDialogElement | null} */
  let dialog = null;
  let rereads = 0;
  let rereadTimer = 0;
  let timer = 0;
  let asking = false;
  let asked = false;
  let moving = false;
  let composing = false;
  let stopped = false;

  /** @param {string} path @param {RequestInit} [init] */
  async function call(path, init) {
    const res = await fetch(`/action/api/links${path}`, { cache: "no-store", signal: AbortSignal.timeout(init ? 120_000 : 15_000), ...init }).catch(() => {
      throw new Error(t("unreachable"));
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || body === null) throw new Error(typeof body?.error === "string" ? body.error : t("failed", { status: res.status }));
    return body;
  }
  /** @param {string} id @returns {Promise<LinkView>} */
  const ask = (id) => call(`?thread=${encodeURIComponent(id)}`);

  async function readHidden() {
    const body = await call("").catch(() => null);
    if (!Array.isArray(body?.hidden)) return;
    hidden = body.hidden.map(String);
    paintHidden();
  }
  function paintHidden() {
    const css = hideRule(hidden, here?.id ?? null);
    if (hideCss.textContent !== css) hideCss.textContent = css;
  }

  /** @param {string} id */
  function load(id) {
    views.set(id, "loading");
    return ask(id).then(
      (v) => void views.set(id, v),
      () => void views.set(id, "failed"),
    );
  }

  /** t3 を読めなかったときの応答には previous が無い @param {string} id */
  function reread(id) {
    if (rereadTimer || rereads >= REREADS || document.visibilityState !== "visible") return;
    rereads++;
    rereadTimer = window.setTimeout(async () => {
      rereadTimer = 0;
      const fresh = here?.id === id ? await ask(id).catch(() => null) : null;
      if (fresh) views.set(id, fresh);
      guarded();
    }, REREAD_MS);
  }

  const tabStorage = () => {
    try {
      return sessionStorage;
    } catch {
      return null;
    }
  };

  function clearComposer() {
    composer()?.focus();
    document.execCommand("selectAll");
    document.execCommand("delete");
  }

  /** 読み込み直しを待つ間も画面は動くので、moving は戻さない @param {string} path @param {string} draft @param {boolean} take */
  function reloadTo(path, draft, take) {
    const to = threadIn(path);
    if (!to) throw new Error(`not a thread path: ${path}`);
    moving = true;
    return leave({ storage: tabStorage(), now: Date.now(), clear: clearComposer, settle: () => frame().then(frame), replace: (p) => location.replace(p) }, to, draft, take);
  }

  async function receiveDraft() {
    const storage = tabStorage();
    try {
      if (storage?.getItem(DRAFT_KEY) == null) return;
    } catch {
      return;
    }
    /** @type {HTMLElement | null} */
    let last = null;
    for (let i = 0, still = 0; i < START_FRAMES && still < STILL_FRAMES && !stopped; i++) {
      await frame();
      const box = scroller()?.querySelector("[data-timeline-row-id]") ? composer() : null;
      still = box && box === last ? still + 1 : 0;
      last = box;
    }
    const box = composer();
    if (stopped || !box) return;
    const squash = (/** @type {string} */ s) => s.replace(/\s+/g, "");
    takeStashed(storage, threadIn(location.pathname)?.id ?? null, Date.now(), (text) => {
      box.focus();
      document.execCommand("insertText", false, text);
      return squash(box.innerText).includes(squash(text));
    });
  }

  async function startWithoutProject() {
    const left = () => stopped || onNoProject() || threadIn(location.pathname) !== null;
    let button = null;
    for (let i = 0; i < START_FRAMES && !left() && !button; i++) {
      await frame();
      button = withoutProjectButton();
    }
    if (!button || left() || composer()?.innerText.trim()) return;
    const typing = document.activeElement === composer();
    button.click();
    for (let i = 0; i < START_FRAMES && !left(); i++) await frame();
    // t3 は押した後に、プロジェクトの選択へフォーカスを移す
    await frame();
    await frame();
    if (typing && onNoProject()) composer()?.focus();
  }

  /** @param {string} repo */
  async function startInRepo(repo) {
    const same = (/** @type {Element | null} */ e) => /** @type {HTMLElement | null} */ (e)?.innerText.split("\n").some((line) => line.trim().toLowerCase() === repo.toLowerCase()) ?? false;
    const picker = () => /** @type {HTMLElement | null} */ (document.querySelector("main [data-draft-project-trigger]"));
    const left = () => stopped || threadIn(location.pathname) !== null;
    for (let i = 0; i < START_FRAMES && !left() && !picker(); i++) await frame();
    const open = picker();
    if (!open || left() || same(open) || composer()?.innerText.trim()) return;
    open.click();
    /** @type {Element | undefined} */
    let option;
    for (let i = 0; i < PICK_FRAMES && !left() && !option; i++) {
      await frame();
      option = [...document.querySelectorAll("[role=option]")].find(same);
    }
    if (option instanceof HTMLElement) option.click();
    else open.click();
    for (let i = 0; i < PICK_FRAMES && !left() && !same(picker()); i++) await frame();
    if (matchMedia("(pointer:fine)").matches) composer()?.focus();
  }

  /** @param {Link} link */
  async function follow(link) {
    if (moving || composing || !link.target || here?.id !== link.source.threadId) return;
    await reloadTo(link.target.path, draftIn(composer()), true);
  }

  /** @param {string} id */
  async function poll(id) {
    asking = asked = true;
    const view = await ask(id).catch(() => null);
    asking = false;
    if (view && here?.id === id) {
      const before = views.get(id);
      if (view.link?.state !== (typeof before === "object" ? before.link?.state : undefined)) changedAt = performance.now();
      views.set(id, view);
      if (view.role === "source" && view.link?.state === "ready") await follow(view.link).catch(stop);
    }
    guarded();
  }

  function schedule() {
    const id = here?.id;
    if (!id || timer || asking || moving) return;
    const view = views.get(id);
    const now = performance.now();
    const state = typeof view === "object" ? (view.link?.state ?? null) : null;
    if (!shouldAsk({ visible: document.visibilityState === "visible", noProject: onNoProject(), sinceTurn: now - workedAt, sinceOpen: now - openedAt, state })) return;
    timer = window.setTimeout(
      () => {
        timer = 0;
        if (here?.id === id && document.visibilityState === "visible") void poll(id);
        else guarded();
      },
      asked ? pollEvery(now - changedAt) : 0,
    );
  }

  function markerRow() {
    /** @type {{ row: HTMLElement, id: string, repo: string }[]} */
    const found = [];
    for (const row of /** @type {NodeListOf<HTMLElement>} */ (scroller()?.querySelectorAll('[data-timeline-row-id][data-message-role="user"]') ?? [])) {
      const bubble = row.querySelector("[data-user-message-bubble]");
      const link = bubble?.querySelector(MARKER_LINK);
      const m = bubble && markerIn(link ? `[${link.textContent}](${link.getAttribute("href")})` : (bubble.textContent ?? ""));
      if (m) found.push({ row, ...m });
    }
    if (found.length > 1) found.sort((a, b) => a.row.getBoundingClientRect().top - b.row.getBoundingClientRect().top);
    return found[0] ?? null;
  }

  /** @param {string} key @param {string} repo @param {string} shown @param {string} [short] */
  function repoLine(key, repo, shown = repo, short = "") {
    const [before, after] = t(key, { repo: "\n" }).split("\n");
    return el("span", { class: `action-line ${short}` }, el("span", {}, before), el("span", { class: "action-repo", title: repo }, shown), el("span", {}, after));
  }
  /** @param {"changed" | "opening"} key @param {string} repo */
  const repoLines = (key, repo) => [repoLine(key, repo), repoLine(key === "changed" ? "changed_short" : "opening", repo, repo.split("/")[1], "action-short")];

  /** @param {Utterance} u */
  const said = (u) =>
    el("div", { class: "action-said chat-markdown", "data-role": u.role === "user" ? "user" : "assistant", role: "group", "aria-label": t(u.role === "user" ? "you" : "claude") }, ...parseMarkdown(u.text).map(blockNode));

  /** @param {{ repo: string }} m @param {LinkView | null} view */
  function build(m, view) {
    const line = el("div", { class: "action-note", lang, "data-action-part": "changed" }, ...repoLines("changed", m.repo));
    if (view?.link && view.link.state !== "reverted") {
      const back = el("button", { type: "button", class: "action-back", "data-action-part": "back", "aria-haspopup": "dialog" }, t("back"));
      back.addEventListener("click", () => openDialog(back, view));
      line.append(back);
    }
    return el("div", { class: "action-link" }, ...(view?.previous ?? []).map(said), line);
  }

  function paintMarker() {
    const m = here && markerRow();
    const view = here && views.get(here.id);
    if (here && m && view === undefined) void load(here.id).then(guarded);
    const ok = m && view !== "failed" && (!view || view === "loading" || (view.role === "target" && view.link?.id === m.id));
    const rowId = m?.row.dataset.timelineRowId;
    if (!ok || !rowId) {
      if (drawn) {
        drawn.node.remove();
        rowCss.textContent = "";
        drawn = null;
      }
      return;
    }
    const full = view && view !== "loading" ? view : null;
    if (here && full && full.previous === undefined) reread(here.id);
    const key = `${rowId} ${m.id} ${full ? `${full.link?.state} ${full.previous !== undefined}` : "loading"}`;
    if (drawn?.key !== key) {
      drawn?.node.remove();
      drawn = { key, row: rowId, node: build(m, full) };
      const at = `[data-timeline-row-id="${CSS.escape(rowId)}"]`;
      rowCss.textContent = `${at}>:not(.action-link){display:none}${at}>.action-link{display:block}`;
    }
    if (drawn.node.parentElement !== m.row) m.row.prepend(drawn.node);
  }

  function paintNote() {
    const view = here && views.get(here.id);
    const link = typeof view === "object" && view?.role === "source" ? view.link : null;
    const lost = link?.error?.code === "link_target_lost";
    const failed = link?.state === "failed" && link.id !== dismissed && (lost || Date.now() - link.createdAt < FAILURE_SHOWN_MS);
    const foot = link && (link.state === "starting" || failed) ? scroller()?.querySelector(":scope > * > :last-child > * > :first-child") : null;
    if (!link || !foot) {
      note?.node.remove();
      note = null;
      return;
    }
    const key = `${link.id} ${link.state}`;
    if (note?.key !== key) {
      note?.node.remove();
      const reason = link.error?.message ?? "";
      const text = failed ? [el("span", {}, lost ? reason : t("open_failed", { repo: link.repo, reason }))] : repoLines("opening", link.repo);
      note = { key, node: el("div", { class: "action-note", lang, role: "status", "data-action-part": link.state }, ...text) };
    }
    if (note.node.parentElement !== foot) foot.append(note.node);
  }

  function sync() {
    const now = performance.now();
    const thread = threadIn(location.pathname);
    if (thread?.id !== here?.id) {
      here = thread;
      openedAt = changedAt = now;
      workedAt = -Infinity;
      wasWorking = asked = false;
      clearTimeout(timer);
      clearTimeout(rereadTimer);
      timer = rereadTimer = rereads = 0;
      if (thread && views.get(thread.id) === "failed") views.delete(thread.id);
      paintHidden();
    }
    const working = isWorking();
    if (working) {
      workedAt = now;
      const view = here && views.get(here.id);
      if (!wasWorking && typeof view === "object" && view?.link?.state === "failed") dismissed = view.link.id;
    }
    if (working !== wasWorking) changedAt = now;
    wasWorking = working;
    paintMarker();
    paintNote();
    schedule();
  }

  function stop() {
    stopped = true;
    observer.disconnect();
    clearTimeout(timer);
    clearTimeout(rereadTimer);
    dialog?.remove();
    drawn?.node.remove();
    note?.node.remove();
    for (const s of [base, rowCss, hideCss]) s.remove();
  }
  function guarded() {
    if (stopped) return;
    try {
      sync();
    } catch (e) {
      console.warn("action: stopped joining the chats", e);
      stop();
    }
  }

  /** @param {HTMLElement} from @param {LinkView} view */
  function openDialog(from, view) {
    const link = view.link;
    if (!link || dialog) return;
    const gone = el("p");
    const kept = el("p", { "data-action-part": "kept" });
    const lost = el("p", { "data-action-part": "lost", hidden: "" }, t("changes_lost"));
    const alert = el("p", { role: "alert", hidden: "" });
    const cancel = el("button", { type: "button", "data-action-part": "cancel", autofocus: "" }, t("cancel"));
    const confirm = el("button", { type: "button", "data-action-part": "confirm" }, t("revert"));
    const box = el("dialog", { class: "action-dialog", lang, "aria-labelledby": "action-dialog-title", "aria-describedby": "action-dialog-text" });
    gone.id = "action-dialog-text";
    box.append(el("h2", { id: "action-dialog-title" }, t("revert_title")), gone, kept, lost, alert, el("div", {}, cancel, confirm));
    dialog = box;
    let busy = false;

    /** @param {After | null | undefined} after @param {ShownLink | null} shown */
    const fill = (after, shown) => {
      gone.textContent = after ? t(after.turns === 1 ? "revert_turn" : "revert_turns", { turns: after.turns }) : t("revert_all");
      const { branch, pr, changes, lost: unopenable } = keptAfter(after, shown?.unit === true);
      const names = [
        ...(branch ? [t("kept_branch", { branch })] : []),
        ...(pr ? [/^https:\/\/github\.com\//.test(pr.url) ? el("a", { href: pr.url, target: "_blank", rel: "noopener noreferrer" }, `PR #${pr.number}`) : `PR #${pr.number}`] : []),
        ...(changes ? [t("kept_changes")] : []),
      ];
      kept.hidden = names.length === 0;
      kept.replaceChildren(t("kept"), ...names.flatMap((n, i) => (i ? [t("kept_and"), n] : [n])));
      lost.hidden = !unopenable;
    };
    const place = () => {
      const r = from.getBoundingClientRect();
      const w = box.offsetWidth;
      const h = box.offsetHeight;
      const below = r.bottom + 12;
      const top = below + h <= innerHeight - 16 ? below : r.top - h - 12;
      box.style.left = `${Math.max(16, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 16))}px`;
      box.style.top = `${Math.max(16, Math.min(top, innerHeight - h - 16))}px`;
    };
    const close = () => {
      removeEventListener("resize", place);
      box.close();
      box.remove();
      dialog = null;
    };

    box.addEventListener("keydown", (e) => e.stopPropagation());
    box.addEventListener("cancel", (e) => {
      e.preventDefault();
      if (!busy) close();
    });
    box.addEventListener("click", (e) => {
      if (e.target !== box || busy) return;
      const r = box.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
    });
    cancel.addEventListener("click", close);
    confirm.addEventListener("click", async () => {
      if (busy) return;
      busy = moving = true;
      cancel.disabled = confirm.disabled = true;
      confirm.textContent = t("reverting");
      alert.hidden = true;
      // 戻すと対象の会話はアーカイブされ、t3 は応答より先に別の会話へ移る。移った先の入力欄は別の会話の下書きなので、文は先に読み、消さない
      const draft = draftIn(composer());
      try {
        const done = await call("/revert", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: link.id }) });
        await reloadTo(String(done.path), draft, false);
      } catch (e) {
        busy = moving = false;
        cancel.disabled = confirm.disabled = false;
        confirm.textContent = t("revert");
        alert.textContent = t("revert_failed", { reason: e instanceof Error ? e.message : String(e) });
        alert.hidden = false;
        if (dialog === box) place();
      }
    });

    fill(view.after, link);
    document.body.append(box);
    box.showModal();
    place();
    addEventListener("resize", place);
    if (link.target)
      ask(link.target.threadId).then(
        (fresh) => {
          if (dialog !== box || busy) return;
          fill(fresh.after, fresh.link ?? link);
          place();
        },
        () => {},
      );
  }

  const observer = new MutationObserver(guarded);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-timeline-row-id"] });
  document.addEventListener("visibilitychange", guarded);
  document.addEventListener("compositionstart", () => void (composing = true), true);
  document.addEventListener("compositionend", () => void (composing = false), true);
  void readHidden();
  void receiveDraft();
  const repo = repoInHash(location.hash);
  if (repo) void startInRepo(repo);
  else if (location.hash === NO_PROJECT_HASH) void startWithoutProject();
  guarded();
}
