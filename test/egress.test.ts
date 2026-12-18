import { expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { parseClaudeAuth } from "../lib/claude-auth";
import { authorize, CLAUDE_PLACEHOLDER, claudeLaunchEnv, claudePlaceholderEnv, EGRESS_HOSTS, egressFrom, egressProps, githubPlaceholder, relay, settingsChange, type EgressFrom, type EgressSecrets } from "../lib/egress";

const MAIN: EgressFrom = { container: "main" };
const GH_ANY = "ghp_" + "A".repeat(36);
const GH_OCTO = "github_pat_" + "B".repeat(40);
const API_KEY = "sk-ant-api03-" + "C".repeat(40);
const OAT = "sk-ant-oat01-" + "D".repeat(40);
const secrets = (claude: EgressSecrets["claude"] = { kind: "api-key", value: API_KEY }): EgressSecrets => ({
  claude,
  github: [
    { owner: null, token: GH_ANY },
    { owner: "Octo-Org", token: GH_OCTO },
  ],
});
const req = (url: string, headers: Record<string, string> = {}, init: RequestInit = {}) => new Request(url, { headers, ...init });
const out = (r: Request | Response) => {
  if (r instanceof Response) throw new Error(`refused ${r.status}`);
  return r;
};
const basic = (user: string, pass: string) => `Basic ${btoa(`${user}:${pass}`)}`;

test("コンテナに渡す値は目印だけで、預かった値の形の検査も通る", () => {
  expect(claudePlaceholderEnv({ kind: "api-key", value: API_KEY })).toEqual({ ANTHROPIC_API_KEY: CLAUDE_PLACEHOLDER["api-key"] });
  expect(claudePlaceholderEnv({ kind: "setup-token", value: OAT })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_PLACEHOLDER["setup-token"] });
  expect(claudePlaceholderEnv(null)).toEqual({});
  expect(parseClaudeAuth(CLAUDE_PLACEHOLDER["api-key"])).toMatchObject({ kind: "api-key" });
  expect(parseClaudeAuth(CLAUDE_PLACEHOLDER["setup-token"])).toMatchObject({ kind: "setup-token" });
  expect(githubPlaceholder(null)).toBe("yonabe-github-placeholder-_any");
  expect(githubPlaceholder("Octo-Org")).toBe("yonabe-github-placeholder-octo-org");
});

test("値を預けたときだけ、Worker が断る要求を Claude Code に送らせない設定を目印と一緒に渡す", () => {
  const quiet = { DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_ARTIFACT: "1" };
  expect(claudeLaunchEnv({ kind: "api-key", value: API_KEY })).toEqual({ ANTHROPIC_API_KEY: CLAUDE_PLACEHOLDER["api-key"], ...quiet });
  expect(claudeLaunchEnv({ kind: "setup-token", value: OAT })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_PLACEHOLDER["setup-token"], ...quiet });
  expect(claudeLaunchEnv(null)).toEqual({});
  expect(readFileSync("lib/container.ts", "utf8")).toContain('run(["/opt/agent-cloud/start-t3.sh"], { timeoutMs: 30_000, env: { ...claudeLaunchEnv(auth), ...(entrance ? {} : { YONABE_ENTRANCE: "0" }) }, hide: false })');
});

test("git の Basic の目印を、その owner のトークンに替える", () => {
  const r = out(authorize(req("https://github.com/octo-org/x.git/info/refs?service=git-upload-pack", { authorization: basic("x-access-token", githubPlaceholder("octo-org")) }), secrets()));
  expect(r.url).toBe("https://github.com/octo-org/x.git/info/refs?service=git-upload-pack");
  expect(r.headers.get("authorization")).toBe(basic("x-access-token", GH_OCTO));
  expect(r.redirect).toBe("manual");
  const any = out(authorize(req("https://github.com/someone/y.git/info/refs", { authorization: basic("x-access-token", githubPlaceholder(null)) }), secrets()));
  expect(any.headers.get("authorization")).toBe(basic("x-access-token", GH_ANY));
});

test("gh の token と Bearer の目印を替える。owner のものが無ければ owner を決めないものを使う", () => {
  for (const scheme of ["token", "Bearer"]) {
    const r = out(authorize(req("https://api.github.com/graphql", { authorization: `${scheme} ${githubPlaceholder("octo-org")}` }, { method: "POST", body: "{}" }), secrets()));
    expect(r.headers.get("authorization")).toBe(`${scheme} ${GH_OCTO}`);
    expect(r.method).toBe("POST");
  }
  const r = out(authorize(req("https://uploads.github.com/repos/a/b/releases/1/assets", { authorization: `token ${githubPlaceholder("nobody")}` }), secrets()));
  expect(r.headers.get("authorization")).toBe(`token ${GH_ANY}`);
});

test("目印でない認証は触らない。替えられない目印は消して送る", () => {
  const own = out(authorize(req("https://api.github.com/user", { authorization: "token ghp_users_own_value" }), secrets()));
  expect(own.headers.get("authorization")).toBe("token ghp_users_own_value");
  const none = out(authorize(req("https://api.github.com/user", { authorization: `token ${githubPlaceholder("x")}` }), { claude: null, github: [] }));
  expect(none.headers.get("authorization")).toBeNull();
  const broken = out(authorize(req("https://api.github.com/user", { authorization: "token yonabe-github-placeholder-../../etc" }), secrets()));
  expect(broken.headers.get("authorization")).toBeNull();
});

test("Anthropic の目印を、預かった種類のときだけ本物に替える", () => {
  const key = out(authorize(req("https://api.anthropic.com/v1/messages", { "x-api-key": CLAUDE_PLACEHOLDER["api-key"] }, { method: "POST" }), secrets()));
  expect(key.headers.get("x-api-key")).toBe(API_KEY);
  const oat = out(authorize(req("https://api.anthropic.com/v1/messages", { authorization: `Bearer ${CLAUDE_PLACEHOLDER["setup-token"]}` }, { method: "POST" }), secrets({ kind: "setup-token", value: OAT })));
  expect(oat.headers.get("authorization")).toBe(`Bearer ${OAT}`);
  const mismatch = out(authorize(req("https://api.anthropic.com/v1/messages", { "x-api-key": CLAUDE_PLACEHOLDER["api-key"] }, { method: "POST" }), secrets({ kind: "setup-token", value: OAT })));
  expect(mismatch.headers.get("x-api-key")).toBeNull();
  const login = out(authorize(req("https://api.anthropic.com/v1/messages", { authorization: "Bearer sk-ant-oat01-users-own-login" }, { method: "POST" }), secrets()));
  expect(login.headers.get("authorization")).toBe("Bearer sk-ant-oat01-users-own-login");
});

const ANTHROPIC = "https://api.anthropic.com";
const placeholderHeaders = { "x-api-key": CLAUDE_PLACEHOLDER["api-key"], authorization: `Bearer ${CLAUDE_PLACEHOLDER["setup-token"]}` };
const claudeSecrets: EgressSecrets["claude"][] = [{ kind: "api-key", value: API_KEY }, { kind: "setup-token", value: OAT }];

const claude403 = (url: string, init: RequestInit = {}, extra: Record<string, string> = {}) =>
  claudeSecrets.every((claude) => {
    const r = authorize(req(url, { ...placeholderHeaders, ...extra }, init), secrets(claude));
    return r instanceof Response && r.status === 403;
  });

test("推論のほかの Anthropic の道には、預かった値を付けずに断る", () => {
  for (const [method, path] of [
    ["GET", "/v1/mcp_servers"],
    ["GET", "/v1/mcp_servers?limit=1000&include_additional_installs=true"],
    ["GET", "/v1/models"],
    ["POST", "/v1/messages/batches"],
    ["GET", "/v1/messages/batches"],
    ["POST", "/v1/files"],
    ["GET", "/v1/files/file_1/content"],
    ["POST", "/v1/sessions"],
    ["POST", "/v1/agents"],
    ["GET", "/v1/vaults"],
    ["POST", "/v1/code/sessions"],
    ["GET", "/v1/organizations/me"],
    ["GET", "/api/oauth/profile"],
    ["GET", "/api/oauth/usage"],
    ["POST", "/api/oauth/claude_cli/create_api_key"],
    ["GET", "/api/oauth/organizations/x/mcp/connectors/list"],
    ["GET", "/api/claude_cli/bootstrap?model=claude-haiku-5-5"],
    ["GET", "/api/claude_code_penguin_mode"],
    ["GET", "/v1/messages"],
    ["DELETE", "/v1/messages"],
    ["POST", "/api/claude_code/settings"],
    ["PUT", "/api/claude_code/policy_limits"],
  ] as const)
    expect([method, path, claude403(`${ANTHROPIC}${path}`, { method })]).toEqual([method, path, true]);
});

test("Claude Code が使う道には、預かった種類の値だけを付ける", () => {
  for (const [method, path] of [
    ["POST", "/v1/messages"],
    ["POST", "/v1/messages?beta=true"],
    ["POST", "/v1/messages/count_tokens?beta=true"],
    ["GET", "/api/claude_code/settings"],
    ["GET", "/api/claude_code/policy_limits"],
  ] as const) {
    const key = out(authorize(req(`${ANTHROPIC}${path}`, { "x-api-key": CLAUDE_PLACEHOLDER["api-key"] }, { method }), secrets({ kind: "api-key", value: API_KEY })));
    expect([key.method, key.url, key.headers.get("x-api-key"), key.headers.get("authorization")]).toEqual([method, `${ANTHROPIC}${path}`, API_KEY, null]);
    const oat = out(authorize(req(`${ANTHROPIC}${path}`, { authorization: `Bearer ${CLAUDE_PLACEHOLDER["setup-token"]}` }, { method }), secrets({ kind: "setup-token", value: OAT })));
    expect([oat.method, oat.url, oat.headers.get("x-api-key"), oat.headers.get("authorization")]).toEqual([method, `${ANTHROPIC}${path}`, null, `Bearer ${OAT}`]);
  }
});

test("断った要求は Anthropic へ送らず、method と道だけをログに出す", async () => {
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("upstream")) as unknown as typeof fetch);
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const refused = await relay(req(`${ANTHROPIC}/v1/mcp_servers?limit=1000`, placeholderHeaders), MAIN, async () => secrets());
    expect(refused.status).toBe(403);
    expect(fetched).not.toHaveBeenCalled();
    expect(warned.mock.calls).toEqual([["egress refused: GET api.anthropic.com/v1/mcp_servers"]]);
    const passed = await relay(req(`${ANTHROPIC}/v1/messages?beta=true`, placeholderHeaders, { method: "POST", body: "{}" }), MAIN, async () => secrets());
    expect(await passed.text()).toBe("upstream");
    expect((fetched.mock.calls[0][0] as Request).headers.get("x-api-key")).toBe(API_KEY);
  } finally {
    fetched.mockRestore();
    warned.mockRestore();
  }
});

test("設定で止められず、Claude Code が目印を付けて呼ぶ道は、断ってもログに出さない。設定で止める道、似た道、ほかの断りは出す", async () => {
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("upstream")) as unknown as typeof fetch);
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  const send = (url: string, method: string, extra: Record<string, string> = {}) =>
    relay(req(url, { ...placeholderHeaders, ...extra }, { method, body: method === "POST" ? "{}" : undefined }), MAIN, async () => secrets());
  try {
    for (const [method, path] of [
      ["GET", "/api/claude_cli/bootstrap"],
      ["GET", "/api/claude_cli/bootstrap?model=claude-haiku-5-5"],
      ["GET", "/api/claude_code_penguin_mode"],
    ] as const)
      expect([method, path, (await send(`${ANTHROPIC}${path}`, method)).status]).toEqual([method, path, 403]);
    expect(warned).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();

    for (const [method, path] of [
      ["POST", "/api/event_logging/v2/batch"],
      ["POST", "/api/artifacts/mcp"],
      ["POST", "/api/eval/sdk-AbC123xyz"],
      ["GET", "/api/claude_code_penguin_mode/"],
      ["GET", "/api/event_logging/v2/batch"],
      ["POST", "/api/event_logging/v2/batch/"],
      ["POST", "/api/artifacts/mcp/pre-publish/a1"],
      ["POST", "/api/eval/sdk-AbC123xyz/x"],
      ["POST", "/api/eval/sdk-"],
      ["POST", "/api/eval-authed/sdk-AbC123xyz"],
      ["GET", "/API/claude_cli/bootstrap"],
      ["POST", "/api/claude_cli/bootstrap"],
      ["GET", "/api/claude_code/organizations/metrics_enabled"],
    ] as const)
      expect([method, path, (await send(`${ANTHROPIC}${path}`, method)).status]).toEqual([method, path, 403]);
    expect((await send(`${ANTHROPIC}/v1/messages`, "POST", { "anthropic-beta": "mcp-client-2025-04-04" })).status).toBe(403);
    expect((await send("https://api.anthropic.com:8443/api/claude_cli/bootstrap", "GET")).status).toBe(403);
    expect(warned.mock.calls).toEqual([
      ["egress refused: POST api.anthropic.com/api/event_logging/v2/batch"],
      ["egress refused: POST api.anthropic.com/api/artifacts/mcp"],
      ["egress refused: POST api.anthropic.com/api/eval/sdk-AbC123xyz"],
      ["egress refused: GET api.anthropic.com/api/claude_code_penguin_mode/"],
      ["egress refused: GET api.anthropic.com/api/event_logging/v2/batch"],
      ["egress refused: POST api.anthropic.com/api/event_logging/v2/batch/"],
      ["egress refused: POST api.anthropic.com/api/artifacts/mcp/pre-publish/a1"],
      ["egress refused: POST api.anthropic.com/api/eval/sdk-AbC123xyz/x"],
      ["egress refused: POST api.anthropic.com/api/eval/sdk-"],
      ["egress refused: POST api.anthropic.com/api/eval-authed/sdk-AbC123xyz"],
      ["egress refused: GET api.anthropic.com/API/claude_cli/bootstrap"],
      ["egress refused: POST api.anthropic.com/api/claude_cli/bootstrap"],
      ["egress refused: GET api.anthropic.com/api/claude_code/organizations/metrics_enabled"],
      ["egress refused: POST api.anthropic.com/v1/messages"],
      ["egress refused: GET api.anthropic.com/api/claude_cli/bootstrap"],
    ]);
    expect(fetched).not.toHaveBeenCalled();
  } finally {
    fetched.mockRestore();
    warned.mockRestore();
  }
});

test("中継は、要求を出したコンテナの id で値を読む。どの id でも付ける値は同じ", async () => {
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("upstream")) as unknown as typeof fetch);
  const seen: EgressFrom[] = [];
  try {
    for (const container of ["main", "b1", null])
      await relay(req("https://api.github.com/user", { authorization: `token ${githubPlaceholder(null)}` }), { container }, async (f) => (seen.push(f), secrets()));
    expect(seen).toEqual([{ container: "main" }, { container: "b1" }, { container: null }]);
    expect(fetched.mock.calls.map(([r]) => (r as Request).headers.get("authorization"))).toEqual([`token ${GH_ANY}`, `token ${GH_ANY}`, `token ${GH_ANY}`]);
  } finally {
    fetched.mockRestore();
  }
});

test("入口は props の印とコンテナの id だけを読む。印の無いものは中継に回さず、形の合わない id は不明にする", () => {
  for (const props of [undefined, null, {}, { yonabeEgress: "1" }, { yonabeEgress: 2 }, { yonabeContainer: "main" }]) expect(egressFrom(props)).toBeNull();
  expect(egressFrom({ yonabeEgress: 1 })).toEqual({ container: null });
  for (const id of ["container:b1", "Main", "", "-a", "a".repeat(64), 1, null]) expect(egressFrom({ yonabeEgress: 1, yonabeContainer: id })).toEqual({ container: null });
  expect(egressFrom(egressProps("main"))).toEqual({ container: "main" });
  expect(egressFrom(egressProps("b1"))).toEqual({ container: "b1" });
  expect(egressFrom(egressProps(undefined))).toEqual({ container: null });
  expect(egressProps("b1")).toMatchObject({ yonabeEgress: 1 });
});

test("目印の無い要求は、知っている道でも断らずにそのまま送る", async () => {
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("upstream")) as unknown as typeof fetch);
  try {
    const r = await relay(req(`${ANTHROPIC}/api/event_logging/v2/batch`, { authorization: "Bearer sk-ant-oat01-users-own-login" }, { method: "POST", body: "{}" }), MAIN, async () => secrets());
    expect(await r.text()).toBe("upstream");
    expect((fetched.mock.calls[0][0] as Request).headers.get("authorization")).toBe("Bearer sk-ant-oat01-users-own-login");
  } finally {
    fetched.mockRestore();
  }
});

test("道の書き方を変えても、一覧に無い道へ値を付けて送らない", () => {
  const ALLOWED = ["/v1/messages", "/v1/messages/count_tokens", "/api/claude_code/settings", "/api/claude_code/policy_limits"];
  for (const path of [
    "/v1/messages/../mcp_servers",
    "/v1/messages/%2e%2e/mcp_servers",
    "/v1/messages/%2E%2E/mcp_servers",
    "/v1/messages/.%2e/mcp_servers",
    "/v1/messages/..%2fmcp_servers",
    "/v1/messages%2f..%2fmcp_servers",
    "/v1/messages%2F..%2Fmcp_servers",
    "/v1/messages\\..\\mcp_servers",
    "/v1/messages/%5c../mcp_servers",
    "/v1/messages;/../mcp_servers",
    "/v1/messages/batches/../../mcp_servers",
    "/v1/mcp_servers?x=/v1/messages",
    "/v1/mcp_servers#/v1/messages",
    "/v1/mcp_servers?/../messages",
    "/V1/MESSAGES",
    "/v1/Messages",
    "/v1/messages/",
    "/v1/messages//",
    "//v1/messages",
    "/v1//messages",
    "/v1/%6dessages",
    "/v1/messages%00",
    "/v1/messages%20",
    "/v1/messages.json",
    "/v1/messages;a=b",
    "/v1/messages/count_tokens/",
  ])
    for (const method of ["GET", "POST"]) expect([method, path, claude403(`${ANTHROPIC}${path}`, { method })]).toEqual([method, path, true]);
  // 畳むと一覧の道になる書き方は、畳んだ後の道へ送る。確かめた道と送る道が同じなので、ほかの道には届かない
  for (const path of ["/v1/mcp_servers/../messages", "/v1/mcp_servers/%2e%2e/messages", "/v1/./messages", "/v1/messages?x=/../mcp_servers", "/v1/messages?_method=GET&path=/v1/mcp_servers"]) {
    const r = out(authorize(req(`${ANTHROPIC}${path}`, placeholderHeaders, { method: "POST" }), secrets()));
    expect(ALLOWED).toContain(new URL(r.url).pathname);
  }
});

test("Messages API から MCP につなぐ機能を、預かった値では使わせない", () => {
  for (const beta of ["mcp-client-2025-11-20", "oauth-2025-04-20,mcp-client-2026-09-15", "MCP-Client-2025-04-04", "mcp-servers-2025-12-04", "claude-code-20250219, mcp-tunnels-2026-06-22"])
    expect(claude403(`${ANTHROPIC}/v1/messages?beta=true`, { method: "POST", body: "{}" }, { "anthropic-beta": beta })).toBe(true);
  const ok = out(authorize(req(`${ANTHROPIC}/v1/messages?beta=true`, { ...placeholderHeaders, "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,not-mcp-2025-01-01" }, { method: "POST", body: "{}" }), secrets()));
  expect(ok.headers.get("x-api-key")).toBe(API_KEY);
});

test("目印の無い要求と、コンテナの中で本人がログインした認証は、どの道でもそのまま通す", () => {
  for (const [method, path] of [
    ["HEAD", "/api/hello"],
    ["GET", "/api/web/domain_info?domain=example.com"],
    ["GET", "/api/directory/server-urls"],
  ] as const) {
    const r = out(authorize(req(`${ANTHROPIC}${path}`, {}, { method }), secrets()));
    expect([r.url, r.headers.get("authorization"), r.headers.get("x-api-key")]).toEqual([`${ANTHROPIC}${path}`, null, null]);
  }
  const own = { authorization: "Bearer sk-ant-oat01-users-own-login", "anthropic-beta": "mcp-client-2025-11-20" };
  for (const path of ["/v1/mcp_servers", "/api/oauth/profile", "/api/oauth/usage", "/v1/messages"])
    expect(out(authorize(req(`${ANTHROPIC}${path}`, own), secrets())).headers.get("authorization")).toBe(own.authorization);
});

test("許したホストの https だけを中継する。Host を偽った要求には付けない", () => {
  for (const url of ["https://evil.example/x", "http://github.com/a/b", "https://github.com:8443/a", "https://api.github.com.evil.example/user", "https://gist.github.com/x"]) {
    const r = authorize(req(url, { authorization: `token ${githubPlaceholder(null)}`, "x-api-key": CLAUDE_PLACEHOLDER["api-key"] }), secrets());
    expect(r).toBeInstanceOf(Response);
    expect((r as Response).status).toBe(403);
  }
  // GitHub のホストに Anthropic の目印を付けても、Anthropic の鍵は付かない（逆も）
  const cross = out(authorize(req("https://api.github.com/user", { "x-api-key": CLAUDE_PLACEHOLDER["api-key"] }), secrets()));
  expect(cross.headers.get("x-api-key")).toBe(CLAUDE_PLACEHOLDER["api-key"]);
  const cross2 = out(authorize(req("https://api.anthropic.com/v1/messages", { authorization: `token ${githubPlaceholder(null)}` }), secrets()));
  expect(cross2.headers.get("authorization")).toBe(`token ${githubPlaceholder(null)}`);
});

test("中継するホストは GitHub の3つと Anthropic だけ", () => {
  expect([...EGRESS_HOSTS].sort()).toEqual(["api.anthropic.com", "api.github.com", "github.com", "uploads.github.com"]);
});

// Void を上げたときに、beforeStart を包む作り（lib/egress-intercept.ts）が使えなくなっていないかを見る
test("Void の Sandbox のクラスは VoidPlatformSandbox を継承し、start の前に beforeStart を呼ぶ", () => {
  const dist = "node_modules/void/dist";
  const entry = readFileSync(`${dist}/index.mjs`, "utf8");
  expect(entry).toContain("import { VoidPlatformSandbox as __VoidSandbox");
  expect(entry).toContain("extends __VoidSandbox");
  const file = readdirSync(dist).find((f) => /^container-[0-9a-f]+\.mjs$/.test(f) && readFileSync(`${dist}/${f}`, "utf8").includes("async setup(epoch)"));
  expect(file).toBeDefined();
  const src = readFileSync(`${dist}/${file}`, "utf8");
  const setup = src.slice(src.indexOf("async setup(epoch)"));
  expect(setup.indexOf("await this.beforeStart()")).toBeGreaterThan(-1);
  expect(setup.indexOf("await this.beforeStart()")).toBeLessThan(setup.indexOf("this.container.start("));
  const sandbox = readFileSync(`${dist}/runtime/sandbox/index.mjs`, "utf8");
  expect(sandbox).toMatch(/var VoidPlatformSandbox = class extends SandboxContainer \{\s*async beforeStart\(\)/);
  // Sandbox の名前をコンテナの id として中継に渡すので、getSandbox が id を小文字にしてそのまま名前で引くことも見る
  const resolve = sandbox.slice(sandbox.indexOf("async function getSandbox("));
  expect(resolve).toContain("if (normalizeId) id = id.toLowerCase();");
  expect(resolve).toContain(".getByName(id);");
});

test("コンテナに GitHub のトークンと Claude の鍵の値を渡す道が無い", () => {
  const ws = readFileSync("durable-objects/workspace.ts", "utf8");
  const apply = ws.slice(ws.indexOf("private applyGitHub()"), ws.indexOf("private applyGitHub()") + 800);
  expect(apply).toContain("githubPlaceholder(t.owner)");
  expect(apply).not.toContain("unseal");
  const c = readFileSync("lib/container.ts", "utf8");
  expect(c).toContain('env: { ...claudeLaunchEnv(auth), ...(entrance ? {} : { YONABE_ENTRANCE: "0" }) }');
  expect(c).not.toContain("claudeEnv(");
});

test("repo と organization の設定を変える要求を、中継の前に断る", async () => {
  const refuse = async (url: string, method: string, body?: string, headers: Record<string, string> = {}) => (await settingsChange(new Request(url, { method, body, headers }))).refuse;
  for (const [url, method] of [
    ["https://api.github.com/repos/o/r", "PATCH"],
    ["https://api.github.com/repos/o/r/", "DELETE"],
    ["https://api.github.com/repos/o/r/branches/main/protection", "DELETE"],
    ["https://api.github.com/repos/o/r/branches/feature/x/protection/enforce_admins", "DELETE"],
    ["https://api.github.com/repos/o/r/rulesets/1", "PUT"],
    ["https://api.github.com/repos/o/r/hooks", "POST"],
    ["https://api.github.com/repos/o/r/%68ooks", "POST"],
    ["https://api.github.com/repos/o/r/Collaborators/u", "PUT"],
    ["https://api.github.com/repos/o/r/actions/secrets/X", "PUT"],
    ["https://api.github.com//repos/o/r/keys", "POST"],
    ["https://api.github.com/orgs/o/repos", "POST"],
    ["https://api.github.com/user/keys", "POST"],
    ["https://api.github.com/repositories/123/branches/main/protection", "DELETE"],
    ["https://api.github.com/repositories/123", "PATCH"],
    ["https://api.github.com/repositories/123/rulesets/1", "DELETE"],
    ["https://api.github.com/organizations/9/members/u", "PUT"],
    ["https://api.github.com/teams/1/repos/o/r", "PUT"],
  ] as const)
    expect(await refuse(url, method)).toBe(true);
  for (const [url, method] of [
    ["https://api.github.com/repos/o/r", "GET"],
    ["https://api.github.com/repos/o/r/branches/main/protection", "GET"],
    ["https://api.github.com/repos/o/r/pulls", "POST"],
    ["https://api.github.com/repos/o/r/issues/1/comments", "POST"],
    ["https://api.github.com/repositories/123/pulls", "POST"],
    ["https://github.com/o/r.git/git-receive-pack", "POST"],
  ] as const)
    expect(await refuse(url, method, method === "GET" ? undefined : "{}")).toBe(false);
  const gql = (query: string) => JSON.stringify({ query });
  expect(await refuse("https://api.github.com/graphql", "POST", gql("mutation { deleteBranchProtectionRule(input:{branchProtectionRuleId:\"x\"}) { clientMutationId } }"))).toBe(true);
  expect(await refuse("https://api.github.com/graphql", "POST", '{"query":"mutation { \\u0075pdateRepository(input:{}) { clientMutationId } }"}')).toBe(true);
  expect(await refuse("https://api.github.com/graphql", "POST", "not json")).toBe(true);
  expect(await refuse("https://api.github.com/graphql", "POST", gql("x"), { "content-encoding": "gzip" })).toBe(true);
  expect(await refuse("https://api.github.com/graphql", "POST", gql("mutation { createPullRequest(input:{}) { pullRequest { url } } }"))).toBe(false);
  expect(await refuse("https://api.github.com/graphql", "POST", gql("query { viewer { login } }"))).toBe(false);
});
