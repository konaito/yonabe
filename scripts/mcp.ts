// /api/mcp を外から確かめる台本。本番でも手元（vite）でも使う。仕組みは docs/06-mcp.md
//
//   bun scripts/mcp.ts discover              認証なしの 401 から、認可サーバの情報と、登録（DCR）の口までたどる。何も登録しない
//   bun scripts/mcp.ts oauth                 クライアントを登録し、開く URL を出してログインを待ち、トークンを MCP_OAUTH_FILE に書く
//   bun scripts/mcp.ts revoke                MCP_OAUTH_FILE のトークンを取り消す。確かめた後の片付けに使う
//   bun scripts/mcp.ts tools                 道具の名前の一覧
//   bun scripts/mcp.ts call <道具> [JSON]    道具を1回呼び、結果の JSON を出す。isError なら終了コード1
//   bun scripts/mcp.ts raw                   tools/list を送り、HTTP の番号だけを出す。断られ方を見るときに使う
//
// 開く先は action.config.json から決まる。手元を見るときだけ MCP_URL で上書きする（例 http://localhost:5291）。値はファイルから読み、出力に出さない
//   RUNS_TOKEN_FILE    ヘッダ方式の API トークン（yon_…）を1行で書いたファイル
//   MCP_ACCESS_FILE    ヘッダ方式で本番だけ。/api/mcp の Access アプリに入れたサービストークン {"client_id","client_secret"}
//   MCP_OAUTH_FILE     OAuth 方式。oauth が書き、ほかの命令が読む。RUNS_TOKEN_FILE があればそちらを使う
import { readFileSync, writeFileSync } from "node:fs";
import { hostOf } from "../lib/settings";
import { readSettings } from "./install-lib";

function die(m: string): never {
  console.error(`FAIL: ${m}`);
  return process.exit(1) as never;
}
const settings = process.env.MCP_URL ? null : readSettings();
const origin = process.env.MCP_URL ?? (settings && hostOf(settings) ? `https://${hostOf(settings)}` : die("action.config.json が無い"));
const url = `${origin}/api/mcp`;
const json = { "content-type": "application/json", accept: "application/json, text/event-stream" };

function credentials(): Record<string, string> {
  const { RUNS_TOKEN_FILE: token, MCP_ACCESS_FILE: access, MCP_OAUTH_FILE: oauth } = process.env;
  if (token || access) {
    const a = access ? (JSON.parse(readFileSync(access, "utf8")) as { client_id: string; client_secret: string }) : null;
    return { ...(token ? { authorization: `Bearer ${readFileSync(token, "utf8").trim()}` } : {}), ...(a ? { "cf-access-client-id": a.client_id, "cf-access-client-secret": a.client_secret } : {}) };
  }
  return oauth ? { authorization: `Bearer ${(JSON.parse(readFileSync(oauth, "utf8")) as { access_token: string }).access_token}` } : {};
}
const post = (method: string, params: object, headers: Record<string, string>) =>
  fetch(url, { method: "POST", redirect: "manual", headers: { ...json, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
async function rpc(method: string, params: object = {}) {
  const res = await post(method, params, credentials());
  const text = await res.text();
  if (res.status !== 200) die(`HTTP ${res.status} ${text.slice(0, 300)}`);
  const m = JSON.parse(res.headers.get("content-type")?.includes("event-stream") ? (/^data: (.+)$/m.exec(text)?.[1] ?? "null") : text) as { result?: any; error?: unknown };
  return m?.result ?? die(JSON.stringify(m?.error));
}

type Server = { issuer: string; authorization_endpoint: string; token_endpoint: string; registration_endpoint?: string; revocation_endpoint: string; code_challenge_methods_supported?: string[] };
async function discover(): Promise<{ resource: string; server: Server }> {
  const first = await post("tools/list", {}, {});
  const challenge = first.headers.get("www-authenticate") ?? "";
  const metadata = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  if (first.status !== 401 || !metadata) return die(`認証なしで ${first.status}、www-authenticate: ${challenge || "なし"}`);
  console.log(`401  resource_metadata=${metadata}`);
  const resource = (await (await fetch(metadata, { redirect: "manual" })).json()) as { resource: string; authorization_servers: string[] };
  if (resource.resource !== url) die(`resource が ${resource.resource}`);
  console.log(`200  resource=${resource.resource} authorization_servers=${resource.authorization_servers.join(",")}`);
  const server = (await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Server;
  if (!server.registration_endpoint || !server.code_challenge_methods_supported?.includes("S256")) die("登録の口か PKCE（S256）が無い");
  console.log(`200  issuer=${server.issuer}\n     registration=${server.registration_endpoint}\n     PKCE=${server.code_challenge_methods_supported}`);
  return { resource: resource.resource, server };
}

const b64url = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as Uint8Array).toString("base64url");
async function oauth() {
  const file = process.env.MCP_OAUTH_FILE ?? die("MCP_OAUTH_FILE に、トークンを書くファイルを渡す");
  const { resource, server } = await discover();
  const state = crypto.randomUUID();
  const got = Promise.withResolvers<string>();
  const listen = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const q = new URL(req.url).searchParams;
      if (q.get("state") !== state) return new Response("state が違う", { status: 400 });
      if (q.get("code")) got.resolve(q.get("code")!);
      else got.reject(new Error(q.get("error_description") ?? q.get("error") ?? "code が無い"));
      return new Response("ok. このタブは閉じてよい");
    },
  });
  const redirect_uri = `http://127.0.0.1:${listen.port}/callback`;
  const reg = await fetch(server.registration_endpoint!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "action-check", redirect_uris: [redirect_uri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const client = (await reg.json()) as { client_id?: string };
  if (!reg.ok || !client.client_id) return die(`登録が ${reg.status}: ${JSON.stringify(client).slice(0, 300)}`);
  console.log(`${reg.status}  クライアントを登録した`);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const to = new URL(server.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri, state, code_challenge: challenge, code_challenge_method: "S256", resource })) to.searchParams.set(k, v);
  console.log(`OPEN ${to}`);
  const code = await Promise.race([got.promise, Bun.sleep(300_000).then(() => die("5分待ってもログインが終わらない"))]);
  const res = await fetch(server.token_endpoint, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri, client_id: client.client_id, code_verifier: verifier, resource }) });
  const token = (await res.json()) as { access_token?: string; expires_in?: number; refresh_token?: string };
  if (!token.access_token) return die(`トークンの交換が ${res.status}`);
  writeFileSync(file, JSON.stringify({ ...token, client_id: client.client_id, revocation_endpoint: server.revocation_endpoint }), { mode: 0o600 });
  console.log(`${res.status}  トークンを受け取った（expires_in=${token.expires_in}、refresh_token=${token.refresh_token ? "あり" : "なし"}）`);
  await listen.stop(true);
}

async function revoke() {
  const t = JSON.parse(readFileSync(process.env.MCP_OAUTH_FILE ?? die("MCP_OAUTH_FILE に、oauth が書いたファイルを渡す"), "utf8")) as { refresh_token: string; client_id: string; revocation_endpoint: string };
  const res = await fetch(t.revocation_endpoint, { method: "POST", body: new URLSearchParams({ token: t.refresh_token, token_type_hint: "refresh_token", client_id: t.client_id }) });
  if (!res.ok) die(`取り消しが ${res.status}`);
  console.log(`${res.status}  取り消した`);
}

const [command, name, args] = process.argv.slice(2);
if (command === "discover") await discover();
else if (command === "oauth") await oauth();
else if (command === "revoke") await revoke();
else if (command === "raw") console.log((await post("tools/list", {}, credentials())).status);
else if (command === "tools") for (const t of (await rpc("tools/list")).tools) console.log(t.name);
else if (command === "call" && name) {
  const r = await rpc("tools/call", { name, arguments: JSON.parse(args ?? "{}") });
  console.log(r.structuredContent ? JSON.stringify(r.structuredContent) : r.content[0].text);
  if (r.isError) process.exit(1);
} else die("使い方は、このファイルの先頭にある");
process.exit(0);
