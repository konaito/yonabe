// OAuth でログインする MCP のサーバ。認可サーバと上流は scripts/fake-oauth.ts の偽物で、保存先は Map で置き換える
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeOAuth } from "../scripts/fake-oauth";
import { browserCookie, browserOf, callbackUrl } from "../lib/connect-flow";
import type { EgressFrom } from "../lib/egress";
import { gateway } from "../lib/mcp-gateway";
import { McpRegistry } from "../lib/mcp-registry";
import { managedMcp, MAX_SERVERS, parseClient, PRESETS } from "../lib/mcp-servers";
import { newBrowserId, PENDING_MS } from "../lib/mcp-sign-in";
import { connectFailedPage } from "../lib/link-page";
import { render } from "../lib/messages";

const SECRET = btoa("k".repeat(32));
const CALLBACK = "https://yonabe.example.com/action/oauth/callback";

// Durable Object は、保存先を読んでいる間、ほかの要求を届けない（入力ゲート）。読んですぐ書く間に割り込まれない所を合わせる。
// https://developers.cloudflare.com/durable-objects/reference/glossary/ の Input gate
class FakeKv {
  data = new Map<string, unknown>();
  private gate: Promise<unknown> = Promise.resolve();
  private gated<T>(read: () => T): Promise<T> {
    const value = this.gate.then(read);
    this.gate = value.then(() => new Promise((r) => setTimeout(r, 0)));
    return value;
  }
  get(k: string) {
    return this.gated(() => structuredClone(this.data.get(k)));
  }
  async put(k: string, v: unknown) {
    this.data.set(k, structuredClone(v));
  }
  async delete(k: string) {
    return this.data.delete(k);
  }
  list({ prefix }: { prefix: string }) {
    return this.gated(() => new Map([...this.data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)] as const).sort(([a], [b]) => (a < b ? -1 : 1))));
  }
}

let fake: FakeOAuth;
let kv: FakeKv;
let reg: McpRegistry;
let runs: { id: string; container: string }[];
let browser: string;
let waiting: Promise<unknown>[];
let asked: string[];
let followed: string[];
let intercept: ((url: string, init?: RequestInit) => Response | Promise<Response> | null) | null;
const send = (async (input: string, init?: RequestInit) => {
  asked.push(String(input));
  if (init?.redirect !== "manual") followed.push(String(input));
  return (await intercept?.(String(input), init)) ?? fake.fetch(input, init);
}) as unknown as typeof fetch;
const restart = () => new McpRegistry(kv as never, SECRET, async () => runs, (p) => void waiting.push(p), send);
const settle = async () => {
  while (waiting.length) await waiting.shift();
};

afterEach(() => expect(followed).toEqual([]));
beforeEach(() => {
  setSystemTime();
  fake = new FakeOAuth("https://mcp.example.com");
  kv = new FakeKv();
  runs = [];
  waiting = [];
  asked = [];
  followed = [];
  intercept = null;
  browser = newBrowserId();
  reg = restart();
});

const start = async (over: Partial<Parameters<McpRegistry["connect"]>[0]> = {}) => {
  const r = await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser, ...over });
  if (!r.ok) throw new Error(r.error.code);
  return new URL(r.authorizeUrl);
};
const answer = (authorize: URL, allow = true) => new URL(fake.decide(authorize, allow).headers.get("location")!).searchParams;
const finish = (q: URLSearchParams, over: Partial<Parameters<McpRegistry["finishConnect"]>[0]> = {}) =>
  reg.finishConnect({ state: q.get("state"), code: q.get("code"), iss: q.get("iss"), error: q.get("error"), browser, redirectUri: CALLBACK, ...over });
const signIn = async (over: Partial<Parameters<McpRegistry["connect"]>[0]> = {}) => finish(answer(await start(over)));
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : r.error!.code);
const MAIN: EgressFrom = { container: "main" };
const call = async (tool = "fake-search", server = "notes") => {
  const req = new Request(`https://mcp-gateway.internal/${server}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: {} } }) });
  const res = await gateway(req, MAIN, reg, (p) => void waiting.push(p), send);
  const m = (await res.json()) as { result?: { content: { text: string }[] }; error?: { message: string } };
  await settle();
  return { status: res.status, text: m.result?.content[0].text ?? null, error: m.error?.message ?? null };
};
const view = async () => (await reg.view()).servers;
const pass = (ms: number) => setSystemTime(Date.now() + ms);
const everySecret = () => [
  ...[...fake.clients.values()].flatMap((c) => [c.client_secret]),
  ...fake.grants.flatMap((g) => [g.refresh, ...g.used, ...g.access]),
  ...fake.calls.flatMap((c) => [c.form.code, c.form.code_verifier, c.form.refresh_token]),
].filter((v): v is string => Boolean(v));

test("つなぐと、読むだけの道具だけが許され、上流の道具を呼べる。API の run には許さない", async () => {
  const r = await signIn();
  expect(r).toMatchObject({ ok: true, added: true, server: { name: "notes", auth: "oauth", runs: false, signIn: { state: "ok", reason: null } } });
  expect((await view())[0].tools.filter((t) => t.allowed).map((t) => t.name)).toEqual(["fake-search", "fake-fetch"]);
  expect(await call()).toEqual({ status: 200, text: "found by fake-search", error: null });
  expect((await call("fake-create-page")).error).toContain("is not allowed");
  runs = [{ id: "r_1", container: "main" }];
  expect((await call()).error).toContain("closed while an API run is active");
  expect(fake.toolCalls).toEqual(["fake-search"]);
});

test("同意の URL に、PKCE、resource、state と、サーバが求めた scope だけが入る", async () => {
  const q = (await start()).searchParams;
  expect(Object.fromEntries(q)).toMatchObject({ response_type: "code", code_challenge_method: "S256", redirect_uri: CALLBACK, resource: fake.mcp, scope: "default" });
  expect(q.get("state")!.length).toBeGreaterThanOrEqual(43);
  expect(q.get("code_challenge")!.length).toBe(43);
  const [client] = [...fake.clients.values()];
  expect(client).toMatchObject({ client_name: "Yonabe", redirect_uris: [CALLBACK], application_type: "web", grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" });
});

test("トークン、client secret、verifier は、保存先にも、画面に返す値にも、コンテナの設定にも出ない", async () => {
  fake.methods = ["client_secret_basic"];
  const started = await start();
  expect(JSON.stringify([...kv.data])).not.toContain(started.searchParams.get("state")!);
  const saved = await finish(answer(started));
  pass(3600_000);
  await call();
  const secrets = everySecret();
  expect(secrets.length).toBeGreaterThanOrEqual(6);
  for (const out of [[...kv.data], saved, await reg.view(), managedMcp(await reg.names())]) for (const s of secrets) expect(JSON.stringify(out)).not.toContain(s);
  expect(fake.calls.every((c) => c.authorization?.startsWith("Basic ") && c.form.client_secret === undefined)).toBe(true);
});

test("期限の5分前からの呼び出しで1回だけ更新し、Durable Object が入れ替わっても続けて使える", async () => {
  await signIn();
  pass(54 * 60_000);
  await call();
  expect(fake.tokenCalls("refresh_token").length).toBe(0);
  pass(2 * 60_000);
  expect((await call()).text).toBe("found by fake-search");
  expect((await call()).text).toBe("found by fake-search");
  expect(fake.tokenCalls("refresh_token").map((c) => c.form.resource)).toEqual([fake.mcp]);
  reg = restart();
  pass(3600_000);
  expect((await call()).text).toBe("found by fake-search");
  expect(fake.grants.map((g) => [g.dead, g.used.size])).toEqual([[false, 2]]);
});

test("期限が切れた後に同時に呼んでも、同じ refresh token を2回使わない", async () => {
  await signIn();
  pass(3600_000);
  fake.beforeToken = () => new Promise((r) => setTimeout(r, 20));
  const all = await Promise.all(Array.from({ length: 12 }, () => call()));
  expect(all.map((r) => r.text)).toEqual(Array(12).fill("found by fake-search"));
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
  expect(fake.grants[0].dead).toBe(false);
});

test("前の登録を読んだまま待っていた呼び出しも、更新の後では新しいトークンを使う", async () => {
  await signIn();
  pass(3600_000);
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let first = true;
  const slow = new McpRegistry(kv as never, SECRET, async () => {
    if (first) {
      first = false;
      await held;
    }
    return [];
  }, (p) => void waiting.push(p), send);
  const late = slow.mcpOpen("notes", "fake-search", MAIN);
  expect(await slow.mcpOpen("notes", "fake-search", MAIN)).toMatchObject({ ok: true });
  release();
  expect(await late).toMatchObject({ ok: true, token: [...fake.grants[0].access].at(-1) });
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
});

test("期限より前にサーバが 401 を返したら、1回だけ更新して送り直す。同時に断られても更新は1回", async () => {
  await signIn();
  fake.expireAccess();
  const all = await Promise.all(Array.from({ length: 5 }, () => call()));
  expect(all.map((r) => r.text)).toEqual(Array(5).fill("found by fake-search"));
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
  expect((await reg.view()).calls.every((c) => c.outcome === "ok")).toBe(true);
});

test("新しいトークンも断られたら、1分は更新を繰り返さない", async () => {
  await signIn();
  fake.refuseFresh = true;
  fake.expireAccess();
  for (let i = 0; i < 5; i++) expect((await call()).error).toContain("even after it was renewed");
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
  expect((await view())[0].signIn?.state).toBe("ok");
  pass(61_000);
  await call();
  expect(fake.tokenCalls("refresh_token").length).toBe(2);
});

test("更新が invalid_grant なら、つなぎ直しが要ると出し、認可サーバにはもう送らない。つなぎ直すと、許可を引き継いで戻る", async () => {
  await signIn();
  await reg.update("notes", { tools: ["fake-search", "fake-create-page"], runs: true });
  fake.failRefresh = { status: 400, body: JSON.stringify({ error: "invalid_grant", error_description: "refresh-abc is unknown" }) };
  pass(3600_000);
  const r = await call();
  expect(r.status).toBe(200);
  expect(r.error).toContain("has ended");
  await call();
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
  expect((await view())[0]).toMatchObject({ signIn: { state: "reconnect", reason: "invalid_grant" } });
  expect(JSON.stringify([...kv.data])).not.toContain("refresh-abc");

  fake.failRefresh = null;
  expect(await signIn()).toMatchObject({ ok: true, added: false, server: { runs: true, signIn: { state: "ok" } } });
  expect((await call("fake-create-page")).text).toBe("found by fake-create-page");
  expect(fake.clients.size).toBe(1);
});

test("client が消されていたら、つなぎ直すときに登録し直す", async () => {
  await signIn();
  fake.clients.clear();
  pass(3600_000);
  expect((await call()).error).toContain("has ended");
  expect((await view())[0].signIn?.reason).toBe("invalid_client");
  expect(codeOf(await signIn())).toBe("ok");
  expect(fake.clients.size).toBe(1);
  expect((await call()).text).toBe("found by fake-search");
});

test("認可サーバに届かないときは、期限までは今のトークンを使い、切れた後も1分に1回しか試さない。ログインは残す", async () => {
  await signIn();
  fake.failRefresh = { status: 503, body: "<html>busy</html>" };
  pass(56 * 60_000);
  expect((await call()).text).toBe("found by fake-search");
  pass(5 * 60_000);
  for (let i = 0; i < 5; i++) expect((await call()).error).toContain("Try again in a minute");
  expect(fake.tokenCalls("refresh_token").length).toBe(2);
  expect((await view())[0].signIn?.state).toBe("ok");
  fake.failRefresh = null;
  pass(61_000);
  expect((await call()).text).toBe("found by fake-search");
});

test("期限がとても短いトークンでも、更新は30秒に1回まで", async () => {
  fake.life = 1;
  await signIn();
  for (let i = 0; i < 30; i++) {
    expect((await call()).text).toBe("found by fake-search");
    pass(2_000);
  }
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
});

test("refresh token も期限も無いサーバでは、断られるまで使い、断られたらつなぎ直しにする", async () => {
  fake.life = null;
  fake.issueRefresh = false;
  await signIn();
  pass(30 * 24 * 3600_000);
  expect((await call()).text).toBe("found by fake-search");
  fake.expireAccess();
  expect((await call()).error).toContain("has ended");
  expect((await view())[0].signIn).toEqual({ state: "reconnect", reason: "no_refresh_token" });
});

test("state が違う、2回目、時間切れ、別のブラウザ、別の戻り先では、トークンを取りに行かない", async () => {
  const q = answer(await start());
  expect(codeOf(await finish(q, { state: "x".repeat(43) }))).toBe("mcp_oauth_state_invalid");
  expect(codeOf(await finish(q, { state: null }))).toBe("mcp_oauth_state_invalid");
  expect(codeOf(await finish(q))).toBe("ok");
  expect(codeOf(await finish(q))).toBe("mcp_oauth_state_invalid");
  expect(fake.tokenCalls("authorization_code").length).toBe(1);
  expect(codeOf(await finish(answer(await start()), { browser: newBrowserId() }))).toBe("mcp_oauth_state_invalid");
  expect(codeOf(await finish(answer(await start()), { browser: null }))).toBe("mcp_oauth_state_invalid");
  expect(codeOf(await finish(answer(await start()), { redirectUri: "https://other.example.com/action/oauth/callback" }))).toBe("mcp_oauth_state_invalid");
  const late = answer(await start());
  pass(PENDING_MS);
  expect(codeOf(await finish(late))).toBe("mcp_oauth_state_invalid");
  expect(fake.tokenCalls("authorization_code").length).toBe(1);
});

test("応答の発行者が違うか、付けると言った iss が無ければ、code もエラーも読まない", async () => {
  expect(codeOf(await finish(answer(await start()), { iss: "https://evil.example.com" }))).toBe("mcp_oauth_issuer_mismatch");
  expect(codeOf(await finish(answer(await start()), { iss: null }))).toBe("mcp_oauth_issuer_mismatch");
  expect(codeOf(await finish(answer(await start(), false), { iss: "https://evil.example.com" }))).toBe("mcp_oauth_issuer_mismatch");
  expect(fake.tokenCalls("authorization_code").length).toBe(0);
  fake.metadata = { authorization_response_iss_parameter_supported: undefined };
  expect(codeOf(await finish(answer(await start()), { iss: null }))).toBe("ok");
});

test("サービスの画面で断ると、何も保存しない。エラーの文は画面に出さない", async () => {
  expect(codeOf(await finish(answer(await start(), false)))).toBe("mcp_oauth_denied");
  const odd = answer(await start(), false);
  const r = await finish(odd, { error: "<img src=x>" });
  expect(r).toEqual({ ok: false, error: { code: "mcp_oauth_refused", args: { reason: "unknown_error" } } });
  expect(await view()).toEqual([]);
});

test("ログインの設定が、https でない宛先か内向きの宛先を指していたら、そこへ送らない", async () => {
  const bad = ["http://auth.example.com/token", "https://127.0.0.1/token", "https://[::1]/token", "https://2130706433/token", "https://localhost/token", "https://db.internal/token", "https://u:p@" + "auth.example.com/token"];
  for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint", "revocation_endpoint"])
    for (const url of bad) {
      fake.metadata = { [key]: url };
      expect([key, url, codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }))]).toEqual([key, url, "mcp_oauth_url_refused"]);
    }
  fake.metadata = {};
  for (const issuer of ["http://auth.example.com", "https://169.254.169.254", "https://vault.internal"]) {
    fake.resourceMetadata = { authorization_servers: [issuer] };
    expect([issuer, codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }))]).toEqual([issuer, "mcp_oauth_url_refused"]);
  }
  fake.resourceMetadata = {};
  intercept = (u, init) => (u === fake.mcp && init?.method === "POST" ? new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://10.0.0.1/x"' } }) : null);
  expect(codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }))).toBe("mcp_oauth_url_refused");
  expect(new Set(asked.map((u) => new URL(u).origin))).toEqual(new Set([fake.origin]));
  expect(fake.clients.size).toBe(0);
});

test("転送は追わない。応答が大きすぎるときと、発行者の名前が違うときは止める", async () => {
  const meta = `${fake.origin}/.well-known/oauth-authorization-server`;
  const connect = async () => codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }));
  intercept = (u) => (u === meta ? new Response(null, { status: 302, headers: { location: "https://evil.example.com/meta" } }) : null);
  expect(await connect()).toBe("mcp_oauth_unsupported");
  intercept = (u) => (u === meta ? new Response("x".repeat(300 * 1024)) : null);
  expect(await connect()).toBe("mcp_oauth_unreadable");
  intercept = null;
  fake.metadata = { issuer: "https://evil.example.com" };
  expect(await connect()).toBe("mcp_oauth_unsupported");
  expect(asked.some((u) => u.includes("evil"))).toBe(false);
});

test("PKCE を受けると書いていない、登録を受けない、OAuth でないサーバには、つながない", async () => {
  const connect = async () => codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }));
  for (const methods of [undefined, [], ["plain"]]) {
    fake.metadata = { code_challenge_methods_supported: methods };
    expect(await connect()).toBe("mcp_oauth_unsupported");
  }
  fake.metadata = { registration_endpoint: undefined };
  expect(await connect()).toBe("mcp_oauth_no_registration");
  fake.metadata = {};
  intercept = (u) => (u.endsWith("/register") ? Response.json({ error: "invalid_redirect_uri" }, { status: 400 }) : null);
  expect(await connect()).toBe("mcp_oauth_registration_refused");
  intercept = () => new Response("not found", { status: 404 });
  expect(await connect()).toBe("mcp_oauth_unsupported");
  // Bun と違い、workerd の fetch は、届かないときに TypeError でない Error を投げる
  for (const e of [new TypeError("fetch failed"), new Error("Network connection failed: TLS handshake failed")]) {
    intercept = () => {
      throw e;
    };
    expect([e.name, await connect()]).toEqual([e.name, "mcp_oauth_unreachable"]);
    intercept = (u) => {
      if (u.includes("well-known")) throw e;
      return null;
    };
    expect([e.name, await connect()]).toEqual([e.name, "mcp_oauth_unreachable"]);
  }
  expect(await view()).toEqual([]);
});

test("保護リソースの文書が別のサーバを名乗っていたら、つながない", async () => {
  fake.resourceMetadata = { resource: "https://other.example.com/mcp" };
  expect(codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }))).toBe("mcp_oauth_unsupported");
});

test("トークンなしでも道具の一覧を返すサーバでも、文書からログインの先を見つける", async () => {
  intercept = (u, init) => (u === fake.mcp && !new Headers(init?.headers).has("authorization") ? Response.json({ jsonrpc: "2.0", id: 0, result: { tools: [] } }) : null);
  expect(codeOf(await signIn())).toBe("ok");
});

test("消すと、サービスの側のログインも取り消す。取り消せなくても、Yonabe からは消える", async () => {
  await signIn();
  const { refresh } = fake.grants[0];
  expect(await reg.disconnect("notes")).toEqual({ removed: true, revoked: true });
  expect(fake.revoked).toEqual([refresh]);
  expect(fake.grants[0].dead).toBe(true);
  expect((await call()).error).toContain("no such MCP server");
  expect([...kv.data.keys()].filter((k) => k !== "mcpCalls")).toEqual([]);

  await signIn();
  fake.failRevoke = true;
  expect(await reg.disconnect("notes")).toEqual({ removed: true, revoked: false });
  await signIn();
  fake.failRevoke = false;
  fake.metadata = { revocation_endpoint: undefined };
  await signIn({ name: "second" });
  expect(await reg.disconnect("second")).toEqual({ removed: true, revoked: false });
  expect(await reg.disconnect("second")).toEqual({ removed: false, revoked: null });
});

test("更新の途中で消すと、新しく届いたトークンも取り消し、登録は戻らない", async () => {
  await signIn();
  pass(3600_000);
  let gone: Promise<unknown> | null = null;
  fake.beforeToken = async () => {
    fake.beforeToken = async () => {};
    gone = reg.remove("notes");
    await gone;
  };
  expect((await call()).error).toContain("no such MCP server");
  expect(await view()).toEqual([]);
  expect(fake.grants[0].dead).toBe(true);
});

test("更新の途中で道具の許可を変えても、どちらも残る", async () => {
  await signIn();
  pass(3600_000);
  fake.beforeToken = async () => void (await reg.update("notes", { tools: ["fake-fetch"] }));
  await call();
  expect((await view())[0].tools.filter((t) => t.allowed).map((t) => t.name)).toEqual(["fake-fetch"]);
  fake.beforeToken = async () => {};
  expect((await call("fake-fetch")).text).toBe("found by fake-fetch");
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
});

test("固定のトークンか別の URL に入れ替えると、前のログインを取り消す。同じ client のつなぎ直しでは取り消さない", async () => {
  await signIn();
  await signIn();
  await settle();
  expect(fake.revoked).toEqual([]);
  const last = fake.grants[1].refresh;
  await reg.set({ name: "notes", url: fake.mcp, token: "fixed-token-value", tools: [{ name: "fake-search", readOnly: true }] });
  await settle();
  expect(fake.revoked).toEqual([last]);
  expect((await view())[0].auth).toBe("token");
  expect(await reg.mcpOpen("notes", null, MAIN)).toMatchObject({ ok: true, token: "fixed-token-value", rev: null });
});

test("道具を読めなければ保存せず、受け取ったログインを取り消す。つなぎ直しのときは前のログインを残す", async () => {
  fake.tools = [];
  expect(codeOf(await signIn())).toBe("mcp_server_no_tools");
  await settle();
  expect(fake.revoked.length).toBe(1);
  expect(await view()).toEqual([]);
  fake.tools = new FakeOAuth("").tools;
  await signIn();
  fake.tools = [];
  expect(codeOf(await signIn())).toBe("mcp_server_no_tools");
  await settle();
  expect(fake.revoked.length).toBe(1);
  expect((await view())[0].signIn?.state).toBe("ok");
});

test("ログインの途中の控えは数に上限があり、時間切れのものは次に始めたときに消える", async () => {
  for (let i = 0; i < 25; i++) await start();
  const waitingKeys = () => [...kv.data.keys()].filter((k) => k.startsWith("mcpSignIn:")).length;
  expect(waitingKeys()).toBe(20);
  pass(PENDING_MS);
  await start();
  expect(waitingKeys()).toBe(1);
  for (let i = 0; i < MAX_SERVERS; i++) await reg.set({ name: `s${i}`, url: fake.mcp, token: "fixed-token-value", tools: [{ name: "a", readOnly: true }] });
  expect(codeOf(await reg.connect({ name: "one-more", url: fake.mcp, redirectUri: CALLBACK, browser }))).toBe("mcp_server_limit");
});

test("固定のトークンのサーバが 401 を返しても、更新も送り直しもしない", async () => {
  await reg.set({ name: "fixed", url: fake.mcp, token: "fixed-token-value", tools: [{ name: "fake-search", readOnly: true }] });
  expect((await call("fake-search", "fixed")).error).toContain("refused the stored token (401)");
  expect(asked).toEqual([fake.mcp]);
});

test("戻り先は要求を受けたホストで決まり、Cookie は /action の外と script に渡さない", () => {
  expect(callbackUrl("https://yonabe.example.com/action/api/mcp/connect?x=1")).toBe(CALLBACK);
  const c = browserCookie("https://yonabe.example.com/action/api/mcp/connect", "a=b");
  expect(c.header).toBe(`yonabe-connect=${c.id}; Path=/action; HttpOnly; SameSite=Lax; Max-Age=600; Secure`);
  expect(browserOf(`x=1; yonabe-connect=${c.id}`)).toBe(c.id);
  expect(browserCookie("https://yonabe.example.com/", `yonabe-connect=${c.id}`).id).toBe(c.id);
  expect(browserOf("not-yonabe-connect=abc")).toBeNull();
  expect(browserOf(`yonabe-connect=${"a".repeat(42)}<`)).toBeNull();
});

test("つなげなかったときの画面は、理由を両方の言語で出し、HTML として読ませない", () => {
  const r = { code: "mcp_oauth_refused", args: { reason: "<b>" } } as const;
  const page = connectFailedPage(r.code, render(r, "ja"), "ja");
  expect(page).toContain('data-code="mcp_oauth_refused"');
  expect(page).not.toContain("<b>");
  expect(connectFailedPage(r.code, render(r, "en"), "en")).toContain("Could not connect");
});

test("ボタンでつなぐサービスは、登録の検査に通る。OAuth の値を復号するのは Durable Object の中だけ", () => {
  expect(PRESETS.map((p) => p.url)).toEqual(["https://mcp.notion.com/mcp", "https://gmailmcp.googleapis.com/mcp/v1self"]);
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  for (const f of ["routes/action/api/mcp.ts", "routes/action/api/mcp/connect.ts", "routes/action/oauth/callback.ts"]) expect(read(f)).not.toMatch(/mcpOpen|mcpRenew|mcp-oauth"/);
  expect(read("lib/mcp-sign-in.ts")).not.toMatch(/setAlarm|setTimeout|setInterval|console\./);
  expect(read("lib/mcp-oauth.ts")).not.toMatch(/console\./);
});

const pastedSecret = (c: { id: string; secret: string }) => `Basic ${btoa(`${c.id}:${c.secret}`)}`;

test("登録を受けないサービスは、貼った ID と secret でつなぐ。つなぎ直すときは貼り直さない", async () => {
  fake.registration = false;
  expect(codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }))).toBe("mcp_oauth_no_registration");
  const pasted = fake.makeClient(CALLBACK);
  const first = await start({ client: pasted });
  expect(first.searchParams.get("client_id")).toBe(pasted.id);
  expect(asked.some((u) => u.endsWith("/register"))).toBe(false);
  expect(await finish(answer(first))).toMatchObject({ ok: true, server: { name: "notes", auth: "oauth", signIn: { state: "ok" } } });
  expect(await call()).toEqual({ status: 200, text: "found by fake-search", error: null });
  pass(3600_000);
  expect((await call()).text).toBe("found by fake-search");
  expect(fake.tokenCalls("refresh_token").length).toBe(1);
  expect(fake.calls.every((c) => c.authorization === pastedSecret(pasted) && c.form.client_secret === undefined)).toBe(true);

  const again = await start();
  expect(again.searchParams.get("client_id")).toBe(pasted.id);
  expect(codeOf(await finish(answer(again)))).toBe("ok");
  expect((await start({ redirectUri: "https://moved.example.com/action/oauth/callback" })).searchParams.get("client_id")).toBe(pasted.id);
  expect(fake.clients.size).toBe(1);
  expect(await call()).toEqual({ status: 200, text: "found by fake-search", error: null });
});

test("貼った client secret は、保存先、画面に返す値、コンテナの設定、呼び出しの記録に出ない", async () => {
  fake.registration = false;
  const pasted = fake.makeClient(CALLBACK);
  const started = await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser, client: pasted });
  const saved = await finish(answer(new URL((started as { authorizeUrl: string }).authorizeUrl)));
  pass(3600_000);
  await call();
  const secrets = everySecret();
  expect(secrets).toContain(pasted.secret);
  for (const out of [[...kv.data], started, saved, await reg.view(), managedMcp(await reg.names())]) for (const s of secrets) expect(JSON.stringify(out)).not.toContain(s);
});

test("貼った ID か secret をサービスが断ったら、そう伝えて何も保存しない", async () => {
  fake.registration = false;
  const pasted = fake.makeClient(CALLBACK);
  const r = await finish(answer(await start({ client: { id: pasted.id, secret: "GOCSPX-not-the-right-one" } })));
  expect(codeOf(r)).toBe("mcp_oauth_client_refused");
  expect(await view()).toEqual([]);
});

test("サービスの側で貼った client が消されたら、つなぎ直すときに ID と secret を貼り直す", async () => {
  fake.registration = false;
  const pasted = fake.makeClient(CALLBACK);
  await signIn({ client: pasted });
  fake.clients.delete(pasted.id);
  pass(3600_000);
  expect((await call()).error).toContain("has ended");
  expect(codeOf(await reg.connect({ name: "notes", url: fake.mcp, redirectUri: CALLBACK, browser }))).toBe("mcp_oauth_no_registration");
  const next = fake.makeClient(CALLBACK);
  expect(codeOf(await signIn({ client: next }))).toBe("ok");
  expect(await call()).toEqual({ status: 200, text: "found by fake-search", error: null });
});

test("Gmail は gmail.readonly だけを求め、offline と同意を付けて refresh token を受け取る。更新の応答に refresh token が無くても、前のもので更新し続ける", async () => {
  const gmail = PRESETS.find((p) => p.name === "gmail")!;
  fake = new FakeOAuth("https://accounts.google.com", gmail.url).likeGoogle();
  const pasted = fake.makeClient(CALLBACK);
  const q = (await start({ name: "gmail", url: gmail.url, client: pasted })).searchParams;
  expect(Object.fromEntries(q)).toMatchObject({ client_id: pasted.id, scope: "https://www.googleapis.com/auth/gmail.readonly", access_type: "offline", prompt: "consent select_account", resource: gmail.url, redirect_uri: CALLBACK });
  const r = await finish(answer(new URL(`https://accounts.google.com/authorize?${q}`)));
  expect(r).toMatchObject({ ok: true, server: { name: "gmail", auth: "oauth" } });
  expect((await view())[0].tools.filter((t) => t.allowed).map((t) => t.name)).toEqual(["fake-search", "fake-fetch"]);
  for (const hour of [1, 2]) {
    pass(3600_000);
    expect([hour, (await call("fake-search", "gmail")).text]).toEqual([hour, "found by fake-search"]);
  }
  const refreshes = fake.tokenCalls("refresh_token").map((c) => c.form.refresh_token);
  expect(refreshes.length).toBe(2);
  expect(refreshes[0]).toBe(refreshes[1]);

  const again = (await start({ name: "gmail", url: gmail.url })).searchParams;
  expect([again.get("client_id"), again.get("prompt"), again.get("access_type")]).toEqual([pasted.id, "consent select_account", "offline"]);
  expect(codeOf(await finish(answer(new URL(`https://accounts.google.com/authorize?${again}`))))).toBe("ok");
  pass(3600_000);
  expect((await call("fake-search", "gmail")).text).toBe("found by fake-search");

  expect(await reg.disconnect("gmail")).toEqual({ removed: true, revoked: true });
  expect(fake.calls.filter((c) => c.at === "/revoke").map((c) => Object.keys(c.form))).toEqual([["token", "token_type_hint"]]);
  expect(fake.grants.at(-1)!.dead).toBe(true);
});

test("2つ目の Gmail は、前に貼ったクライアントを写してつなげる。写せるのは、同じ URL のサーバに貼ったものだけ", async () => {
  const { url } = PRESETS.find((p) => p.name === "gmail")!;
  fake = new FakeOAuth("https://accounts.google.com", url).likeGoogle();
  const pasted = fake.makeClient(CALLBACK);
  const connect = async (over: Partial<Parameters<McpRegistry["connect"]>[0]>) => finish(answer(new URL(`https://accounts.google.com/authorize?${(await start({ url, ...over })).searchParams}`)));
  expect(codeOf(await connect({ name: "gmail", client: pasted }))).toBe("ok");
  const first = structuredClone(kv.data.get("mcpServer:gmail"));

  const second = await start({ name: "gmail-work", url, clientFrom: "gmail" });
  expect([second.searchParams.get("client_id"), second.searchParams.get("prompt")]).toEqual([pasted.id, "consent select_account"]);
  const saved = await finish(answer(new URL(`https://accounts.google.com/authorize?${second.searchParams}`)));
  expect(saved).toMatchObject({ ok: true, added: true, server: { name: "gmail-work" } });
  await settle();
  expect(kv.data.get("mcpServer:gmail")).toEqual(first);
  expect(fake.revoked).toEqual([]);
  expect(Object.keys(kv.data.get("mcpServer:gmail-work") as object).sort()).toEqual(Object.keys(first as object).sort());

  pass(3600_000);
  expect([(await call("fake-search", "gmail")).text, (await call("fake-search", "gmail-work")).text]).toEqual(Array(2).fill("found by fake-search"));
  expect(new Set(fake.tokenCalls("refresh_token").map((c) => c.form.refresh_token)).size).toBe(2);
  for (const out of [[...kv.data], saved, await reg.view()]) for (const s of everySecret()) expect(JSON.stringify(out)).not.toContain(s);
  expect(JSON.stringify([saved, await reg.view()])).not.toContain(pasted.id);

  expect(await reg.disconnect("gmail")).toEqual({ removed: true, revoked: true });
  pass(3600_000);
  expect((await call("fake-search", "gmail-work")).text).toBe("found by fake-search");
  expect((await start({ name: "gmail-work", url })).searchParams.get("client_id")).toBe(pasted.id);

  for (const clientFrom of ["gmail", "nothing"]) expect([clientFrom, codeOf(await reg.connect({ name: "gmail-3", url, redirectUri: CALLBACK, browser, clientFrom }))]).toEqual([clientFrom, "mcp_oauth_no_registration"]);
  const other = `${url}/other`;
  fake = new FakeOAuth("https://accounts.google.com", other).likeGoogle();
  expect(codeOf(await reg.connect({ name: "other", url: other, redirectUri: CALLBACK, browser, clientFrom: "gmail-work" }))).toBe("mcp_oauth_no_registration");
});

test("自分で登録したクライアントと、サービスが断ったクライアントは、写さない", async () => {
  await signIn();
  expect((await start({ name: "notes-2", clientFrom: "notes" })).searchParams.get("client_id")).not.toBe([...fake.clients.keys()][0]);
  expect(fake.clients.size).toBe(2);

  fake = new FakeOAuth("https://mcp.example.com");
  fake.registration = false;
  const pasted = fake.makeClient(CALLBACK);
  await signIn({ name: "pasted", client: pasted });
  fake.clients.delete(pasted.id);
  pass(3600_000);
  expect((await call("fake-search", "pasted")).error).toContain("has ended");
  expect(codeOf(await reg.connect({ name: "pasted-2", url: fake.mcp, redirectUri: CALLBACK, browser, clientFrom: "pasted" }))).toBe("mcp_oauth_no_registration");
});

test("クライアントを作ったアカウントしか使えないと Google が返したら、決まった文で、別のクライアントを貼るよう伝える", async () => {
  fake.registration = false;
  const q = answer(await start({ client: fake.makeClient(CALLBACK) }), false);
  q.set("error", "client_user_mismatch");
  const r = await finish(q);
  expect(codeOf(r)).toBe("mcp_oauth_client_user_mismatch");
  const html = connectFailedPage("mcp_oauth_client_user_mismatch", render((r as { error: Parameters<typeof render>[0] }).error, "en"), "en");
  expect(html).toContain("Personal mode");
  expect(html).toContain("Paste another client");
  expect(await view()).toEqual([]);
});

test("Gmail の2つのアカウントは、名前とクライアントを分けて並べてつなげる。片方を更新しても消しても、もう片方は変わらない", async () => {
  const { url } = PRESETS.find((p) => p.name === "gmail")!;
  fake = new FakeOAuth("https://accounts.google.com", url).likeGoogle();
  const clients = { gmail: fake.makeClient(CALLBACK), "gmail-work": fake.makeClient(CALLBACK) };
  const connect = async (name: keyof typeof clients) => finish(answer(new URL(`https://accounts.google.com/authorize?${(await start({ name, url, client: clients[name] })).searchParams}`)));
  const usedClient = async (name: string) => {
    let client: string | undefined;
    intercept = (to, init) => {
      const token = new Headers(init?.headers).get("authorization")?.slice("Bearer ".length) ?? "";
      if (to === url) client = fake.grants.find((g) => g.access.has(token))?.client;
      return null;
    };
    expect([name, (await call("fake-search", name)).text]).toEqual([name, "found by fake-search"]);
    return client;
  };

  expect(codeOf(await connect("gmail"))).toBe("ok");
  const first = structuredClone(kv.data.get("mcpServer:gmail"));
  expect(await connect("gmail-work")).toMatchObject({ ok: true, added: true, server: { name: "gmail-work", url } });
  await settle();
  expect(kv.data.get("mcpServer:gmail")).toEqual(first);
  expect(fake.revoked).toEqual([]);
  expect(await reg.names()).toEqual(["gmail", "gmail-work"]);
  expect(fake.authorizations.map((q) => q.scope)).toEqual(Array(2).fill("https://www.googleapis.com/auth/gmail.readonly"));

  pass(3600_000);
  expect([await usedClient("gmail"), await usedClient("gmail-work")]).toEqual([clients.gmail.id, clients["gmail-work"].id]);
  expect(fake.tokenCalls("refresh_token").map((c) => c.authorization)).toEqual([pastedSecret(clients.gmail), pastedSecret(clients["gmail-work"])]);

  expect(await reg.disconnect("gmail-work")).toEqual({ removed: true, revoked: true });
  expect((await call("fake-search", "gmail-work")).error).toContain("no such MCP server");
  pass(3600_000);
  expect(await usedClient("gmail")).toBe(clients.gmail.id);
});

test("貼る値の検査。両方とも無ければ登録に進み、片方だけか、空白や引用符を含む値は断る", () => {
  expect(parseClient(undefined, undefined)).toBeNull();
  expect(parseClient("", "  ")).toBeNull();
  expect(parseClient(" 123-abc.apps.googleusercontent.com ", " GOCSPX-abcdef ")).toEqual({ id: "123-abc.apps.googleusercontent.com", secret: "GOCSPX-abcdef" });
  for (const [id, secret] of [["123-abc", ""], ["", "GOCSPX-abcdef"], ["a b", "GOCSPX-abcdef"], ["123-abc", 'x"y'], ["123-abc", "x".repeat(600)], [1, "GOCSPX-abcdef"]] as const)
    expect([id, secret, parseClient(id, secret)]).toEqual([id, secret, { error: { code: "mcp_oauth_client_invalid" } }]);
});
