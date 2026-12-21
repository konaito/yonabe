import { beforeAll, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, UnsecuredJWT, type JWTVerifyGetKey } from "jose";
import { isMcpPath, isRunsPath, refuse, type AccessEnv } from "../lib/access";
import { crossOrigin } from "../lib/proxy";
import gate from "../middleware/01.access";

const TEAM = "https://example.cloudflareaccess.com";
const AUD = "0".repeat(64);
const env: AccessEnv = { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD };
let key: CryptoKey, other: CryptoKey, keys: JWTVerifyGetKey;
beforeAll(async () => {
  const a = await generateKeyPair("RS256");
  key = a.privateKey;
  other = (await generateKeyPair("RS256")).privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(a.publicKey)), kid: "k", alg: "RS256" }] });
});
const sign = (claims: Record<string, unknown> = { email: "me@example.com" }, o: { iss?: string; aud?: string; exp?: string | null; by?: CryptoKey } = {}) => {
  const t = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(o.iss ?? TEAM).setAudience(o.aud ?? AUD);
  if (o.exp !== null) t.setExpirationTime(o.exp ?? "5m");
  return t.sign(o.by ?? key);
};
const req = (token?: string, path = "/", host = "yonabe.example.com") => new Request(`https://${host}${path}`, token ? { headers: { "cf-access-jwt-assertion": token } } : {});
const status = async (r: Request, e: AccessEnv = env) => (await refuse(r, e, keys))?.status ?? 200;

test("正しい JWT の人だけを通す", async () => {
  expect(await status(req(await sign()))).toBe(200);
  expect(await status(req())).toBe(401);
});
test("署名、発行元、宛先、期限、方式のどれかが違えば断る", async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  const bad = [
    "a.b.c",
    await sign(undefined, { by: other }),
    await sign(undefined, { iss: "https://evil.cloudflareaccess.com" }),
    await sign(undefined, { aud: "1".repeat(64) }),
    await sign(undefined, { exp: null }),
    await sign({ email: "me@example.com", exp: past }, { exp: null }),
    new UnsecuredJWT({ email: "me@example.com" }).setIssuer(TEAM).setAudience(AUD).setExpirationTime("5m").encode(),
  ];
  for (const t of bad) expect(await status(req(t))).toBe(403);
});
test("Access の値が無いか、形がおかしければ、正しい JWT でも断る", async () => {
  const t = await sign();
  for (const e of [{}, { ...env, CF_ACCESS_AUD: "" }, { ...env, CF_ACCESS_TEAM_DOMAIN: "" }, { ...env, CF_ACCESS_TEAM_DOMAIN: "https://evil.example" }, { ...env, CF_ACCESS_AUD: "x" }])
    expect(await status(req(t), e)).toBe(403);
});
test("サービストークンは /__void/ にだけ通す", async () => {
  const t = await sign({ common_name: "id.access" });
  expect(await status(req(t, "/__void/ready"))).toBe(200);
  for (const p of ["/", "/yonabe", "/yonabe/api/start", "/ws", "/__voidx"]) expect(await status(req(t, p))).toBe(403);
});
const RUNS_AUD = "2".repeat(64);
const runsEnv: AccessEnv = { ...env, CF_ACCESS_RUNS_AUD: RUNS_AUD };
test("/api/runs の Access アプリのサービストークンは /api/runs にだけ通す", async () => {
  const t = await sign({ common_name: "runs.access" }, { aud: RUNS_AUD });
  for (const p of ["/api/runs", "/api/runs/r_1", "/api/runs/r_1/cancel"]) expect(await status(req(t, p), runsEnv)).toBe(200);
  for (const p of ["/", "/yonabe", "/yonabe/api/status", "/api/runsx", "/api/runs/../yonabe", "/__void/ready", "/ws", "/api/projects"]) expect(await status(req(t, p), runsEnv)).toBe(403);
  // runsAud を設定していなければ、その AUD の JWT はどこにも通らない
  expect(await status(req(t, "/api/runs"))).toBe(403);
});
test("/api/runs の Access アプリの JWT は、email があっても /api/runs の外に通さない", async () => {
  const t = await sign({ email: "me@example.com" }, { aud: RUNS_AUD });
  expect(await status(req(t, "/api/runs"), runsEnv)).toBe(200);
  expect(await status(req(t, "/yonabe"), runsEnv)).toBe(403);
});
test("画面の Access アプリのサービストークンは /api/runs にも通さない", async () => {
  const t = await sign({ common_name: "id.access" });
  expect(await status(req(t, "/api/runs"), runsEnv)).toBe(403);
  expect(await status(req(await sign(), "/api/runs"), runsEnv)).toBe(200);
});
test("コンテナの設定（/yonabe/api/settings）は、画面に人がログインしたときだけ届く", async () => {
  const path = "/yonabe/api/settings";
  expect(await status(req(await sign(), path), runsEnv)).toBe(200);
  // 画面の Access アプリのサービストークン、/api/runs の Access アプリの JWT（人もサービストークンも）
  expect(await status(req(await sign({ common_name: "id.access" }), path), runsEnv)).toBe(403);
  expect(await status(req(await sign({ common_name: "runs.access" }, { aud: RUNS_AUD }), path), runsEnv)).toBe(403);
  expect(await status(req(await sign({ email: "me@example.com" }, { aud: RUNS_AUD }), path), runsEnv)).toBe(403);
  // /api/mcp の Access アプリの JWT（人のログインか OAuth）も届かない
  const MCP_AUD = "3".repeat(64);
  const mcpEnv: AccessEnv = { ...runsEnv, CF_ACCESS_MCP_AUD: MCP_AUD };
  expect(await status(req(await sign(), path), mcpEnv)).toBe(200);
  expect(await status(req(await sign({ email: "me@example.com" }, { aud: MCP_AUD }), path), mcpEnv)).toBe(403);
  // API トークンだけでは届かない
  const bearer = new Request(`https://yonabe.example.com${path}`, { method: "PUT", headers: { authorization: "Bearer yon_abc" } });
  expect(await status(bearer, runsEnv)).toBe(401);
});
test("外部の MCP のログインを始める道と戻り先は、画面に人がログインしたときだけ届く", async () => {
  const MCP_AUD = "3".repeat(64);
  const mcpEnv: AccessEnv = { ...runsEnv, CF_ACCESS_MCP_AUD: MCP_AUD };
  for (const path of ["/yonabe/api/mcp/connect", "/yonabe/oauth/callback?code=c&state=s"]) {
    expect(await status(req(await sign(), path), mcpEnv)).toBe(200);
    expect(await status(req(undefined, path), mcpEnv)).toBe(401);
    for (const t of [
      await sign({ common_name: "id.access" }),
      await sign({ common_name: "runs.access" }, { aud: RUNS_AUD }),
      await sign({ email: "me@example.com" }, { aud: RUNS_AUD }),
      await sign({ email: "me@example.com" }, { aud: MCP_AUD }),
    ])
      expect(await status(req(t, path), mcpEnv)).toBe(403);
  }
});
test("サービスの画面から戻る移動は受け、別のサイトからログインを始める要求は断る", () => {
  const back = new Request("https://yonabe.example.com/yonabe/oauth/callback?code=c&state=s", { headers: { "sec-fetch-site": "cross-site", referer: "https://mcp.example.com/" } });
  expect(crossOrigin(back)).toBe(false);
  const start = (headers: Record<string, string>) => crossOrigin(new Request("https://yonabe.example.com/yonabe/api/mcp/connect", { method: "POST", headers }));
  expect(start({ origin: "https://yonabe.example.com" })).toBe(false);
  for (const h of [{}, { origin: "https://evil.example" }, { origin: "null" }] as Record<string, string>[]) expect(start(h)).toBe(true);
});
test("会話のコンテナを起こす道と状態を読む道は、画面に人がログインしたときだけ届き、別のサイトからの POST は断る", async () => {
  const id = [8, 4, 4, 4, 12].map((n) => "a".repeat(n)).join("-");
  const paths = [`/yonabe/api/environments/${id}`, `/yonabe/api/environments/${id}/start`];
  for (const path of paths) {
    expect([isRunsPath(path), isMcpPath(path)]).toEqual([false, false]);
    expect(await status(req(await sign(), path), runsEnv)).toBe(200);
    expect(await status(req(undefined, path), runsEnv)).toBe(401);
    for (const t of [await sign({ common_name: "id.access" }), await sign({ common_name: "runs.access" }, { aud: RUNS_AUD }), await sign({ email: "me@example.com" }, { aud: RUNS_AUD })])
      expect(await status(req(t, path), runsEnv)).toBe(403);
  }
  const start = (headers: Record<string, string>) => crossOrigin(new Request(`https://yonabe.example.com${paths[1]}`, { method: "POST", headers }));
  expect(start({ origin: "https://yonabe.example.com" })).toBe(false);
  for (const h of [{}, { origin: "https://evil.example" }, { origin: "null" }] as Record<string, string>[]) expect(start(h)).toBe(true);
});
test("会話の写しを返す道は、画面に人がログインしたときだけ届く", async () => {
  for (const path of ["/guest?share=x", "/api/guest/session?share=x", "/api/guest/stream?share=x", "/api/guest/item?share=x&item=y", "/api/guest/command-output?share=x&item=y"]) {
    expect([isRunsPath(path), isMcpPath(path)]).toEqual([false, false]);
    expect(await status(req(await sign(), path), runsEnv)).toBe(200);
    expect(await status(req(undefined, path), runsEnv)).toBe(401);
    for (const t of [await sign({ common_name: "id.access" }), await sign({ common_name: "runs.access" }, { aud: RUNS_AUD }), await sign({ email: "me@example.com" }, { aud: RUNS_AUD })])
      expect(await status(req(t, path), runsEnv)).toBe(403);
  }
});
test("DEV_NO_AUTH は localhost だけで効く", async () => {
  expect(await status(req(undefined, "/", "localhost"), { DEV_NO_AUTH: "1" })).toBe(200);
  for (const h of ["yonabe.example.com", "localhost.example.com"]) expect(await status(req(undefined, "/", h), { ...env, DEV_NO_AUTH: "1" })).toBe(401);
});
test("断るときは、後ろの処理（中継、起動、画面）を1度も呼ばない", async () => {
  let passed = 0;
  const run = async (r: Request, e: AccessEnv) => {
    const c = { req: { raw: r, url: r.url }, env: e, text: (t: string, s: number) => new Response(t, { status: s }) };
    return (await (gate as unknown as (c: unknown, n: () => Promise<void>) => Promise<Response>)(c, async () => void passed++)).status;
  };
  const ws = { upgrade: "websocket", origin: "https://yonabe.example.com" };
  for (const e of [{}, env]) {
    for (const p of ["/", "/yonabe", "/yonabe/api/status", "/ws", "/guest?share=x", "/api/guest/stream?share=x", "/__void/ready"]) expect([401, 403]).toContain(await run(req(undefined, p), e));
    expect([401, 403]).toContain(await run(new Request("https://yonabe.example.com/ws", { headers: ws }), e));
    expect([401, 403]).toContain(await run(new Request("https://yonabe.example.com/yonabe/api/start", { method: "POST", headers: { origin: ws.origin } }), e));
  }
  expect(await run(req("a.b.c"), env).catch(() => 403)).toBe(403);
  expect(passed).toBe(0);
});
