// OAuth でログインする MCP のサーバの偽物。認可サーバと MCP のサーバを1つの origin で兼ねる。
// test/mcp-sign-in.test.ts は fetch を直に呼び、scripts/mcp-oauth-check.sh は手元の https で動かす。
//
//   bun scripts/fake-oauth.ts <port> <証明書> <鍵>      https://mcp.127.0.0.1.nip.io:<port>/mcp（名前は 127.0.0.1 を指す）
//
// Notion に合わせた所: refresh token は使うたびに替わり、前のものを使うとログインごと消える。取り消しの口は /token と同じ。
// 応答に iss を付ける。GET /control で様子を読み、POST /control で期限や失敗を変える

type Grant = { client: string; scope: string; resource: string; refresh: string; used: Set<string>; access: Set<string>; dead: boolean };
type Code = { client: string; redirect: string; challenge: string; scope: string; resource: string };
export type Call = { at: string; form: Record<string, string>; authorization: string | null };

const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const id = (head: string) => `${head}-${b64url(crypto.getRandomValues(new Uint8Array(24)))}`;
const s256 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))));

export const FAKE_TOOLS = [
  { name: "fake-search", description: "Search pages", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "fake-fetch", description: "Read a page", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "fake-create-page", description: "Create a page", inputSchema: { type: "object" } },
];

export class FakeOAuth {
  clients = new Map<string, Record<string, any>>();
  grants: Grant[] = [];
  codes = new Map<string, Code>();
  calls: Call[] = [];
  revoked: string[] = [];
  toolCalls: string[] = [];
  tools: typeof FAKE_TOOLS = FAKE_TOOLS;
  life: number | null = 3600;
  issueRefresh = true;
  refuseFresh = false;
  failRefresh: { status: number; body: string } | null = null;
  failRevoke = false;
  methods: string[] = ["client_secret_basic", "client_secret_post", "none"];
  metadata: Record<string, unknown> = {};
  resourceMetadata: Record<string, unknown> = {};
  beforeToken: () => Promise<void> = async () => {};

  constructor(readonly origin: string) {}
  get mcp() {
    return `${this.origin}/mcp`;
  }
  tokenCalls(grantType: string) {
    return this.calls.filter((c) => c.form.grant_type === grantType);
  }
  expireAccess() {
    for (const g of this.grants) g.access.clear();
  }

  fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return Response.json({ resource: this.mcp, authorization_servers: [this.origin], scopes_supported: ["default"], ...this.resourceMetadata });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer: this.origin,
          authorization_endpoint: `${this.origin}/authorize`,
          token_endpoint: `${this.origin}/token`,
          registration_endpoint: `${this.origin}/register`,
          revocation_endpoint: `${this.origin}/token`,
          scopes_supported: ["default", "admin:manage"],
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: this.methods,
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
          ...this.metadata,
        });
      case "/register":
        return this.register(await req.json());
      case "/authorize":
        return req.method === "POST" ? this.decide(url, (await req.formData()).get("answer") === "allow") : this.consent(url);
      case "/token":
        return this.token(req);
      case "/mcp":
        return this.serve(req);
      case "/control":
        return this.control(req);
    }
    return new Response("not found", { status: 404 });
  };

  private register(m: Record<string, any>): Response {
    const client = { ...m, client_id: id("client"), ...(m.token_endpoint_auth_method === "none" ? {} : { client_secret: id("secret"), client_secret_expires_at: 0 }) };
    this.clients.set(client.client_id, client);
    return Response.json(client, { status: 201 });
  }

  private consent(url: URL): Response {
    const html = `<!doctype html><meta charset="utf-8"><title>Fake service</title><h1>Fake service</h1><p>Yonabe wants to read your pages.</p><form method="post"><button id="allow" name="answer" value="allow">Allow</button> <button id="deny" name="answer" value="deny">Deny</button></form>`;
    return this.clients.has(url.searchParams.get("client_id") ?? "") ? new Response(html, { headers: { "content-type": "text/html" } }) : new Response("unknown client", { status: 400 });
  }

  decide(url: URL, allow: boolean): Response {
    const q = url.searchParams;
    const client = this.clients.get(q.get("client_id") ?? "");
    const redirect = q.get("redirect_uri") ?? "";
    if (!client?.redirect_uris.includes(redirect) || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256") return new Response("bad request", { status: 400 });
    const back = new URL(redirect);
    back.searchParams.set("state", q.get("state") ?? "");
    back.searchParams.set("iss", this.origin);
    if (allow) {
      const code = id("code");
      this.codes.set(code, { client: client.client_id, redirect, challenge: q.get("code_challenge") ?? "", scope: q.get("scope") ?? "", resource: q.get("resource") ?? "" });
      back.searchParams.set("code", code);
    } else back.searchParams.set("error", "access_denied");
    return new Response(null, { status: 302, headers: { location: back.href } });
  }

  private async token(req: Request): Promise<Response> {
    const form = Object.fromEntries(new URLSearchParams(await req.text()));
    const authorization = req.headers.get("authorization");
    this.calls.push({ at: "/token", form, authorization });
    const basic = authorization?.startsWith("Basic ") ? atob(authorization.slice(6)).split(":") : null;
    const client = this.clients.get(basic?.[0] ?? form.client_id ?? "");
    const error = (code: string, status = 400) => Response.json({ error: code, error_description: `about ${form.refresh_token ?? form.code ?? ""}` }, { status });
    if (!client || (client.client_secret && client.client_secret !== (basic?.[1] ?? form.client_secret))) return error("invalid_client", 401);
    if (!form.grant_type && form.token) {
      if (this.failRevoke) return new Response("no", { status: 500 });
      this.revoked.push(form.token);
      for (const g of this.grants) if (g.refresh === form.token || g.access.has(form.token)) this.kill(g);
      return new Response(null, { status: 200 });
    }
    if (form.resource !== this.mcp) return error("invalid_target");
    if (form.grant_type === "authorization_code") {
      const c = this.codes.get(form.code);
      this.codes.delete(form.code);
      if (!c || c.client !== client.client_id || c.redirect !== form.redirect_uri || c.resource !== form.resource || c.challenge !== (await s256(form.code_verifier ?? ""))) return error("invalid_grant");
      const g: Grant = { client: client.client_id, scope: c.scope, resource: c.resource, refresh: "", used: new Set(), access: new Set(), dead: false };
      this.grants.push(g);
      return this.issue(g);
    }
    if (form.grant_type === "refresh_token") {
      const reused = this.grants.find((g) => g.used.has(form.refresh_token));
      if (reused) this.kill(reused);
      const g = this.grants.find((x) => !x.dead && x.refresh === form.refresh_token && x.client === client.client_id);
      await this.beforeToken();
      if (this.failRefresh) return new Response(this.failRefresh.body, { status: this.failRefresh.status, headers: { "content-type": "application/json" } });
      if (!g) return error("invalid_grant");
      g.used.add(g.refresh);
      return this.issue(g);
    }
    return error("unsupported_grant_type");
  }
  private kill(g: Grant) {
    g.dead = true;
    g.access.clear();
  }
  private issue(g: Grant): Response {
    const access = id("access");
    g.refresh = id("refresh");
    if (!this.refuseFresh || g.used.size === 0) g.access.add(access);
    return Response.json({ access_token: access, token_type: "bearer", ...(this.life === null ? {} : { expires_in: this.life }), ...(this.issueRefresh ? { refresh_token: g.refresh } : {}), scope: g.scope });
  }

  private async serve(req: Request): Promise<Response> {
    if (req.method === "GET") return new Response(null, { status: 405 });
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!this.grants.some((g) => g.access.has(token)))
      return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="OAuth", resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp", scope="default"` } });
    if (req.method === "DELETE") return new Response(null, { status: 200 });
    const m = (await req.json()) as { id?: number; method: string; params?: Record<string, any> };
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: m.id, result });
    if (m.id === undefined) return new Response(null, { status: 202 });
    if (m.method === "initialize") return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (m.method === "tools/list") return reply({ tools: this.tools });
    if (m.method === "tools/call") {
      this.toolCalls.push(m.params?.name);
      return reply({ content: [{ type: "text", text: `found by ${m.params?.name}` }] });
    }
    return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }

  private async control(req: Request): Promise<Response> {
    if (req.method === "POST") {
      const p = (await req.json()) as { expireAccess?: boolean; endGrants?: boolean; life?: number; failRevoke?: boolean };
      if (p.expireAccess) this.expireAccess();
      if (p.endGrants) for (const g of this.grants) this.kill(g);
      if (p.life !== undefined) this.life = p.life;
      if (p.failRevoke !== undefined) this.failRevoke = p.failRevoke;
    }
    return Response.json({
      clients: this.clients.size,
      grants: this.grants.map((g) => ({ dead: g.dead, renewed: g.used.size })),
      exchanges: this.tokenCalls("authorization_code").length,
      refreshes: this.tokenCalls("refresh_token").length,
      revoked: this.revoked.length,
      toolCalls: this.toolCalls,
      ...(new URL(req.url).searchParams.has("values") ? { values: this.grants.flatMap((g) => [g.refresh, ...g.used, ...g.access]) } : {}),
    });
  }
}

if (import.meta.main) {
  const [port, cert, key] = process.argv.slice(2);
  const fake = new FakeOAuth(`https://mcp.127.0.0.1.nip.io:${port}`);
  Bun.serve({ hostname: "127.0.0.1", port: Number(port), tls: { cert: Bun.file(cert), key: Bun.file(key) }, fetch: (r) => fake.fetch(r) });
  console.log(fake.mcp);
}
