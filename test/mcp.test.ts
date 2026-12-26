import { beforeAll, expect, mock, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { inspect, type AccessEnv } from "../lib/access";
import { sessionsView, type Session } from "../lib/history";
import { mcpCaller, serveMcp, type MetaBackend, type RunsBackend } from "../lib/mcp";
import { msg } from "../lib/messages";
import { foreignOrigin, relayable } from "../lib/proxy";
import gate from "../middleware/01.access";
import { newApiToken, type Run } from "../lib/runs";
import { PERSON_SCOPE, refuseSession, scopeOf, type TokenScope } from "../lib/token-scope";

const HOST = "https://action.example.com";
const METADATA = `resource_metadata="${HOST}/.well-known/cloudflare-access-protected-resource/api/mcp"`;
const TEAM = "https://example.cloudflareaccess.com";
const [AUD, RUNS_AUD, MCP_AUD] = ["0", "2", "3"].map((c) => c.repeat(64));
const env: AccessEnv = { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, CF_ACCESS_RUNS_AUD: RUNS_AUD, CF_ACCESS_MCP_AUD: MCP_AUD };
const PERSON = { email: "me@example.com" };
const SERVICE = { common_name: "mcp.access" };

const live = newApiToken();
const revoked = newApiToken();
mock.module("../durable-objects/workspace", () => ({ workspace: () => ({ checkApiToken: async (v: string) => (v === live ? { id: "t_1", repo: "me/app" } : null) }) }));

let key: CryptoKey, keys: JWTVerifyGetKey;
beforeAll(async () => {
  const a = await generateKeyPair("RS256");
  key = a.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(a.publicKey)), kid: "k", alg: "RS256" }] });
});
const jwt = (claims: Record<string, unknown>, aud = MCP_AUD, exp: string | number = "5m") =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(TEAM).setAudience(aud).setExpirationTime(exp).sign(key);

const run: Run = {
  id: "r_abc123", repo: "me/app", issue: 12, title: "直す", source: null, model: null, state: "running", createdAt: 1, updatedAt: 2,
  branch: "action/issue-12-abc123", base: "main", threadPath: "/threads/e/t", turns: 1, answered: 0, nudged: 0, retries: 0, tokenId: "t_1",
};
const SECRET = "sk-ant-oat01-" + "S".repeat(40);
const metaRun: Run = { ...run, model: "claude-opus-5-5", turns: 2, kind: "pr", pr: 34, text: `本文 ${SECRET}`, idempotencyKey: `runIdem:${SECRET}`, threadId: "ui-1", prNumber: 34, prUrl: "https://github.com/me/app/pull/34" };
const session: Session = {
  threadId: "ui-1", title: "直す", repo: "me/app", branch: "fix/x", worktreePath: `/home/node/.t3/worktrees/${SECRET}`, threadPath: "/threads/e/ui-1", status: "completed",
  createdAt: 10, updatedAt: 20, pr: { number: 34, url: "https://github.com/me/app/pull/34", state: "open" }, runId: run.id, issue: null, source: "api", error: null,
  worktreeKept: `変更がある ${SECRET}`, prCheckedAt: 30,
};
const status = {
  now: 1_000_000, phase: "running" as const, startedAt: 900_000, turnActive: true, idleStopAt: 1_600_000, marks: { ready: 5 }, reason: null, lastError: `boot ${SECRET}`,
  key: { kind: "setup-token", savedAt: 1, value: SECRET }, github: [{ owner: "me", kind: "pat", login: "secret-login", savedAt: 1, isDefault: true }],
  repo: { name: "me/app", state: "ready", at: 1, error: null }, backup: { at: 1, size: 2, live: true }, restoreFallback: null,
  usage: { month: "2026-12", usedMs: 3_600_000, limitMs: 144_000_000 }, limits: { sessionMs: 21_600_000, idleMs: 900_000, disabled: false },
  log: [{ at: 1, event: "api-token-created", id: "t_secret" }], runs: { queued: 2, running: 1, holdUntil: 2_000_000 },
};
const calls: unknown[][] = [];
const failedSession: Session = { ...session, threadId: "api-2", title: "失敗", pr: null, status: "failed", runId: "r_failed1", error: msg("run_without_pr") };
const failedRun: Run = { ...run, id: "r_failed1", state: "failed", threadId: "api-2", error: { kind: "no-pr", message: msg("run_without_pr") } };
const scopes: Record<string, TokenScope> = { oauth: PERSON_SCOPE, t_1: scopeOf({ allow: ["me/*"] }) };
let stored: Session[] = [session];
const backend: RunsBackend & MetaBackend = {
  createRun: async (...a) => (calls.push(["create", ...a]), a[0].repo === "me/closed" ? { status: 409, error: msg("issue_closed", { issue: 1 }) } : { status: 202, run }),
  runs: async (q) => (calls.push(["list", q]), [run]),
  run: async (id) =>
    id === run.id
      ? { status: 200, run: metaRun }
      : id === failedRun.id
        ? { status: 200, run: failedRun }
        : id === "r_others"
          ? { status: 403, error: msg("api_token_out_of_scope", { repo: "other/x" }) }
          : { status: 404, error: msg("run_not_found") },
  cancelRun: async (id, tokenId) =>
    (calls.push(["cancel", id, tokenId]),
    id === run.id
      ? { ok: true, run: { ...run, state: "cancelled" } }
      : id === "r_others"
        ? { ok: false, error: msg("api_token_out_of_scope", { repo: "other/x" }), forbidden: true, run: { ...run, id } }
        : { ok: false, error: msg("run_not_found") }),
  listSessions: async ({ tokenId, ...q }) => (calls.push(["sessions", q, tokenId]), sessionsView(stored, q, scopes[tokenId])),
  readSession: async (id, tokenId) => {
    calls.push(["session", id, tokenId]);
    const x = stored.find((s) => s.threadId === id);
    const error = x ? refuseSession(scopes[tokenId], x.repo) : msg("session_not_found");
    return x && !error ? { ok: true, session: x } : { ok: false, error: error! };
  },
  status: async () => status,
  defaultModel: async () => null,
};

/** 本番と同じ順で、Access の JWT、API トークン、道具の順に通す */
async function send(o: { jwt?: string; headers?: Record<string, string>; body?: object; method?: string; path?: string; env?: AccessEnv } = {}): Promise<Response> {
  const { caller } = await import("../lib/runs-auth");
  const method = o.method ?? "POST";
  const req = new Request(HOST + (o.path ?? "/api/mcp"), {
    method,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(o.jwt ? { "cf-access-jwt-assertion": o.jwt } : {}), ...o.headers },
    ...(method === "POST" ? { body: JSON.stringify(o.body ?? { jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}),
  });
  const v = await inspect(req, o.env ?? env, keys);
  if (v.no) return new Response(v.no.text, { status: v.no.status, headers: v.no.headers });
  if (foreignOrigin(req)) return new Response("cross-origin request refused", { status: 403 });
  const who = await mcpCaller(req, v.person, caller);
  return who instanceof Response ? who : serveMcp(req, who, backend);
}
/** 2025年版の返事は1件だけの SSE、2026年版は JSON で来る */
const message = async (res: Response) => {
  const t = await res.text();
  return JSON.parse(res.headers.get("content-type")?.includes("event-stream") ? /^data: (.+)$/m.exec(t)![1] : t);
};
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
async function tool(name: string, args: object, o: Parameters<typeof send>[0] = {}) {
  const res = await send({ jwt: await jwt(PERSON), ...o, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  expect(res.status).toBe(200);
  return ((await message(res)) as { result: { isError?: boolean; structuredContent?: any; content: { text: string }[] } }).result;
}

test("OAuth もヘッダも無ければ、401 と resource_metadata を返す", async () => {
  for (const method of ["POST", "GET", "DELETE"]) {
    const res = await send({ method });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(METADATA);
  }
});
test("API トークンだけでは通らず、401 と resource_metadata を返す", async () => {
  const res = await send({ headers: bearer(live) });
  expect([res.status, res.headers.get("www-authenticate")?.includes(METADATA)]).toEqual([401, true]);
});
test("OAuth で本人と分かれば、API トークンなしで通す。Access が付けたままのトークンは見ない", async () => {
  const t = await jwt(PERSON);
  expect((await send({ jwt: t })).status).toBe(200);
  expect((await send({ jwt: t, headers: bearer("oauth:opaque") })).status).toBe(200);
});
test("サービストークンは、API トークンと組のときだけ通す", async () => {
  const t = await jwt(SERVICE);
  expect((await send({ jwt: t, headers: bearer(live) })).status).toBe(200);
  for (const headers of [{}, bearer("yon_short"), bearer(revoked)]) {
    const res = await send({ jwt: t, headers });
    expect([res.status, res.headers.get("www-authenticate")?.includes(METADATA)]).toEqual([401, true]);
  }
});
test("別の Access アプリの aud と、期限の切れた JWT は断る", async () => {
  for (const aud of [AUD, RUNS_AUD, "9".repeat(64)]) for (const who of [PERSON, SERVICE]) expect((await send({ jwt: await jwt(who, aud), headers: bearer(live) })).status).toBe(403);
  expect((await send({ jwt: await jwt(PERSON, MCP_AUD, Math.floor(Date.now() / 1000) - 3600) })).status).toBe(403);
});
test("MCP の Access アプリの JWT は、/api/mcp の外では断る", async () => {
  for (const who of [PERSON, SERVICE]) {
    const t = await jwt(who);
    for (const p of ["/", "/action", "/action/api/status", "/api/runs", "/api/mcpx", "/api/mcp/../runs", "/mcp", "/ws", "/__void/ready"]) expect((await send({ jwt: t, path: p })).status).toBe(403);
  }
});
test("mcpAud を書くまで、/api/mcp は誰にも開かない", async () => {
  for (const aud of [AUD, RUNS_AUD, MCP_AUD]) expect((await send({ jwt: await jwt(PERSON, aud), env: { ...env, CF_ACCESS_MCP_AUD: "" } })).status).toBe(403);
});
test("別のサイトのページからは、本人の Cookie があっても送れない", async () => {
  const t = await jwt(PERSON);
  for (const origin of ["https://evil.example", "null"]) expect((await send({ jwt: t, headers: { origin } })).status).toBe(403);
  expect((await send({ jwt: t, headers: { origin: HOST } })).status).toBe(200);
});
test("middleware は、/api/mcp に Origin の無い POST を通し、別のサイトの Origin を断る", async () => {
  const pass = async (path: string, headers: Record<string, string>) => {
    const req = new Request(`http://localhost:5291${path}`, { method: "POST", headers });
    const c = { req: { raw: req, url: req.url }, env: { DEV_NO_AUTH: "1" }, set: () => {}, text: (t: string, status: number) => new Response(t, { status }) };
    let passed = false;
    await (gate as unknown as (c: unknown, n: () => Promise<void>) => Promise<unknown>)(c, async () => void (passed = true));
    return passed;
  };
  expect(await pass("/api/mcp", {})).toBe(true);
  expect(await pass("/api/mcp", { origin: "http://localhost:5291" })).toBe(true);
  expect(await pass("/api/mcp", { origin: "https://evil.example" })).toBe(false);
  expect(await pass("/action/api/start", {})).toBe(false);
});
test("/api/mcp の下は t3 へ中継しない", () => {
  for (const p of ["/api/mcp", "/api/mcp/x"]) expect(relayable(p)).toBe(false);
  for (const p of ["/api/mcpx", "/mcp"]) expect(relayable(p)).toBe(true);
});

test("initialize と道具の一覧。run の4つと、読むだけの3つ。セッションを持たない", async () => {
  const t = await jwt(PERSON);
  const init = await send({ jwt: t, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } } });
  expect(init.headers.get("mcp-session-id")).toBeNull();
  expect(init.headers.get("cache-control")).toBe("no-store");
  expect((await message(init)).result.serverInfo.name).toBe("action");
  const list = await message(await send({ jwt: t }));
  expect(list.result.tools.map((x: any) => x.name)).toEqual(["create_run", "list_runs", "get_run", "cancel_run", "list_sessions", "get_session", "get_status"]);
  for (const t of list.result.tools.filter((x: any) => ["list_sessions", "get_session", "get_status"].includes(x.name))) expect(t.annotations.readOnlyHint).toBe(true);
  expect((await send({ jwt: t, method: "GET" })).status).toBe(405);
});
test("run を作る、一覧する、読む、止める", async () => {
  calls.length = 0;
  const made = await tool("create_run", { repo: "me/app", issue: 12, source: "phone" });
  expect(made.structuredContent.run.threadUrl).toBe(`${HOST}/threads/e/t`);
  expect(made.structuredContent.run.tokenId).toBeUndefined();
  expect((await tool("list_runs", { state: "running" })).structuredContent.runs).toHaveLength(1);
  expect((await tool("get_run", { id: run.id })).structuredContent.run.id).toBe(run.id);
  expect((await tool("cancel_run", { id: run.id })).structuredContent.run.state).toBe("cancelled");
  expect(calls).toEqual([
    ["create", { repo: "me/app", issue: 12, source: "phone", model: null }, "oauth", null],
    ["list", { state: "running", limit: 20, tokenId: "oauth" }],
    ["cancel", run.id, "oauth"],
  ]);
});
test("API トークンの既定の repo は、ヘッダ方式のときだけ使う", async () => {
  calls.length = 0;
  const o = { jwt: await jwt(SERVICE), headers: bearer(live) };
  expect((await tool("create_run", { issue: 3 }, o)).isError).toBeFalsy();
  expect(calls).toEqual([["create", { repo: "me/app", issue: 3, source: null, model: null }, "t_1", null]]);
  expect((await tool("create_run", { issue: 3 })).isError).toBe(true);
});
test("断った理由は isError で返す。PR の続きは受けない", async () => {
  calls.length = 0;
  for (const args of [{}, { repo: "me/app" }, { url: "https://example.com/1" }, { url: "https://github.com/me/app/pull/3" }, { repo: "bad", issue: 1 }]) expect((await tool("create_run", args)).isError).toBe(true);
  expect(calls).toEqual([]);
  const refusal = async (name: string, args: object, headers = {}) => JSON.parse((await tool(name, args, { headers })).content[0].text);
  expect(await refusal("create_run", { url: "https://github.com/me/app/pull/3" })).toEqual({ error: "MCP accepts issues only. To continue a pull request, use POST /api/runs", code: "mcp_issue_only" });
  expect(await refusal("get_run", { id: "r_zzzzzz" }, { "accept-language": "ja" })).toEqual({ error: "その run はありません", code: "run_not_found" });
  expect((await refusal("create_run", { repo: "me/closed", issue: 1 })).code).toBe("issue_closed");
  expect((await tool("get_run", { id: "r_zzzzzz" })).isError).toBe(true);
  expect((await tool("get_run", { id: "../x" })).isError).toBe(true);
  expect((await tool("cancel_run", { id: "r_zzzzzz" })).isError).toBe(true);
});
test("API トークンの範囲の外の run は、読めず止められず、中身も返さない", async () => {
  const o = { jwt: await jwt(SERVICE), headers: bearer(live) };
  const got = await tool("get_run", { id: "r_others" }, o);
  expect(got.isError).toBe(true);
  expect(got.content[0].text).toContain("other/x");
  const stopped = await tool("cancel_run", { id: "r_others" }, o);
  expect(stopped.isError).toBe(true);
  expect(stopped.content[0].text).not.toContain("r_others");
});

test("読むだけの道具も、認証が無ければ 401、サービストークンだけでも 401", async () => {
  for (const [name, args] of [["list_sessions", {}], ["get_session", { threadId: "ui-1" }], ["get_status", {}]] as const) {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    expect((await send({ body })).status).toBe(401);
    expect((await send({ body, jwt: await jwt(SERVICE) })).status).toBe(401);
    expect((await send({ body, headers: bearer(live) })).status).toBe(401);
  }
});
test("list_sessions は控えの一覧をメタ情報だけで返す", async () => {
  calls.length = 0;
  const r = (await tool("list_sessions", { state: "open", q: "#34" })).structuredContent;
  expect(r).toEqual({
    sessions: [
      {
        threadId: "ui-1", title: "直す", repo: "me/app", branch: "fix/x", state: "open", t3Status: "completed", source: "api", issue: null, runId: run.id,
        pr: { number: 34, url: "https://github.com/me/app/pull/34", state: "open" }, error: null, createdAt: 10, updatedAt: 20, threadUrl: `${HOST}/threads/e/ui-1`, gone: false, worktreeRemoved: false,
      },
    ],
    total: 1,
    repos: ["me/app"],
  });
  expect(calls).toEqual([["sessions", { repo: null, state: "open", q: "#34", limit: 20 }, "oauth"]]);
  expect((await tool("list_sessions", { state: "nope" })).isError).toBe(true);
  expect((await tool("list_sessions", { limit: 101 })).isError).toBe(true);
});
test("get_session は1件と、起こした run のモデルとターン数を返す。送った文は返さない", async () => {
  const r = (await tool("get_session", { threadId: "ui-1" })).structuredContent;
  expect(r.session.threadId).toBe("ui-1");
  expect(r.run).toEqual({
    id: run.id, kind: "pr", state: "running", repo: "me/app", issue: null, pr: 34, prUrl: "https://github.com/me/app/pull/34", model: "claude-opus-5-5", turns: 2,
    createdAt: 1, startedAt: null, endedAt: null, error: null,
  });
  expect((await tool("get_session", { threadId: "nope" })).isError).toBe(true);
  calls.length = 0;
  for (const threadId of ["../x", "a/b", "", "x".repeat(201)]) expect((await tool("get_session", { threadId })).isError).toBe(true);
  expect(calls).toEqual([]);
});
test("セッションと run の失敗の理由は、run API と同じく、望まれた言語の文にして返す", async () => {
  stored = [failedSession];
  for (const [lang, text] of [["en", "No pull request was opened"], ["ja", "PR が出ませんでした"]]) {
    const o = { headers: { "accept-language": lang } };
    expect((await tool("list_sessions", { state: "failed" }, o)).structuredContent.sessions[0].error).toBe(text);
    const one = (await tool("get_session", { threadId: "api-2" }, o)).structuredContent;
    expect(one.session.error).toBe(text);
    expect(one.run.error).toEqual({ kind: "no-pr", message: text, code: "run_without_pr" });
  }
  expect(JSON.parse((await tool("get_session", { threadId: "nope" })).content[0].text)).toEqual({ error: "That session does not exist", code: "session_not_found" });
  stored = [session];
});
test("絞った API トークンには、範囲の外と repo の無いセッションを、件数にも repo の一覧にも出さない", async () => {
  stored = [session, { ...session, threadId: "out-1", title: "よその題", repo: "other/x" }, { ...session, threadId: "none-1", title: "repo なし", repo: null, runId: null }, { ...session, threadId: "mix-1", runId: "r_others" }];
  const o = { jwt: await jwt(SERVICE), headers: bearer(live) };
  const mine = (await tool("list_sessions", {}, o)).structuredContent;
  expect([mine.sessions.map((x: any) => x.threadId), mine.total, mine.repos]).toEqual([["ui-1", "mix-1"], 2, ["me/app"]]);
  expect((await tool("list_sessions", { repo: "other/x" }, o)).structuredContent.sessions).toEqual([]);
  const refusal = async (threadId: string) => {
    const r = await tool("get_session", { threadId }, o);
    expect([r.isError, r.content[0].text.includes("よその題")]).toEqual([true, false]);
    return JSON.parse(r.content[0].text).code;
  };
  expect([await refusal("out-1"), await refusal("none-1"), await refusal("nope")]).toEqual(["api_token_out_of_scope", "session_not_found", "session_not_found"]);
  expect((await tool("get_session", { threadId: "ui-1" }, o)).structuredContent.run.id).toBe(run.id);
  expect((await tool("get_session", { threadId: "mix-1" }, o)).structuredContent.run).toBeNull();
  const all = (await tool("list_sessions", {})).structuredContent;
  expect([all.total, all.repos]).toEqual([4, ["me/app", "other/x"]]);
  expect((await tool("get_session", { threadId: "none-1" })).structuredContent.session.repo).toBeNull();
  stored = [session];
});
test("get_status はコンテナと上限の状態を返す", async () => {
  expect((await tool("get_status", {})).structuredContent).toEqual({
    now: 1_000_000,
    container: { phase: "running", startedAt: 900_000, turnActive: true, stopAt: 1_600_000, stopBy: "idle", lastStopReason: null },
    usage: { month: "2026-12", usedMs: 3_600_000, limitMs: 144_000_000, remainingMs: 140_400_000 },
    runs: { running: 1, queued: 2, claudeLimitedUntil: 2_000_000 },
    limits: { idleMs: 900_000, sessionMs: 21_600_000, disabled: false },
    defaultModel: "claude-opus-5-5",
  });
});
test("読むだけの道具の結果に、鍵、トークン、GitHub のアカウント、ログ、送った文、コンテナの中のパスが入らない", async () => {
  const out = [
    await tool("list_sessions", {}),
    await tool("get_session", { threadId: "ui-1" }),
    await tool("get_status", {}),
    await tool("get_status", {}, { jwt: await jwt(SERVICE), headers: bearer(live) }),
  ].map((r) => JSON.stringify(r)).join("\n");
  for (const bad of [SECRET, "sk-ant-", "secret-login", "t_secret", "t_1", "runIdem", "本文", "/home/node", "worktreePath", "worktreeKept", "prCheckedAt", "tokenId", "lastError", "marks", "backup", "\"key\"", "\"github\"", "\"log\""]) expect(out).not.toContain(bad);
});
