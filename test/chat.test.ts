// t3 の画面に足すスクリプトのうち、画面から切り離せる所と、中継への差し込みを見る
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hideRule, markerIn, parseInline, parseMarkdown, pathOf, pollEvery, repoInHash, shouldAsk, threadIn } from "../client/chat.js";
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
