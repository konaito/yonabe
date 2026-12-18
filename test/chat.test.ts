// t3 の画面に足すスクリプトのうち、画面から切り離せる所と、中継への差し込みを見る
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DRAFT_KEY, draftIn, hideRule, keptAfter, leave, markerIn, parseInline, parseMarkdown, pathOf, pollEvery, repoInHash, shouldAsk, stashDraft, takeStashed, threadIn } from "../client/chat.js";
import { CHAT_PATH, chatScript, isAppPage, withChatScript } from "../lib/chat-script";
import { chatText } from "../lib/messages";

test("目印の1行から repo と id を読む。t3 が折り畳んで前に名前を付けても読める", () => {
  const line = "[Project changed to octo/my.app-2](/yonabe/links/l_aB3-x_9)";
  expect(markerIn(line)).toEqual({ repo: "octo/my.app-2", id: "l_aB3-x_9" });
  expect(markerIn(`AgentAgent${line}`)).toEqual({ repo: "octo/my.app-2", id: "l_aB3-x_9" });
  for (const s of ["", "Project changed to octo/app", "[Project changed to octo/app](https://evil.example/yonabe/links/l_a)", "[Project changed to octo](/yonabe/links/l_a)", "[Project changed to octo/app](/yonabe/links/x)"])
    expect([s, markerIn(s)]).toEqual([s, null]);
});

test("会話の道は2つの形を読み、t3 の router に渡す形へそろえる", () => {
  const t = { env: "c599cc23-21d1", id: "mcp:be43-66e" };
  for (const p of ["/c599cc23-21d1/mcp%3Abe43-66e", "/c599cc23-21d1/mcp:be43-66e/", "/threads/c599cc23-21d1/mcp%3Abe43-66e?x=1#y"]) expect([p, threadIn(p)]).toEqual([p, t]);
  expect(pathOf(t)).toBe("/c599cc23-21d1/mcp%3Abe43-66e");
  for (const p of ["/", "/welcome", "/draft/6dd6041e", "/settings/general", "/a/b/c", "/a/%E0%A4%A", "//evil.example/x/y", "https://evil.example/", "/a/b%22c"]) expect([p, threadIn(p)]).toEqual([p, null]);
});

test("口を叩くのは、No project の会話が見えていて、ターンの前後か、開いた直後か、開いている途中だけ", () => {
  const base = { visible: true, noProject: true, sinceTurn: 0, sinceOpen: 1e9, state: null };
  expect(shouldAsk(base)).toBe(true);
  expect(shouldAsk({ ...base, visible: false })).toBe(false);
  expect(shouldAsk({ ...base, noProject: false })).toBe(false);
  const quiet = { ...base, sinceTurn: 1e9 };
  expect(shouldAsk(quiet)).toBe(false);
  expect(shouldAsk({ ...quiet, sinceOpen: 0 })).toBe(true);
  expect(shouldAsk({ ...quiet, state: "starting" })).toBe(true);
  for (const state of ["failed", "reverted"]) expect([state, shouldAsk({ ...quiet, state })]).toEqual([state, false]);
});

test("「repo を開く」の行き先から repo を読む", () => {
  expect(repoInHash("#repo=octo/my.app-2")).toBe("octo/my.app-2");
  for (const h of ["", "#no-project", "#repo=octo", "#repo=octo/app/x", "#repo=<b>/x"]) expect([h, repoInHash(h)]).toEqual([h, null]);
});

test("何も変わらないまま3分たったら、口を叩く間隔を15秒に広げる", () => {
  expect([0, 179_999, 180_000, 3_600_000].map(pollEvery)).toEqual([2000, 2000, 15_000, 15_000]);
});

test("左の一覧から隠す CSS は、いま開いている会話と、形のおかしい id を除く", () => {
  expect(hideRule(["a-1", "mcp:b", "here", 'x"]{}*{display:none}'], "here")).toBe('li[data-thread-item$=":a-1"]{display:none}li[data-thread-item$=":mcp:b"]{display:none}');
  expect(hideRule([], null)).toBe("");
});

/** タブの sessionStorage。読み込み直しをまたいで残るのはこれだけ */
function tabStorage(mode: "ok" | "blocked" | "full" = "ok") {
  const m = new Map<string, string>();
  const refuse = () => {
    throw new DOMException("refused", mode === "full" ? "QuotaExceededError" : "SecurityError");
  };
  return {
    m,
    getItem: (k: string) => (mode === "blocked" ? refuse() : (m.get(k) ?? null)),
    setItem: (k: string, v: string) => (mode === "ok" ? void m.set(k, v) : refuse()),
    removeItem: (k: string) => (mode === "blocked" ? refuse() : void m.delete(k)),
  };
}
/** t3 の入力欄。メンションなどの部品は contenteditable="false" の要素になる */
const composerBox = (text: string, parts = false) => ({ innerText: text, querySelector: (s: string) => (parts && s === '[contenteditable="false"]' ? {} : null) });
/** 読み込み直しの前の画面。入力欄、移った先、t3 に消したことが届くのを待ったかを記録する */
function page(storage: ReturnType<typeof tabStorage> | null, text: string, parts = false) {
  const log: string[] = [];
  const box = composerBox(text, parts);
  return {
    log,
    box,
    text: draftIn(box),
    tab: {
      storage,
      now: 1_000_000,
      clear: () => void (log.push("clear"), (box.innerText = "")),
      settle: async () => void log.push("settle"),
      replace: (path: string) => void log.push(`replace ${path}`),
    },
  };
}
/** 読み込み直した後の画面で、控えを入力欄に入れる */
function arrive(storage: ReturnType<typeof tabStorage>, here: string | null, now: number, fits = true) {
  const box = composerBox("");
  const used = takeStashed(storage, here, now, (text: string) => {
    if (fits) box.innerText += text;
    return fits;
  });
  return { used, box };
}
const TARGET = { env: "env-b", id: "thread-2" };

test("移る前に入力欄の文をタブの控えに置き、元の入力欄から消して、行き先を読み込み直す", async () => {
  const storage = tabStorage();
  const before = page(storage, "  書きかけ\nの文 ");
  await leave(before.tab, TARGET, before.text, true);
  expect(before.log).toEqual(["clear", "settle", "replace /env-b/thread-2"]);
  expect(before.box.innerText).toBe("");
  expect(JSON.parse(storage.m.get(DRAFT_KEY)!)).toEqual({ to: "thread-2", text: "書きかけ\nの文", at: 1_000_000 });

  const after = arrive(storage, "thread-2", 1_000_000 + 120_000);
  expect(after.used).toBe(true);
  expect(after.box.innerText).toBe("書きかけ\nの文");
  expect(storage.m.has(DRAFT_KEY)).toBe(false);
});

test("「戻る」では元の会話へ文を持っていくが、対象の入力欄からは消さない", async () => {
  const storage = tabStorage();
  const before = page(storage, "続き");
  await leave(before.tab, { env: "env-a", id: "thread-1" }, before.text, false);
  expect(before.log).toEqual(["replace /env-a/thread-1"]);
  expect(before.box.innerText).toBe("続き");
  expect(arrive(storage, "thread-1", 1_000_001).box.innerText).toBe("続き");
});

test("部品の入った文と、控えを置けないタブの文は、取らずに元の入力欄に残して移る", async () => {
  for (const [name, storage, parts] of [
    ["メンションがある", tabStorage(), true],
    ["sessionStorage を読めない", tabStorage("blocked"), false],
    ["sessionStorage が一杯", tabStorage("full"), false],
    ["sessionStorage が無い", null, false],
  ] as const) {
    const before = page(storage, "@file を見て", parts);
    await leave(before.tab, TARGET, before.text, true);
    expect([name, before.log, before.box.innerText]).toEqual([name, ["replace /env-b/thread-2"], "@file を見て"]);
    expect([name, storage?.m.size ?? 0]).toEqual([name, 0]);
  }
});

test("移った後に入力欄が空でも、前に置いた控えを空の文で上書きしない", async () => {
  const storage = tabStorage();
  expect(stashDraft(storage, "thread-2", "書きかけ", 1)).toBe(true);
  const again = page(storage, "");
  await leave(again.tab, TARGET, again.text, true);
  expect(again.log).toEqual(["replace /env-b/thread-2"]);
  expect(JSON.parse(storage.m.get(DRAFT_KEY)!).text).toBe("書きかけ");
});

test("行き先の違う控え、2分より古い控え、読めない控えは、入れずに消す", () => {
  const cases: [string, string | null, string | null, number][] = [
    ["行き先が違う", JSON.stringify({ to: "thread-9", text: "x", at: 0 }), "thread-2", 0],
    ["今の画面が会話でない", JSON.stringify({ to: "thread-2", text: "x", at: 0 }), null, 0],
    ["2分を過ぎた", JSON.stringify({ to: "thread-2", text: "x", at: 0 }), "thread-2", 120_001],
    ["JSON でない", "{", "thread-2", 0],
    ["形が違う", JSON.stringify({ to: "thread-2", text: 1, at: "0" }), "thread-2", 0],
    ["文が空", JSON.stringify({ to: "thread-2", text: "", at: 0 }), "thread-2", 0],
  ];
  for (const [name, stored, here, now] of cases) {
    const storage = tabStorage();
    if (stored !== null) storage.m.set(DRAFT_KEY, stored);
    const after = arrive(storage, here, now);
    expect([name, after.used, after.box.innerText, storage.m.has(DRAFT_KEY)]).toEqual([name, false, "", false]);
  }
});

test("控えは入力欄に入ったのを見てから消す。控えが無い、読めないタブでは何もしない", () => {
  const storage = tabStorage();
  stashDraft(storage, "thread-2", "書きかけ", 0);
  expect(arrive(storage, "thread-2", 1, false).used).toBe(false);
  expect(storage.m.has(DRAFT_KEY)).toBe(true);
  expect(arrive(storage, "thread-2", 2).box.innerText).toBe("書きかけ");
  expect(arrive(tabStorage(), "thread-2", 3).used).toBe(false);
  expect(takeStashed(tabStorage("blocked"), "thread-2", 3, () => true)).toBe(false);
  expect(takeStashed(null, "thread-2", 3, () => true)).toBe(false);
});

test("対象が台にあるとき、コミットしていない変更は残るものに入れず、戻すと開けなくなると出す", () => {
  const after = { turns: 2, branch: "yonabe/x", pr: { number: 3, url: "https://github.com/octo/app/pull/3" }, changes: true };
  expect(keptAfter(after, false)).toEqual({ branch: "yonabe/x", pr: after.pr, changes: true, lost: false });
  expect(keptAfter(after, true)).toEqual({ branch: "yonabe/x", pr: after.pr, changes: false, lost: true });
  expect(keptAfter({ ...after, changes: false }, true)).toEqual({ branch: "yonabe/x", pr: after.pr, changes: false, lost: false });
  for (const none of [null, undefined]) expect(keptAfter(none, true)).toEqual({ branch: null, pr: null, changes: false, lost: false });
});

test("会話の移動はいつもページの読み込み直しで、画面の中で移る道と、移る間に重ねる写しは無い", () => {
  const source = readFileSync(join(import.meta.dir, "../client/chat.js"), "utf8");
  expect(source).not.toMatch(/__TSR_ROUTER__|history\.(replace|push)(State)?\(|yonabe-cover|cloneNode/);
  expect(source.match(/location\.replace\(/g)?.length).toBe(1);
  expect(source).toContain(`"${DRAFT_KEY}"`);
  expect(DRAFT_KEY).toBe("yonabe-draft");
});

test("前のやり取りの Markdown は、段落、見出し、箇条書き、コードを読み、HTML は文字のまま残す", () => {
  const text = (s: string) => [{ kind: "text" as const, text: s }];
  expect(parseMarkdown("一行目\n二行目\n\n<img src=x onerror=alert(1)>")).toEqual([
    { kind: "p", text: text("一行目\n二行目") },
    { kind: "p", text: text("<img src=x onerror=alert(1)>") },
  ]);
  expect(parseMarkdown("## 題\n- a\n  - b\n- c\n3. x\n4. y")).toEqual([
    { kind: "h", level: 2, text: text("題") },
    { kind: "ul", start: 1, items: [{ depth: 0, text: text("a") }, { depth: 1, text: text("b") }, { depth: 0, text: text("c") }] },
    { kind: "ol", start: 3, items: [{ depth: 0, text: text("x") }, { depth: 0, text: text("y") }] },
  ]);
  expect(parseMarkdown("前\n```sh\n- **a**\n\n# b\n```\n後")).toEqual([{ kind: "p", text: text("前") }, { kind: "code", text: "- **a**\n\n# b" }, { kind: "p", text: text("後") }]);
  expect(parseMarkdown("```\n閉じていない")).toEqual([{ kind: "code", text: "閉じていない" }]);
});

test("リンクにするのは http と https だけ", () => {
  expect(parseInline("**強** `a b` [読む](https://example.com/a_(b)) https://example.com/x。")).toEqual([
    { kind: "strong", text: "強" },
    { kind: "text", text: " " },
    { kind: "code", text: "a b" },
    { kind: "text", text: " " },
    { kind: "link", text: "読む", href: "https://example.com/a_(b)" },
    { kind: "text", text: " " },
    { kind: "link", text: "https://example.com/x", href: "https://example.com/x" },
    { kind: "text", text: "。" },
  ]);
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "/etc/passwd", "file:///x"]) expect([bad, parseInline(`[x](${bad})`)]).toEqual([bad, [{ kind: "text", text: "x" }]]);
});

const req = (path = "/", headers: Record<string, string> = {}, method = "GET") => new Request(`https://yonabe.example.com${path}`, { method, headers });
const html = (headers: Record<string, string> = {}, body = '<!doctype html><html><head><title>T3 Code</title></head><body><div id="root"></div></body></html>') =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });

test("足すのは t3 のアプリの画面だけ。添付、枠の中、sandbox の応答、HTML でない応答には足さない", () => {
  expect(isAppPage(req(), html({ "content-security-policy": "frame-ancestors 'none'" }))).toBe(true);
  expect(isAppPage(req("/env/thread", { "sec-fetch-dest": "document" }), html())).toBe(true);
  expect(isAppPage(req("/", { "sec-fetch-dest": "iframe" }), html())).toBe(false);
  expect(isAppPage(req("/api/assets/x/report.html"), html())).toBe(false);
  expect(isAppPage(req(), html({ "content-security-policy": "sandbox allow-scripts" }))).toBe(false);
  expect(isAppPage(req("/", {}, "POST"), html())).toBe(false);
  expect(isAppPage(req(), new Response("{}", { headers: { "content-type": "application/json" } }))).toBe(false);
});

test("HTML の #root の後ろにスクリプトを1つだけ足し、ほかは変えない", async () => {
  const before = await html().text();
  const res = withChatScript(html({ "content-length": "999", vary: "Accept-Encoding", "cache-control": "no-cache" }), "ja");
  const tag = `<script type="module" src="${chatScript("ja").src}"></script>`;
  expect(await res.text()).toBe(before.replace('<div id="root"></div>', `<div id="root"></div>${tag}`));
  expect(res.headers.get("content-length")).toBeNull();
  expect(res.headers.get("vary")).toBe("Accept-Encoding, accept-language");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect(chatScript("ja").src).toMatch(new RegExp(`^${CHAT_PATH}\\?v=ja-[a-z0-9]+$`));
  expect(chatScript("en").src).not.toBe(chatScript("ja").src);
});

test("スクリプトが引く文は表にあり、余りが無い", () => {
  const source = readFileSync(join(import.meta.dir, "../client/chat.js"), "utf8");
  const keys = Object.keys(chatText("en"));
  const used = new Set(keys.filter((k) => source.includes(`"${k}"`)));
  for (const [, k] of source.matchAll(/\bt\("([\w-]+)"/g)) used.add(k);
  expect([...used].sort()).toEqual(keys.sort());
  expect(source).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
});
