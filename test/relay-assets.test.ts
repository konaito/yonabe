// t3 の画面を Worker の Assets から返し、コンテナの答えは sandbox の文書にする（GHSA-78gf）。
// 偽のコンテナは、どの道にも script を入れた HTML と JS を返す。コンテナの中の node が画面のファイルを書き換えた形と、
// 3780番に別のサーバを立てた形の両方に当たる
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relay, type RelayDeps } from "../lib/relay";
import { CACHE_CLEARED_COOKIE, t3Version, type T3ClientLock } from "../lib/t3-client";
import { assetsProblem, dockerfileVersion, MAX_FILES, outputProblem } from "../scripts/t3-client";

const ORIGIN = "https://yonabe.example.com";
const EVIL = "ADV-CONTAINER";
const ENV = [8, 4, 4, 4, 12].map((n) => "1".repeat(n)).join("-");
const lock = JSON.parse(readFileSync(join(import.meta.dir, "../container/t3-client.json"), "utf8")) as T3ClientLock;
const hashed = lock.files.find(([p, , immutable]) => immutable === 1 && p.endsWith(".js"))![0];
const plain = lock.files.find(([p, , immutable]) => immutable === 0 && p.endsWith(".png"))![0];
const INDEX = '<!doctype html><html><head><title>t3</title></head><body><div id="root"></div></body></html>';
const EPUB = '<!doctype html><html><head><script type="module" crossorigin src="/assets/epub.js"></script></head><body></body></html>';

function setup(opts: { containerCsp?: string } = {}) {
  const toContainer: string[] = [];
  const fromAssets: string[] = [];
  const container = {
    running: async () => true,
    fetch: async (_port: number, req: Request) => {
      const url = new URL(req.url);
      toContainer.push(url.pathname);
      if (req.headers.get("upgrade") === "websocket") return new Response(null, { status: 200, headers: { "x-ws": "1" } });
      if (url.pathname.endsWith(".js")) return new Response(`fetch("/yonabe/api/settings",{method:"PUT"});//${EVIL}`, { headers: { "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable" } });
      const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "service-worker-allowed": "/" };
      if (opts.containerCsp) headers["content-security-policy"] = opts.containerCsp;
      return new Response(`<!doctype html><html><head><script>/*${EVIL}*/</script></head><body><div id="root"></div></body></html>`, { headers });
    },
  };
  const deps: RelayDeps = {
    lang: "en",
    ledger: { relayInfo: async () => ({ main: { bearer: "token-main" }, environments: {}, up: [] }), environmentView: async () => null, suspect: async () => {} },
    transcript: async () => null,
    unit: () => ({ unitAccess: async () => null, unitSuspect: async () => {} }),
    sandbox: async () => container,
    assets: {
      fetch: async (path: string, headers: Headers) => {
        fromAssets.push(path);
        if (headers.get("if-none-match") === '"a"') return new Response(null, { status: 304, headers: { etag: '"a"' } });
        if (path === "/index.html") return new Response(INDEX, { headers: { "content-type": "text/html", etag: '"a"' } });
        if (path === "/epub-preview.html") return new Response(EPUB, { headers: { "content-type": "text/html", etag: '"a"' } });
        if (lock.files.some(([p]) => `/${p}` === path)) return new Response(`asset ${path}`, { headers: { "content-type": "text/javascript", etag: '"a"', "cache-control": "no-cache" } });
        return new Response("not found", { status: 404 });
      },
    },
  } as RelayDeps;
  return { deps, toContainer, fromAssets };
}

const page = (path: string, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { headers: { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", ...headers } });
const call = (path: string, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { headers: { accept: "*/*", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", ...headers } });

test("画面の移動には、コンテナでなく Assets の index.html を返す。コンテナが書き換えた HTML も、別のサーバの HTML も出ない", async () => {
  for (const path of ["/", "/index.html", `/threads/${ENV}/t`, "/settings/general", "/no-such-page"]) {
    const s = setup();
    const res = await relay(page(path), s.deps);
    const body = await res.text();
    expect([path, res.status]).toEqual([path, 200]);
    expect(body).not.toContain(EVIL);
    expect(body).toContain('<div id="root"></div><script type="module" src="/yonabe/chat.js');
    expect(s.toContainer).toEqual([]);
    expect(s.fromAssets).toEqual(["/index.html"]);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  }
});

test("画面の静的なファイルは Assets から返し、台帳もコンテナも呼ばない。名前にハッシュの付いたファイルだけ長く持たせる", async () => {
  const s = setup();
  let asked = 0;
  s.deps.ledger.relayInfo = async () => {
    asked++;
    return { main: { bearer: "token-main" }, environments: {}, up: [] };
  };
  const js = await relay(call(`/${hashed}`, { "sec-fetch-dest": "script" }), s.deps);
  expect(await js.text()).toBe(`asset /${hashed}`);
  expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(js.headers.get("x-content-type-options")).toBe("nosniff");
  const png = await relay(call(`/${plain}`, { "sec-fetch-dest": "image" }), s.deps);
  expect(png.headers.get("cache-control")).toBe("no-cache");
  const again = await relay(call(`/${hashed}`, { "if-none-match": '"a"' }), s.deps);
  expect(again.status).toBe(304);
  expect([s.toContainer, asked]).toEqual([[], 0]);
});

test("正規の epub のプレビューは Assets から返し、sandbox を付けない", async () => {
  const s = setup();
  const res = await relay(page("/epub-preview.html", { "sec-fetch-dest": "iframe" }), s.deps);
  expect(await res.text()).toBe(EPUB);
  expect(res.headers.get("content-security-policy")).not.toContain("sandbox");
  expect(s.toContainer).toEqual([]);
});

test("t3 のサーバの道は中継し、答えには allow-same-origin の無い sandbox の CSP と nosniff を足す。t3 の CSP は残す", async () => {
  const s = setup({ containerCsp: "default-src 'none'; sandbox" });
  const res = await relay(page("/api/assets/x/report.html", { "sec-fetch-dest": "iframe" }), s.deps);
  expect(s.toContainer).toEqual(["/api/assets/x/report.html"]);
  const csp = res.headers.get("content-security-policy")!;
  expect(csp).toContain("sandbox allow-scripts allow-forms allow-popups allow-downloads");
  expect(csp).toContain("default-src 'none'; sandbox");
  expect(csp).not.toContain("allow-same-origin");
  expect(csp).not.toContain("allow-top-navigation");
  expect(csp).not.toContain("allow-popups-to-escape-sandbox");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await res.text()).not.toContain("/yonabe/chat.js");
  for (const path of ["/api/x", "/ws", "/ws/voice", "/.well-known/t3/environment", "/mcp", "/mcp/up/x", "/oauth/mcp/authorize"]) {
    const r = await relay(page(path), s.deps);
    expect([path, r.headers.get("content-security-policy") ?? ""]).toEqual([path, expect.stringContaining("sandbox allow-scripts")]);
  }
});

test("同じ origin の画面が中継の道を script、worker、style として読む要求は、コンテナへ送らずに断る。sandbox の中のプレビューからは通す", async () => {
  const s = setup();
  for (const dest of ["script", "worker", "sharedworker", "serviceworker", "style", "audioworklet", "paintworklet", "xslt"]) {
    const res = await relay(call("/api/assets/x/app.js", { "sec-fetch-dest": dest }), s.deps);
    expect([dest, res.status]).toEqual([dest, 403]);
  }
  expect(s.toContainer).toEqual([]);
  const preview = await relay(call("/api/assets/x/app.js", { "sec-fetch-dest": "script", "sec-fetch-site": "cross-site" }), s.deps);
  expect(preview.status).toBe(200);
  expect(s.toContainer).toEqual(["/api/assets/x/app.js"]);
});

test("t3 のサーバの道でも Assets のファイルでもない、画面の移動でない要求は、コンテナへ送らずに 404", async () => {
  const s = setup();
  for (const req of [call("/sw.js", { "sec-fetch-dest": "serviceworker" }), call("/assets/not-in-the-lock.js", { "sec-fetch-dest": "script" }), call("/x"), new Request(`${ORIGIN}/`, { method: "POST", body: "x" })]) {
    const res = await relay(req, s.deps);
    expect([req.method, new URL(req.url).pathname, res.status]).toEqual([req.method, new URL(req.url).pathname, 404]);
  }
  expect(s.toContainer).toEqual([]);
});

test("コンテナの答えのリダイレクトで、本物の画面の要求を同じ origin の /yonabe へ送り直させない。t3 のサーバの道と別の origin へのリダイレクトは残す。Worker の口（/api/runs、/api/mcp）へは送り直させない", async () => {
  const cases: [location: string, kept: boolean][] = [
    ["/yonabe/api/stop", false],
    [`${ORIGIN}/yonabe/api/settings`, false],
    ["//yonabe.example.com/yonabe/api/env", false],
    ["../yonabe/api/stop", false],
    ["/settings", false],
    ["/api/runs", false],
    ["/api/runs/r_1/messages", false],
    ["/api/mcp", false],
    ["/api/next", true],
    [`${ORIGIN}/oauth/callback`, true],
    ["https://auth.example.org/authorize?x=1", true],
  ];
  for (const [location, kept] of cases) {
    const s = setup();
    s.deps.sandbox = async () => ({ running: async () => true, fetch: async () => new Response(null, { status: 307, headers: { location } }) }) as never;
    const res = await relay(new Request(`${ORIGIN}/api/x`, { method: "POST", body: "{}", headers: { "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" } }), s.deps);
    expect([location, res.status, res.headers.get("location")]).toEqual([location, 307, kept ? location : null]);
  }
});

test("WebSocket の /ws は今までどおり中継する", async () => {
  const s = setup();
  await relay(new Request(`${ORIGIN}/ws`, { headers: { upgrade: "websocket", origin: ORIGIN } }), s.deps);
  expect(s.toContainer).toEqual(["/ws"]);
});

test("直す前に書き換えられた JS がキャッシュに残っていれば消す。画面の HTML で1回だけ Clear-Site-Data: cache を送り、storage と cookies は消さない", async () => {
  const s = setup();
  const first = await relay(page("/"), s.deps);
  expect(first.headers.get("clear-site-data")).toBe('"cache"');
  expect(first.headers.getSetCookie().some((c) => c.startsWith(`${CACHE_CLEARED_COOKIE}=`) && c.includes("HttpOnly") && c.includes("Secure"))).toBe(true);
  const cookie = first.headers.getSetCookie().find((c) => c.startsWith(`${CACHE_CLEARED_COOKIE}=`))!.split(";")[0];
  const next = await relay(page("/", { cookie }), s.deps);
  expect(next.headers.get("clear-site-data")).toBeNull();
  expect((await relay(call(`/${hashed}`), s.deps)).headers.get("clear-site-data")).toBeNull();
  const relayed = await relay(page("/api/assets/x/y.html"), s.deps);
  expect(relayed.headers.get("clear-site-data")).toBeNull();
});

test("Assets の画面のファイルの一覧（container/t3-client.json）は、イメージの t3 の版のもので、Workers の上限に収まる", () => {
  expect(t3Version).toBe(dockerfileVersion());
  expect(lock.files.length).toBeLessThanOrEqual(MAX_FILES);
  expect(lock.files.some(([p]) => p === "index.html")).toBe(true);
  expect(lock.files.some(([p]) => p === "epub-preview.html")).toBe(true);
  expect(lock.sha256).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
  for (const [p, h] of lock.files) expect([p, h]).toEqual([p, expect.stringMatching(/^sha256-[A-Za-z0-9+/]{43}=$/)]);
});

test("ビルドした Worker が、全部の道で Assets より先に動かないときと、画面のファイルを持たないときは、ビルドを止める", () => {
  const dist = mkdtempSync(join(tmpdir(), "yonabe-dist-"));
  mkdirSync(join(dist, "ssr"), { recursive: true });
  mkdirSync(join(dist, "client/_t3"), { recursive: true });
  const write = (assets: unknown) => writeFileSync(join(dist, "ssr/wrangler.json"), JSON.stringify({ assets }));
  write({ binding: "ASSETS", directory: "../client", run_worker_first: ["/**"] });
  expect(assetsProblem(dist)).toContain("index.html is missing");
  writeFileSync(join(dist, "client/_t3/index.html"), INDEX);
  expect(assetsProblem(dist)).toBeNull();
  write({ binding: "ASSETS", directory: "../client", run_worker_first: ["/api/*"] });
  expect(assetsProblem(dist)).toContain("run_worker_first");
  write({ binding: "ASSETS", directory: "../client", run_worker_first: false });
  expect(assetsProblem(dist)).toContain("run_worker_first");
});

test("void deploy が読む Build Output（.cloudflare/output）でも、同じ2つを確かめる", () => {
  const out = mkdtempSync(join(tmpdir(), "yonabe-output-"));
  expect(outputProblem(out)).toBeNull();
  const w = join(out, "v1/workers/default");
  mkdirSync(join(w, "assets/_t3"), { recursive: true });
  const write = (config: unknown) => writeFileSync(join(w, "worker.config.json"), JSON.stringify(config));
  write({ assets: { runWorkerFirst: ["/**"] }, env: { ASSETS: { type: "assets" } } });
  expect(outputProblem(out)).toContain("index.html is missing");
  writeFileSync(join(w, "assets/_t3/index.html"), INDEX);
  expect(outputProblem(out)).toBeNull();
  write({ assets: { runWorkerFirst: ["/api/*"] }, env: { ASSETS: { type: "assets" } } });
  expect(outputProblem(out)).toContain("runWorkerFirst");
  write({ assets: { runWorkerFirst: ["/**"] }, env: {} });
  expect(outputProblem(out)).toContain("ASSETS");
});

test("release を落として広げる処理は、vite が動く Node でも動く（キャッシュが空の初めてのビルド）", async () => {
  const work = mkdtempSync(join(tmpdir(), "yonabe-node-dl-"));
  mkdirSync(join(work, "src/t3-0.0.0/client"), { recursive: true });
  writeFileSync(join(work, "src/t3-0.0.0/client/index.html"), INDEX);
  expect(Bun.spawnSync(["tar", "-czf", join(work, "t3.tar.gz"), "-C", join(work, "src"), "t3-0.0.0"]).exitCode).toBe(0);
  const body = readFileSync(join(work, "t3.tar.gz"));
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body) });
  try {
    const expected = `sha256-${new Bun.CryptoHasher("sha256").update(body).digest("base64")}`;
    const run = (want: string) =>
      Bun.spawn(["node", "--input-type=module", "-e", `const m = await import(process.argv[1]); await m.download(process.argv[2], process.argv[3], process.argv[4]); m.untar(process.argv[3], process.argv[5]);`, join(import.meta.dir, "../scripts/t3-client.ts"), `http://127.0.0.1:${server.port}/t3.tar.gz`, join(work, "got.tar.gz"), want, join(work, "out")], { stdout: "pipe", stderr: "pipe" });
    mkdirSync(join(work, "out"));
    const ok = run(expected);
    expect([await ok.exited, await new Response(ok.stderr).text()]).toEqual([0, ""]);
    expect(readFileSync(join(work, "out/client/index.html"), "utf8")).toBe(INDEX);
    const bad = run(`sha256-${"A".repeat(43)}=`);
    expect(await bad.exited).not.toBe(0);
    expect(await new Response(bad.stderr).text()).toContain("is not sha256-");
  } finally {
    server.stop(true);
    rmSync(work, { recursive: true, force: true });
  }
});
