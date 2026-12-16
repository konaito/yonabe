// 要求をどのコンテナへ送るかの決め方と、t3 の画面に足すスクリプトを見る。スクリプトは、ブラウザに配る文字列のまま動かす
import { expect, test } from "bun:test";
import { upstreamRequest } from "../lib/proxy";
import { ENV_COOKIE, ENV_HEADER, ENV_QUERY, environmentScript, route, withEnvironment, withoutMark } from "../lib/routing";

const id = (c: string) => [8, 4, 4, 4, 12].map((n) => c.repeat(n)).join("-");
const A = id("a");
const B = id("b");
const ENTRY = id("e");
const GONE = id("f");
const known = new Set([A, B, ENTRY]);
const HOST = "yonabe.example.com";
const ORIGIN = `https://${HOST}`;
const req = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => new Request(ORIGIN + path, { ...init, headers });
const ws = { upgrade: "websocket" };
const cookie = (env: string) => `other=1; ${ENV_COOKIE}=${env}`;

test("付けた印、道、同じホストの Referer、Cookie の順に決め、決まらなければ入口にする", () => {
  const all = { [ENV_HEADER]: A, referer: `${ORIGIN}/${A}/t`, cookie: cookie(A) };
  const but = (drop: string, env = B) => ({ ...Object.fromEntries(Object.entries(all).filter(([k]) => k !== drop)), ...(drop === ENV_HEADER ? {} : { [ENV_HEADER]: env }) });
  expect(route(req(`/${A}/t`, but("referer")), known)).toEqual({ to: "container", env: B, by: "header" });
  expect(route(req(`/ws?x=1&${ENV_QUERY}=${B}`, { ...ws, cookie: cookie(A) }), known)).toEqual({ to: "container", env: B, by: "query" });
  expect(route(req(`/${B}/t`, but(ENV_HEADER)), known)).toEqual({ to: "container", env: B, by: "path" });
  expect(route(req(`/threads/${B}/t`, but(ENV_HEADER)), known)).toEqual({ to: "container", env: B, by: "path" });
  expect(route(req("/api/x", { referer: `${ORIGIN}/${B}/t`, cookie: cookie(A) }), known)).toEqual({ to: "container", env: B, by: "referer" });
  expect(route(req("/api/x", { referer: `${ORIGIN}/draft/d`, cookie: cookie(B) }), known)).toEqual({ to: "container", env: B, by: "cookie" });
  expect(route(req("/ws", { ...ws, cookie: cookie(B) }), known)).toEqual({ to: "container", env: B, by: "cookie" });
  expect(route(req("/"), known)).toEqual({ to: "entry" });
});

test("名指しされた id が一覧に無ければ、入口へ流さず「無い」と返す", () => {
  const rest = { referer: `${ORIGIN}/${A}/t`, cookie: cookie(A) };
  expect(route(req("/api/x", { ...rest, [ENV_HEADER]: GONE }), known)).toEqual({ to: "missing", env: GONE, by: "header" });
  expect(route(req(`/ws?${ENV_QUERY}=${GONE}`, { ...ws, ...rest }), known)).toEqual({ to: "missing", env: GONE, by: "query" });
  for (const path of [`/${GONE}/t`, `/threads/${GONE}/t`]) expect([path, route(req(path, rest), known)]).toEqual([path, { to: "missing", env: GONE, by: "path" }]);
});

test("Referer と Cookie の id が一覧に無ければ、次の決め方へ進む", () => {
  expect(route(req("/api/x", { referer: `${ORIGIN}/${GONE}/t`, cookie: cookie(A) }), known)).toEqual({ to: "container", env: A, by: "cookie" });
  expect(route(req("/api/x", { cookie: cookie(GONE) }), known)).toEqual({ to: "entry" });
  expect(route(req("/api/x", { cookie: `${cookie(GONE)}; ${ENV_COOKIE}=${B}` }), known)).toEqual({ to: "container", env: B, by: "cookie" });
});

test("形の違う印は、値を返さずに「無い」とする。道、Referer、Cookie の形の違う値は読まない", () => {
  const anything = { has: () => true };
  for (const bad of ["", "a", A.toUpperCase(), `${A} `.padEnd(40, "x"), `${A}, ${B}`, "../../x", "<b>", `${A}/..`]) {
    expect([bad, route(req("/api/x", { [ENV_HEADER]: bad, cookie: cookie(A) }), anything)]).toEqual([bad, { to: "missing", env: null, by: "header" }]);
    expect([bad, route(req(`/ws?${ENV_QUERY}=${encodeURIComponent(bad)}`, { ...ws, cookie: cookie(A) }), anything)]).toEqual([bad, { to: "missing", env: null, by: "query" }]);
    expect([bad, route(req("/", { cookie: cookie(bad) }), anything)]).toEqual([bad, { to: "entry" }]);
  }
  expect(route(req(`/ws?${ENV_QUERY}=${A}&${ENV_QUERY}=${B}`, ws), known)).toEqual({ to: "missing", env: null, by: "query" });
  for (const path of ["/", "/settings/general", "/draft/d", "/threads", "/assets/a.js", "//x/y", `/x/${A}`, `/${A}x/t`, "/%E0%A4%A/t"]) expect([path, route(req(path), anything)]).toEqual([path, { to: "entry" }]);
  for (const referer of ["", "x", "about:client", `https://evil.example/${A}/t`, `${ORIGIN}/settings/${A}`]) expect([referer, route(req("/api/x", { referer }), anything)]).toEqual([referer, { to: "entry" }]);
});

test("WebSocket の印は URL だけ、ほかの要求の印はヘッダーだけを読む", () => {
  expect(route(req(`/api/x?${ENV_QUERY}=${A}`, { cookie: cookie(B) }), known)).toEqual({ to: "container", env: B, by: "cookie" });
  expect(route(req("/ws", { ...ws, [ENV_HEADER]: A, cookie: cookie(B) }), known)).toEqual({ to: "container", env: B, by: "cookie" });
});

test("ページの読み込みでは、Referer より Cookie を先に見る", () => {
  const stale = { referer: `${ORIGIN}/${A}/t`, cookie: cookie(B) };
  expect(route(req("/draft/d", { ...stale, "sec-fetch-dest": "document" }), known)).toEqual({ to: "container", env: B, by: "cookie" });
  expect(route(req("/favicon.ico", { ...stale, "sec-fetch-dest": "image" }), known)).toEqual({ to: "container", env: A, by: "referer" });
  expect(route(req("/draft/d", { referer: `${ORIGIN}/${A}/t`, "sec-fetch-dest": "document" }), known)).toEqual({ to: "container", env: A, by: "referer" });
});

test("t3 へ渡す要求に印を残さず、ほかのクエリ、ヘッダー、本文は変えない", async () => {
  const up = upstreamRequest(withoutMark(req(`/api/x?q=%20a+b&${ENV_QUERY}=${A}&r=~%2F&r`, { [ENV_HEADER]: A, cookie: cookie(A), "content-type": "text/plain" }, { method: "POST", body: "hi" })), "t3");
  expect(up.url).toBe("http://localhost:3780/api/x?q=%20a+b&r=~%2F&r");
  expect([...up.headers]).toEqual([["authorization", "Bearer t3"], ["content-type", "text/plain"]]);
  expect([up.method, await up.text()]).toEqual(["POST", "hi"]);
  const socket = withoutMark(req(`/ws?${ENV_QUERY}=${A}`, { ...ws, "sec-websocket-protocol": "p" }));
  expect([socket.url, ...socket.headers]).toEqual([`${ORIGIN}/ws`, ["sec-websocket-protocol", "p"], ["upgrade", "websocket"]]);
  expect(withoutMark(req(`/ws?a=1&yonabe%2Denv=x&${ENV_QUERY}`, ws)).url).toBe(`${ORIGIN}/ws?a=1`);
  const plain = req("/api/x?q=%20a");
  expect(withoutMark(plain)).toBe(plain);
});

const PAGE = '<!doctype html><html><head><meta charset="UTF-8" /><script>boot()</script></head><body><div id="root"></div></body></html>';
const page = (headers: Record<string, string> = {}) => new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", ...headers } });

test("スクリプトは head の先頭に1つだけ入り、ほかの中身は変わらない", async () => {
  const res = withEnvironment(req(`/${A}/t`), page({ etag: 'W/"1"', "last-modified": "x", "content-length": "9" }), A);
  expect(await res.text()).toBe(PAGE.replace("<head>", `<head><script>${environmentScript(A, true)}</script>`));
  expect([...res.headers]).toEqual([["cache-control", "no-cache"], ["content-type", "text/html; charset=utf-8"], ["set-cookie", `${ENV_COOKIE}=${A}; Path=/; SameSite=Lax; Secure`]]);
  expect(withEnvironment(new Request(`http://localhost/${A}/t`), page(), A).headers.get("set-cookie")).toBe(`${ENV_COOKIE}=${A}; Path=/; SameSite=Lax`);
});

test("スクリプトは HTML を途中で閉じない。形の違う id は埋めない", () => {
  expect(environmentScript(A, false)).not.toMatch(/<\/script|<!--|<script/i);
  for (const bad of ["", "</script>", `${A}"`]) expect(() => environmentScript(bad, false)).toThrow();
  expect(() => withEnvironment(req("/"), page(), "x")).toThrow();
});

type Socket = { url: string; protocols: unknown[] };
/** 1つのブラウザ。Cookie はタブの間で共有し、sessionStorage はタブごとに持つ */
function browser(over: { cookies?: boolean } = {}) {
  let jar = "";
  const setCookie = (line: string) => void (over.cookies === false || (jar = line.split(";")[0]));
  return {
    tab(storage: Map<string, string> | null = new Map()) {
      const loads: string[] = [];
      const listeners = new Map<string, (e: unknown) => void>();
      const fetched: unknown[][] = [];
      const sockets: Socket[] = [];
      const metas: Record<string, string>[] = [];
      const xhrs: { opened: unknown[]; headers: [string, string][] }[] = [];
      const blocked = () => {
        throw new Error("SecurityError");
      };
      class FakeSocket {
        static OPEN = 1;
        constructor(url: string, ...protocols: unknown[]) {
          sockets.push({ url, protocols });
        }
      }
      class FakeXhr {
        opened: unknown[] = [];
        headers: [string, string][] = [];
        constructor() {
          xhrs.push(this);
        }
        open(...args: unknown[]) {
          this.opened = args;
        }
        setRequestHeader(k: string, v: string) {
          this.headers.push([k, v]);
        }
      }
      let env = "";
      const win = () => w as any;
      let w: Record<string, unknown> = {};
      async function load(path: string, headers: Record<string, string> = {}, type = "navigate") {
        listeners.get("pagehide")?.({});
        await open(path, headers, type);
      }
      async function open(path: string, headers: Record<string, string>, type: string) {
        const r = req(path, { ...headers, "sec-fetch-dest": "document", ...(jar ? { cookie: jar } : {}) });
        const to = route(r, known);
        if (to.to === "missing") return void loads.push("missing");
        env = to.to === "entry" ? ENTRY : to.env;
        loads.push(env);
        if (loads.length > 20) throw new Error("読み込み直しが止まらない");
        const res = withEnvironment(r, page(), env);
        setCookie(res.headers.get("set-cookie")!);
        const script = /<head><script>([\s\S]*?)<\/script>/.exec(await res.text())![1];
        let again = false;
        listeners.clear();
        w = {
          location: { protocol: "https:", host: HOST, origin: ORIGIN, pathname: path, reload: () => (again = true) },
          performance: { getEntriesByType: () => [{ type }] },
          document: {
            baseURI: ORIGIN + path,
            createElement: () => ({}),
            head: { append: (m: Record<string, string>) => metas.push(m) },
            set cookie(line: string) {
              setCookie(line);
            },
          },
          sessionStorage: storage ? { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) } : { getItem: blocked, setItem: blocked, removeItem: blocked },
          addEventListener: (type: string, f: (e: unknown) => void) => listeners.set(type, f),
          fetch: async (...args: unknown[]) => (fetched.push(args), new Response("ok")),
          Request,
          Headers,
          XMLHttpRequest: FakeXhr,
          WebSocket: FakeSocket,
        };
        const before = { fetch: w.fetch, WebSocket: w.WebSocket };
        new Function("window", script)(w);
        if (again) {
          expect([w.fetch, w.WebSocket]).toEqual([before.fetch, before.WebSocket]);
          await open(path, { referer: ORIGIN + path }, "reload");
        }
      }
      /** いまの画面が送る WebSocket を、中継がどこへ送るか */
      const reconnect = () => {
        new (win().WebSocket)(`wss://${HOST}/ws?v=2`);
        return route(req(sockets.at(-1)!.url.slice(`wss://${HOST}`.length), { ...ws, ...(jar ? { cookie: jar } : {}) }), known);
      };
      /** t3 が画面の中で URL だけを変える */
      const move = (path: string) => void ((win().location as { pathname: string }).pathname = path);
      return { move, loads, storage, fetched, sockets, metas, xhrs, win, load, reconnect, fire: (type: string, e: unknown = {}) => listeners.get(type)?.(e), jar: () => jar };
    },
  };
}

test("2つのタブを開いても、先のタブのつなぎ直しは元のコンテナへ戻る", async () => {
  const chrome = browser();
  const [one, two] = [chrome.tab(), chrome.tab()];
  await one.load(`/${A}/t`);
  await two.load(`/${B}/t`);
  expect(one.jar()).toBe(`${ENV_COOKIE}=${B}`);
  expect(one.reconnect()).toEqual({ to: "container", env: A, by: "query" });
  expect(two.reconnect()).toEqual({ to: "container", env: B, by: "query" });
});

test("id の無い画面を開き直すと、タブの控えのコンテナに1回で戻る", async () => {
  const chrome = browser();
  const [one, two] = [chrome.tab(), chrome.tab()];
  await one.load(`/${B}/t`);
  await two.load(`/${A}/t`);
  one.loads.length = 0;
  await one.load("/draft/d");
  expect(one.loads).toEqual([A, B]);
  expect(one.metas).toEqual([{ httpEquiv: "Content-Security-Policy", content: "script-src 'none'" }]);
  await one.load("/draft/d");
  expect(one.loads).toEqual([A, B, B]);
});

test("コンテナを移った後に画面の中で下書きへ移り、再読み込みしても、移る前のコンテナへ戻らない", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  await tab.load(`/${B}/t`, { referer: `${ORIGIN}/${A}/t` });
  await tab.load("/draft/d", { referer: `${ORIGIN}/${A}/t` });
  expect(tab.loads).toEqual([A, B, B]);
});

test("下書きから別のコンテナの会話へ移って「戻る」と、下書きのあったコンテナに戻る", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  await tab.load("/");
  tab.move("/draft/d");
  await tab.load(`/${B}/t`);
  tab.loads.length = 0;
  await tab.load("/draft/d", {}, "back_forward");
  expect(tab.loads).toEqual([B, A]);
  expect(tab.reconnect()).toEqual({ to: "container", env: A, by: "query" });
  await tab.load(`/${B}/t`, {}, "back_forward");
  tab.move("/settings/general");
  await tab.load("/settings/general", {}, "reload");
  expect(tab.loads).toEqual([B, A, B, B]);
});

test("道ごとの控えを使うのは「戻る」「進む」だけで、同じ道を新しく開いたときは使わない", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  tab.move("/settings/general");
  await tab.load(`/${B}/t`);
  await tab.load("/settings/general");
  expect(tab.loads).toEqual([A, B, B]);
});

test("「戻る」の控えは、URL が environmentId を名指しする画面では残さない", async () => {
  const tab = browser().tab();
  for (let i = 0; i < 5; i++) await tab.load(`/${i % 2 ? A : B}/t${i}`);
  expect([...tab.storage!.keys()]).toEqual(["yonabe-env"]);
});

test("URL が名指しする画面では、控えと違っても読み込み直さず、控えを書き換える", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  await tab.load(`/${B}/t`);
  await tab.load(`/threads/${A}/t`);
  await tab.load("/settings/general");
  expect(tab.loads).toEqual([A, B, A, A]);
  await tab.load(`/${GONE}/t`);
  expect(tab.loads.at(-1)).toBe("missing");
});

test("控えのコンテナがもう無ければ、読み込み直しは1回で止まり、開けたコンテナを控える", async () => {
  const tab = browser().tab(new Map([["yonabe-env", GONE]]));
  await tab.load("/draft/d");
  expect(tab.loads).toEqual([ENTRY, ENTRY]);
  await tab.load("/draft/d");
  expect(tab.loads).toEqual([ENTRY, ENTRY, ENTRY]);
  expect([tab.storage!.get("yonabe-env"), tab.storage!.has("yonabe-env-reloaded")]).toEqual([ENTRY, false]);
});

test("Cookie を置けないときも、読み込み直しは1回で止まる", async () => {
  const tab = browser({ cookies: false }).tab(new Map([["yonabe-env", B]]));
  await tab.load("/draft/d");
  expect(tab.loads).toEqual([ENTRY, ENTRY]);
});

test("控えを読めない、控えに書けない、控えの形が違うときは、読み込み直さずに印だけを付ける", async () => {
  const blocked = browser().tab(null);
  await blocked.load("/draft/d");
  const lost = new Map([["yonabe-env", B]]);
  lost.set = () => lost;
  const readonly = browser().tab(lost);
  await readonly.load("/draft/d");
  const odd = browser().tab(new Map([["yonabe-env", "x; Domain=example.com"]]));
  await odd.load("/draft/d");
  for (const tab of [blocked, readonly, odd]) {
    expect(tab.loads).toEqual([ENTRY]);
    expect(tab.reconnect()).toEqual({ to: "container", env: ENTRY, by: "query" });
  }
});

test("戻るで生き返った画面と、前に出たタブは、Cookie と控えを自分のものに戻す", async () => {
  const chrome = browser();
  const [one, two] = [chrome.tab(), chrome.tab()];
  await one.load(`/${A}/t`);
  for (const [type, e] of [["focus", {}], ["pageshow", { persisted: true }]] as const) {
    await two.load(`/${B}/t`);
    one.storage!.set("yonabe-env", B);
    one.fire("pageshow", { persisted: false });
    expect(one.jar()).toBe(`${ENV_COOKIE}=${B}`);
    one.fire(type, e);
    expect([type, one.jar(), one.storage!.get("yonabe-env")]).toEqual([type, `${ENV_COOKIE}=${A}`, A]);
  }
});

test("同じホストへの fetch は、ヘッダーを1つ足すだけで、ほかの引数を同じ値のまま渡す", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  const { fetch } = tab.win();
  const { signal } = new AbortController();
  const body = new ReadableStream();
  const init = { method: "POST", body, duplex: "half", signal, keepalive: true, priority: "high", credentials: "include", headers: [["x-a", "1"]] };
  await fetch("/api/x", init);
  const [input, given] = tab.fetched.at(-1) as [string, Record<string, unknown>];
  expect(input).toBe("/api/x");
  expect([...(given.headers as Headers)]).toEqual([["x-a", "1"], [ENV_HEADER, A]]);
  expect(Object.keys(given).sort()).toEqual(Object.keys(init).sort());
  for (const k of ["method", "duplex", "keepalive", "priority", "credentials"] as const) expect([k, given[k]]).toEqual([k, init[k]]);
  expect(given.body === body && given.signal === signal).toBe(true);
  expect(init.headers).toEqual([["x-a", "1"]]);
  for (const same of ["api/y", `${ORIGIN}/api/y`, new URL(`${ORIGIN}/api/y`)]) {
    await fetch(same);
    expect([same, (tab.fetched.at(-1)![1] as { headers: Headers }).headers.get(ENV_HEADER)]).toEqual([same, A]);
  }
});

test("Request を渡した fetch は、ヘッダーと referrer を引き継ぐ。Request を init に渡す形でも、method と本文が残る", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  const { fetch } = tab.win();
  // Bun の Request は referrerPolicy を持たない
  const like = { url: `${ORIGIN}/api/x`, headers: new Headers({ "x-a": "1" }), referrer: "about:client", referrerPolicy: "no-referrer" };
  await fetch(like);
  const [input, { headers, ...given }] = tab.fetched.at(-1) as [unknown, RequestInit];
  expect(input).toBe(like);
  expect([...(headers as Headers)]).toEqual([["x-a", "1"], [ENV_HEADER, A]]);
  expect(given).toEqual({ referrer: "about:client", referrerPolicy: "no-referrer" });
  const request = new Request(`${ORIGIN}/api/x`, { method: "POST", body: "hi", headers: { "x-a": "1" } });
  await fetch(`${ORIGIN}/api/y`, request);
  const [moved, rest] = tab.fetched.at(-1) as [Request, RequestInit];
  expect([moved.url, moved.method, await moved.text()]).toEqual([`${ORIGIN}/api/y`, "POST", "hi"]);
  expect([...(rest.headers as Headers)].filter(([k]) => k.startsWith("x-"))).toEqual([["x-a", "1"], [ENV_HEADER, A]]);
});

test("別のホストへの fetch、XHR、WebSocket には何も付けず、引数もそのまま渡す", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  const w = tab.win();
  const init = { method: "POST", headers: { "x-a": "1" } };
  for (const url of ["https://evil.example/api", `http://${HOST}/api`, `https://${HOST}:8443/api`, `https://${HOST}.evil.example/`, `//evil.example/${HOST}`, "data:text/plain,x", `blob:https://evil.example/${A}`, "https://"]) {
    await w.fetch(url, init);
    const given = tab.fetched.at(-1)!;
    expect([url, given[0], given[1] === init, given.length]).toEqual([url, url, true, 2]);
    new w.XMLHttpRequest().open("GET", url);
    expect([url, tab.xhrs.at(-1)!.opened, tab.xhrs.at(-1)!.headers]).toEqual([url, ["GET", url], []]);
  }
  const foreign = new Request("https://evil.example/x");
  await w.fetch(foreign);
  expect(tab.fetched.at(-1)).toEqual([foreign]);
  for (const url of ["wss://evil.example/ws", `wss://${HOST}:8443/ws`, "ws://"]) {
    new w.WebSocket(url, ["p"]);
    expect(tab.sockets.at(-1)).toEqual({ url, protocols: [["p"]] });
  }
});

test("XHR は、開いた後にヘッダーを1つ足す", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  new (tab.win().XMLHttpRequest)().open("POST", "/api/assets/x", true);
  expect(tab.xhrs.at(-1)).toMatchObject({ opened: ["POST", "/api/assets/x", true], headers: [[ENV_HEADER, A]] });
});

test("WebSocket は URL に1つ足すだけで、protocols、定数、継承はそのまま使える", async () => {
  const tab = browser().tab();
  await tab.load(`/${A}/t`);
  const { WebSocket: W } = tab.win();
  const one = new W(`wss://${HOST}/ws?q=%20a+b`, ["p1", "p2"]);
  expect(tab.sockets.at(-1)).toEqual({ url: `wss://${HOST}/ws?q=%20a+b&${ENV_QUERY}=${A}`, protocols: [["p1", "p2"]] });
  new W(new URL(`wss://${HOST}/ws`));
  expect(tab.sockets.at(-1)).toEqual({ url: `wss://${HOST}/ws?${ENV_QUERY}=${A}`, protocols: [] });
  class Mine extends (W as new (url: string) => object) {}
  expect([one instanceof W, W.OPEN, new Mine(`wss://${HOST}/ws`) instanceof Mine]).toEqual([true, 1, true]);
});
