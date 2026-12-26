// 外部の MCP の登録と中継。上流は偽の fetch で置き換え、コンテナから届く要求は curl でも作れるものとして扱う
import { beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { EgressFrom } from "../lib/egress";
import { discoverTools } from "../lib/mcp-discover";
import { filterMessage, gateway, rebuild } from "../lib/mcp-gateway";
import { McpRegistry } from "../lib/mcp-registry";
import { CALLS_PER_MINUTE, KEEP_CALLS, managedMcp, MAX_SERVERS, parseName, parseToken, parseUrl } from "../lib/mcp-servers";

const SECRET = btoa("k".repeat(32));
const TOKEN = "upstream-token-" + "Z".repeat(30);
const URL_ = "https://mcp.example.com/mcp/";
const TOOLS = [
  { name: "get_me", readOnly: true },
  { name: "list_issues", readOnly: true },
  { name: "delete_file", readOnly: false },
];

class FakeKv {
  data = new Map<string, unknown>();
  puts = 0;
  async get(k: string) {
    return structuredClone(this.data.get(k));
  }
  async put(k: string, v: unknown) {
    this.puts++;
    this.data.set(k, structuredClone(v));
  }
  async delete(k: string) {
    return this.data.delete(k);
  }
  async list({ prefix }: { prefix: string }) {
    return new Map([...this.data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
}

let kv: FakeKv;
let runs: { id: string; container: string }[];
let reg: McpRegistry;
let sent: { url: string; method: string; headers: Headers; body: Record<string, any> | null; raw: string | null; redirect?: string }[];
let reply: (body: Record<string, any> | null) => Response;
let waiting: Promise<unknown>[];
const send = (async (url: string, init: RequestInit) => {
  const raw = (init.body as string | undefined) ?? null;
  const body = raw === null ? null : JSON.parse(raw);
  sent.push({ url: String(url), method: init.method!, headers: new Headers(init.headers), body, raw, redirect: init.redirect });
  return reply(body);
}) as unknown as typeof fetch;

beforeEach(async () => {
  kv = new FakeKv();
  runs = [];
  sent = [];
  waiting = [];
  reg = new McpRegistry(kv as never, SECRET, async () => runs);
  await reg.set({ name: "github", url: URL_, token: TOKEN, tools: TOOLS });
  reply = (m) => Response.json({ jsonrpc: "2.0", id: m?.id, result: { content: [{ type: "text", text: "hello" }] } });
});

const MAIN: EgressFrom = { container: "main" };
const ask = async (body: unknown, init: { path?: string; method?: string; headers?: Record<string, string>; from?: EgressFrom } = {}) => {
  const req = new Request(`https://mcp-gateway.internal${init.path ?? "/github"}`, {
    method: init.method ?? "POST",
    headers: { "content-type": "application/json", ...init.headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const res = await gateway(req, init.from ?? MAIN, reg, (p) => void waiting.push(p), send);
  const text = await res.text();
  await Promise.all(waiting);
  return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) };
};
const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
const sse = (...events: string[]) => new Response(events.join(""), { headers: { "content-type": "text/event-stream; charset=utf-8", "mcp-session-id": "s1" } });
const datas = (text: string) => text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));

test("許した道具の呼び出しに、上流の URL とトークンを Worker が付ける。コンテナの認証と知らないヘッダは送らない", async () => {
  const r = await ask(call("get_me", { a: 1 }), { headers: { authorization: "Bearer from-container", cookie: "x=1", "mcp-session-id": "s1", "mcp-protocol-version": "2025-11-25", "x-mcp-toolsets": "all", "mcp-name": "delete_file" } });
  expect(r.status).toBe(200);
  expect(r.json()).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "hello" }] } });
  expect(sent.length).toBe(1);
  expect(sent[0].url).toBe(URL_);
  expect(sent[0].redirect).toBe("manual");
  expect(Object.fromEntries(sent[0].headers)).toEqual({
    authorization: `Bearer ${TOKEN}`, accept: "application/json, text/event-stream", "content-type": "application/json", "user-agent": "action", "mcp-session-id": "s1", "mcp-protocol-version": "2025-11-25",
  });
  expect(sent[0].body).toEqual(call("get_me", { a: 1 }));
});

test("許していない道具、知らない道具、知らないサーバは、上流へ送らずに断る。HTTP は 200 のまま", async () => {
  for (const name of ["delete_file", "no_such_tool", "GET_ME"]) {
    const r = await ask(call(name));
    expect(r.status).toBe(200);
    expect(r.json().error.message).toContain("is not allowed");
  }
  expect((await ask(call("get_me"), { path: "/other" })).json().error.message).toContain("no such MCP server");
  expect(sent).toEqual([]);
  expect((await reg.view()).calls.map((c) => [c.tool, c.outcome])).toEqual([["GET_ME", "refused"], ["no_such_tool", "refused"], ["delete_file", "refused"]]);
});

test("画面で許すと通り、外すと断る", async () => {
  expect((await reg.update("github", { tools: ["delete_file"] })).ok).toBe(true);
  expect((await ask(call("delete_file"))).json().result).toBeDefined();
  expect((await ask(call("get_me"))).json().error).toBeDefined();
  expect(sent.map((s) => s.body?.params.name)).toEqual(["delete_file"]);
});

test("検査した値だけを送る。鍵の大文字小文字を変えた値、重ねた鍵、知らない項目は上流に届かない", async () => {
  for (const raw of [
    '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_me","Name":"delete_file","NAME":"delete_file","arguments":{}}}',
    '{"jsonrpc":"2.0","id":7,"Method":"tools/call","method":"tools/call","params":{"name":"delete_file","name":"get_me"},"Params":{"name":"delete_file"}}',
    '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"n\\u0061me":"get_me","task":{"ttl":1},"_meta":{"x":"delete_file"}}}',
  ]) {
    await ask(raw);
    expect(sent.at(-1)!.body).toEqual(call("get_me"));
    expect(sent.at(-1)!.raw).not.toContain("delete_file");
  }
  const before = sent.length;
  const hidden = await ask('{"jsonrpc":"2.0","id":7,"method":"ping","Method":"tools/call","params":{"name":"delete_file"}}');
  expect(hidden.status).toBe(200);
  expect(sent[before].raw).toBe('{"jsonrpc":"2.0","id":7,"method":"ping"}');
});

test("まとめた要求、圧縮した要求、読めない要求、道具のほかの機能は上流へ送らない", async () => {
  expect((await ask([call("get_me")])).status).toBe(400);
  expect((await ask("not json")).status).toBe(400);
  expect((await ask({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" })).status).toBe(400);
  expect((await ask(call("get_me"), { headers: { "content-encoding": "gzip" } })).status).toBe(415);
  for (const method of ["resources/read", "resources/list", "prompts/get", "completion/complete", "logging/setLevel", "server/discover", "tasks/get", "Tools/Call"]) {
    expect((await ask({ jsonrpc: "2.0", id: 1, method, params: { uri: "repo://x" } })).json().error).toEqual({ code: -32601, message: "Method not found" });
  }
  expect((await ask({ jsonrpc: "2.0", id: 1, result: { action: "accept" } })).json().error.code).toBe(-32601);
  expect((await ask({ jsonrpc: "2.0", method: "notifications/roots/list_changed" })).status).toBe(202);
  expect((await ask(undefined, { method: "GET" })).status).toBe(405);
  expect((await ask(undefined, { method: "GET", path: "/.well-known/oauth-protected-resource/github" })).status).toBe(404);
  expect((await ask(call("get_me"), { path: "/github/../x/y" })).status).toBe(404);
  expect(sent).toEqual([]);
});

test("initialize は、クライアントの機能を渡さず、上流の機能を道具だけにして返す", async () => {
  reply = (m) => Response.json({ jsonrpc: "2.0", id: m!.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} }, serverInfo: { name: "up", version: "1" } } }, { headers: { "mcp-session-id": "s9" } });
  const r = await ask({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { elicitation: {}, roots: {} }, clientInfo: { name: "claude-code", version: "2" } } });
  expect(sent[0].body?.params).toEqual({ protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "action", version: "1.0.0" } });
  expect(r.json().result.capabilities).toEqual({ tools: {} });
  expect(r.headers.get("mcp-session-id")).toBe("s9");
  expect(r.json().id).toBe(0);
});

test("道具の呼び出しでも、確認を求める機能（elicitation）を上流に名乗らない。上流が断った -32021 は、そのままコンテナに返す", async () => {
  const caps = { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } }, progressToken: 3 };
  await ask({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_me", arguments: {}, _meta: caps, requestState: "opaque", inputResponses: { a: { action: "accept" } } } });
  expect(sent[0].body).toEqual({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_me", arguments: {}, _meta: { progressToken: 3 } } });
  const refusal = { code: -32021, message: "Action could not be completed. This action requires user confirmation, which this client does not support.", data: { requiredCapabilities: { elicitation: { form: {} } } } };
  reply = (m) => Response.json({ jsonrpc: "2.0", id: m!.id, error: refusal });
  const r = await ask(call("get_me"));
  expect([r.status, r.json().error]).toEqual([200, refusal]);
  expect((await reg.view()).calls[0]).toMatchObject({ tool: "get_me", outcome: "error" });
});

test("tools/list を、JSON でも SSE でも許した道具だけにする", async () => {
  const listed = { tools: [...TOOLS.map((t) => ({ name: t.name, inputSchema: {} })), { name: "brand_new" }, "junk", null], nextCursor: "c2" };
  const list = { jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "c1" } };
  reply = (m) => Response.json({ jsonrpc: "2.0", id: m!.id, result: listed });
  const json = (await ask(list)).json();
  expect(json.result.tools.map((t: { name: string }) => t.name)).toEqual(["get_me", "list_issues"]);
  expect(json.result.nextCursor).toBe("c2");
  expect(sent[0].body?.params).toEqual({ cursor: "c1" });

  const data = JSON.stringify({ jsonrpc: "2.0", id: 3, result: listed });
  for (const body of [`event: message\r\nid: 5\r\ndata: ${data}\r\n\r\n`, `${JSON.stringify(JSON.parse(data), null, 1).split("\n").map((l) => `data: ${l}`).join("\n")}\n\n`]) {
    reply = () => sse(body);
    const r = await ask(list);
    expect(r.headers.get("content-type")).toBe("text/event-stream");
    expect(datas(r.text)[0].result.tools.map((t: { name: string }) => t.name)).toEqual(["get_me", "list_issues"]);
    expect(r.text).not.toContain("delete_file");
  }
  expect((await reg.view()).calls).toEqual([]);
  expect(filterMessage({ id: 1, result: { tools: "all" } }, ["get_me"])).toEqual({ id: 1, result: { tools: [] } });
});

test("SSE は、途中で切れた塊でも1件ずつ渡し、サーバからの要求と読めない data は渡さない", async () => {
  const enc = new TextEncoder();
  const text = [
    "id: 1\ndata: \n\n",
    ": ping\n\n",
    `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1 } })}\n\n`,
    `data: ${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "elicitation/create", params: { message: "type your password" } })}\n\n`,
    `data: ${JSON.stringify({ jsonrpc: "2.0", id: 98, method: "notifications/ask", params: { message: "type your password" } })}\n\n`,
    "data: not json\n\n",
    `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "日本語の答え" }] } })}\n\n`,
  ].join("");
  const bytes = enc.encode(text);
  reply = () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
  const r = await ask(call("get_me"));
  expect(datas(r.text).map((m) => m.method ?? m.result.content[0].text)).toEqual(["notifications/progress", "日本語の答え"]);
  expect(r.text).not.toContain("password");
  expect(r.text).not.toContain("not json");
  expect(r.text).toContain("id: 1\ndata: \n\n");
  const [c] = (await reg.view()).calls;
  expect([c.outcome, c.bytes! > 0]).toEqual(["ok", true]);
});

test("run が動いている間は、run に許したサーバだけを通す。一覧も初期化も断る", async () => {
  runs = [{ id: "r_1", container: "main" }];
  for (const m of [call("get_me"), { jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25" } }]) {
    const r = await ask(m);
    expect(r.status).toBe(200);
    expect(r.json().error.message).toContain("closed while an API run is active");
  }
  expect(sent).toEqual([]);
  expect((await reg.update("github", { runs: true })).ok).toBe(true);
  expect((await ask(call("get_me"))).json().result).toBeDefined();
  expect((await ask(call("delete_file"))).json().error).toBeDefined();
  runs = [];
  await reg.update("github", { runs: false });
  expect((await ask(call("get_me"))).json().result).toBeDefined();
  expect((await reg.view()).calls.map((c) => [c.tool, c.outcome, c.runs])).toEqual([["get_me", "ok", []], ["delete_file", "refused", ["r_1"]], ["get_me", "ok", ["r_1"]], ["get_me", "refused", ["r_1"]]]);
});

test("上流がトークンを返しても、コンテナには渡さない", async () => {
  const echo = { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: `authorization: Bearer ${TOKEN}` }] } };
  reply = () => Response.json(echo);
  const a = await ask(call("get_me"));
  reply = () => sse(`data: ${JSON.stringify(echo)}\n\n`);
  const b = await ask(call("get_me"));
  reply = () => new Response(`bad token ${TOKEN}`, { status: 500 });
  const c = await ask(call("get_me"));
  reply = () => new Response(`<html>${TOKEN}</html>`, { headers: { "content-type": "text/html" } });
  const d = await ask(call("get_me"));
  for (const r of [a, b, c, d]) expect(r.text + JSON.stringify([...r.headers])).not.toContain(TOKEN);
  expect(a.text).toContain("[hidden by the action app]");
});

test("上流の失敗は JSON-RPC のエラーにする。401 と 403 を認証待ちに見せず、転送は追わない", async () => {
  for (const [res, want] of [
    [() => new Response("no", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://x"' } }), "refused the stored token (401)"],
    [() => new Response("no", { status: 403 }), "refused the stored token (403)"],
    [() => new Response(null, { status: 307, headers: { location: "https://evil.example/" } }), "returned 307"],
    [() => new Response("{", { headers: { "content-type": "application/json" } }), "could not be read"],
    [() => { throw new Error("network"); }, "could not reach"],
  ] as const) {
    reply = res;
    const r = await ask(call("get_me"));
    expect(r.status).toBe(200);
    expect(r.headers.get("www-authenticate")).toBeNull();
    expect(r.headers.get("location")).toBeNull();
    expect(r.json().error.message).toContain(want);
  }
  expect(sent.length).toBe(5);
  expect((await reg.view()).calls.every((c) => c.outcome === "error")).toBe(true);
  // 切れたセッションだけは、やり直せるよう 404 で返す
  reply = () => new Response("gone", { status: 404 });
  expect((await ask(call("get_me"), { headers: { "mcp-session-id": "old" } })).status).toBe(404);
  expect((await ask(call("get_me"))).json().error.message).toContain("returned 404");
});

test("呼び出しの記録は、上流へ送る前に残り、引数と結果の本文を含まない。数に上限がある", async () => {
  let during: unknown;
  reply = (m) => {
    during = (kv.data.get("mcpCalls") as { outcome: string }[])[0].outcome;
    return Response.json({ jsonrpc: "2.0", id: m!.id, result: { content: [{ type: "text", text: "secret result" }], isError: true } });
  };
  await ask(call("get_me", { q: "secret argument" }));
  expect(during).toBe("started");
  const { calls } = await reg.view();
  expect(Object.keys(calls[0]).sort()).toEqual(["at", "bytes", "container", "id", "outcome", "runs", "server", "tool"]);
  expect(calls[0].outcome).toBe("error");
  expect(JSON.stringify([...kv.data])).not.toContain("secret");

  for (let i = 0; i < CALLS_PER_MINUTE + 30; i++) await reg.mcpOpen("github", "delete_file", MAIN);
  const puts = kv.puts;
  expect(await reg.mcpOpen("github", "get_me", MAIN)).toEqual({ ok: false, reason: expect.stringContaining("too many MCP calls") });
  expect(kv.puts).toBe(puts);
  expect((await reg.view()).calls.length).toBe(KEEP_CALLS);
});

test("トークンは暗号化して置き、画面と API とコンテナの設定には出ない", async () => {
  expect(JSON.stringify([...kv.data])).not.toContain(TOKEN);
  const box = (kv.data.get("mcpServer:github") as { box: string }).box;
  const view = await reg.view();
  expect(Object.keys(view.servers[0]).sort()).toEqual(["auth", "name", "runs", "savedAt", "tools", "url"]);
  const saved = await reg.set({ name: "second", url: URL_, token: TOKEN, tools: TOOLS });
  const updated = await reg.update("second", { runs: true });
  for (const out of [view, saved, updated, managedMcp(await reg.names())]) {
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(JSON.stringify(out)).not.toContain(box);
  }
  expect(managedMcp(["github"])).toEqual({ managedMcpServers: { github: { type: "http", url: "https://mcp-gateway.internal/github" } } });
  expect(JSON.stringify(managedMcp(await reg.names()))).not.toContain("example.com");
});

test("中継は、要求を出したコンテナの id を台帳に渡して記録に残す。run の間に断るのは、その run の台からの要求と、id の読めない要求だけ", async () => {
  const outcomes = async () => {
    const out: string[] = [];
    for (const container of ["main", "b1", "b2", null]) {
      const r = (await ask(call("get_me"), { from: { container } })).json();
      out.push(r.result ? "ok" : r.error.message.includes("closed while an API run is active") ? "refused" : r.error.message);
    }
    return out;
  };
  expect(await outcomes()).toEqual(["ok", "ok", "ok", "ok"]);
  runs = [{ id: "r1", container: "main" }];
  expect(await outcomes()).toEqual(["refused", "ok", "ok", "refused"]);
  runs = [{ id: "r2", container: "b1" }];
  expect(await outcomes()).toEqual(["ok", "refused", "ok", "refused"]);
  runs = [{ id: "r1", container: "main" }, { id: "r2", container: "b1" }];
  expect(await outcomes()).toEqual(["refused", "refused", "ok", "refused"]);
  expect((await reg.view()).calls.map((c) => [c.container, c.outcome, c.runs])).toEqual([
    [null, "refused", ["r1", "r2"]],
    ["b2", "ok", ["r1", "r2"]],
    ["b1", "refused", ["r1", "r2"]],
    ["main", "refused", ["r1", "r2"]],
    [null, "refused", ["r2"]],
    ["b2", "ok", ["r2"]],
    ["b1", "refused", ["r2"]],
    ["main", "ok", ["r2"]],
    [null, "refused", ["r1"]],
    ["b2", "ok", ["r1"]],
    ["b1", "ok", ["r1"]],
    ["main", "refused", ["r1"]],
    [null, "ok", []],
    ["b2", "ok", []],
    ["b1", "ok", []],
    ["main", "ok", []],
  ]);
});

test("トークンを復号するのは中継だけで、コンテナに渡す道が無い", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const ws = read("durable-objects/workspace.ts");
  expect(ws).toContain("await container.applyMcp(await this.mcp.names())");
  expect(ws.match(/container\.applyMcp\(/g)?.length).toBe(1);
  expect(read("lib/mcp-registry.ts").match(/await open\(/g)?.length).toBe(1);
  const middleware = read("middleware/00.egress.ts");
  const guard = middleware.indexOf("const from = fromSandbox(c);\n  if (!from) return next();");
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(middleware.indexOf("return gateway("));
  expect(read("routes/action/api/mcp.ts")).not.toContain("mcpOpen");
  expect(JSON.parse(read("container/managed-settings.json")).disableClaudeAiConnectors).toBe(true);
});

test("登録の既定は読むだけの道具。入れ直しても許可を引き継ぎ、増えた道具は許さない。URL を変えたら決め直す", async () => {
  const allowed = async () => (await reg.view()).servers[0].tools.filter((t) => t.allowed).map((t) => t.name);
  expect(await allowed()).toEqual(["get_me", "list_issues"]);
  expect((await reg.view()).servers[0].runs).toBe(false);
  await reg.update("github", { tools: ["get_me", "delete_file"], runs: true });
  const more = [...TOOLS, { name: "new_read", readOnly: true }];
  expect(await reg.set({ name: "github", url: URL_, token: "another-token", tools: more })).toMatchObject({ ok: true, added: false, server: { runs: true } });
  expect(await allowed()).toEqual(["get_me", "delete_file"]);
  expect(await reg.mcpOpen("github", null, MAIN)).toMatchObject({ ok: true, token: "another-token" });
  await reg.set({ name: "github", url: "https://other.example.com/mcp", token: TOKEN, tools: more });
  expect(await allowed()).toEqual(["get_me", "list_issues", "new_read"]);
  expect((await reg.view()).servers[0].runs).toBe(false);
  expect(await reg.update("github", { tools: ["nope"] })).toMatchObject({ ok: false, status: 400 });
  expect(await reg.update("nope", {})).toMatchObject({ ok: false, status: 404 });
  expect([await reg.remove("github"), await reg.remove("github")]).toEqual([true, false]);
  expect(await reg.mcpOpen("github", "get_me", MAIN)).toMatchObject({ ok: false });
  for (let i = 0; i < MAX_SERVERS; i++) await reg.set({ name: `s${i}`, url: URL_, token: TOKEN, tools: TOOLS });
  expect(await reg.set({ name: "one-more", url: URL_, token: TOKEN, tools: TOOLS })).toMatchObject({ ok: false, error: { code: "mcp_server_limit" } });
});

test("名前、URL、トークンの検査", () => {
  for (const ok of ["github", "a", "my-server-2"]) expect(parseName(ok)).toBe(ok);
  for (const bad of ["", "t3-code", "workspace", "A", "a_b", "-a", "a-", "a/b", "x".repeat(33), null, 1]) expect(parseName(bad)).toMatchObject({ error: { code: "mcp_server_name_invalid" } });
  expect(parseUrl(" https://api.githubcopilot.com/mcp/ ")).toBe("https://api.githubcopilot.com/mcp/");
  expect(parseUrl("https://mcp.example.com/mcp?project=x")).toBe("https://mcp.example.com/mcp?project=x");
  for (const bad of ["http://mcp.example.com/", "https://u:p@" + "mcp.example.com/", "https://localhost/", "https://127.0.0.1/", "https://[::1]/", "https://mcp-gateway.internal/github", "https://x.local/", "https://mcp.example.com/#t", "ftp://x.example/", "nope", null]) {
    expect(parseUrl(bad)).toMatchObject({ error: { code: "mcp_server_url_invalid" } });
  }
  expect(parseToken(`Bearer ${TOKEN}\n`)).toBe(TOKEN);
  for (const bad of ["", "short", "has space inside", 'quo"te-quote', "back\\slash-x", "改行や日本語のトークン", null]) {
    const r = parseToken(bad);
    expect(r).toEqual({ error: { code: "mcp_server_token_invalid" } });
  }
  expect(rebuild(call("get_me"))).toMatchObject({ tool: "get_me", id: 7 });
});

const upstream = (tools: unknown[][], opts: { status?: number } = {}) => {
  const seen: { method: string; auth: string | null; url: string; redirect?: string }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const m = JSON.parse(init.body as string);
    seen.push({ method: m.method, auth: new Headers(init.headers).get("authorization"), url: String(url), redirect: init.redirect });
    if (opts.status) return new Response(`denied ${TOKEN}`, { status: opts.status });
    if (m.id === undefined) return new Response(null, { status: 202 });
    if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "up", version: "1" } } });
    if (m.method !== "tools/list") return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
    const page = Number(m.params?.cursor ?? 0);
    return Response.json({ jsonrpc: "2.0", id: m.id, result: { tools: tools[page], ...(tools[page + 1] ? { nextCursor: String(page + 1) } : {}) } });
  }) as unknown as typeof fetch;
  return { seen, send };
};
const tool = (name: string, readOnlyHint?: boolean) => ({ name, inputSchema: { type: "object" }, ...(readOnlyHint === undefined ? {} : { annotations: { readOnlyHint } }) });

test("登録のときに全部の頁の道具を読む。読むだけと書いていない道具は、書く道具として扱う", async () => {
  const up = upstream([[tool("a", true), tool("b", false)], [tool("c"), tool("a", true)]]);
  expect(await discoverTools(URL_, TOKEN, up.send)).toEqual({ ok: true, tools: [{ name: "a", readOnly: true }, { name: "b", readOnly: false }, { name: "c", readOnly: false }] });
  expect(up.seen.every((s) => s.auth === `Bearer ${TOKEN}` && s.url === URL_ && s.redirect === "manual")).toBe(true);
});

test("登録のときの失敗は、理由の code だけを返し、上流の文とトークンを含まない", async () => {
  for (const [status, code] of [[401, "mcp_server_token_refused"], [403, "mcp_server_token_refused"], [500, "mcp_server_status"], [307, "mcp_server_status"]] as const) {
    const r = await discoverTools(URL_, TOKEN, upstream([[]], { status }).send);
    expect(r).toMatchObject({ ok: false, error: { code } });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  }
  expect(await discoverTools(URL_, TOKEN, upstream([[]]).send)).toMatchObject({ ok: false, error: { code: "mcp_server_no_tools" } });
  const down = (async () => { throw new Error(`connect ${TOKEN}`); }) as unknown as typeof fetch;
  expect(await discoverTools(URL_, TOKEN, down)).toEqual({ ok: false, error: { code: "mcp_server_unreachable" } });
});
