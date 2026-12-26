// 外部の MCP の登録と、呼び出しの記録。Workspace の Durable Object が1つだけ持つ。
// 登録は1件1キー（mcpServer:<名前>）、記録は mcpCalls に新しい順で KEEP_CALLS 件。alarm は使わない
import { open, seal } from "./crypto";
import type { EgressFrom } from "./egress";
import { discoverTools } from "./mcp-discover";
import type { GatewayStore } from "./mcp-gateway";
import { CALLS_PER_MINUTE, KEEP_CALLS, MAX_SERVERS, mergeTools, publicServer, refuseMcp, runsFor, type ActiveRun, type McpCall, type McpGrant, type McpServer, type McpTool, type OAuthServer, type PublicServer, type TokenServer } from "./mcp-servers";
import { EXTERNAL_MCP_CLOSED, isSettingsUnit } from "./settings-chat";
import { McpSignIn, serverKey as keyOf, type Callback } from "./mcp-sign-in";
import { msg, type Msg } from "./messages";

type Kv = Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">;
type Found = Pick<McpTool, "name" | "readOnly">[];
type Saved = { ok: true; added: boolean; server: PublicServer } | { ok: false; error: Msg };

export class McpRegistry implements GatewayStore {
  /** Durable Object が入れ替わると数え直す */
  private minute = { at: 0, calls: 0 };
  private readonly signIn: McpSignIn;

  constructor(
    private readonly kv: Kv,
    private readonly secret: string,
    private readonly activeRuns: () => Promise<ActiveRun[]>,
    private readonly background: (p: Promise<unknown>) => void = () => {},
    // workerd の fetch は、オブジェクトの method として呼ぶと Illegal invocation になる
    private readonly send: typeof fetch = ((input: RequestInfo, init?: RequestInit) => fetch(input, init)) as typeof fetch,
  ) {
    this.signIn = new McpSignIn(kv, secret, send);
  }

  private async servers(): Promise<McpServer[]> {
    return [...(await this.kv.list<McpServer>({ prefix: keyOf("") })).values()];
  }
  private async calls(): Promise<McpCall[]> {
    return (await this.kv.get<McpCall[]>("mcpCalls")) ?? [];
  }

  async names(): Promise<string[]> {
    return (await this.servers()).map((s) => s.name);
  }
  async view(): Promise<{ servers: PublicServer[]; calls: McpCall[] }> {
    return { servers: (await this.servers()).map(publicServer), calls: await this.calls() };
  }

  /** 登録するか、同じ名前のトークンと道具の一覧を入れ直す。tools は上流から読んだもの。added は、名前が増えたか */
  async set(s: { name: string; url: string; token: string; tools: Found }): Promise<Saved> {
    return this.save(s, { auth: "token", box: await seal(s.token, this.secret, "mcp-server") });
  }

  private async save(s: { name: string; url: string; tools: Found }, credential: Pick<TokenServer, "auth" | "box"> | Pick<OAuthServer, "auth" | "box" | "signIn">): Promise<Saved> {
    const all = await this.servers();
    const prev = all.find((x) => x.name === s.name);
    if (!prev && all.length >= MAX_SERVERS) return { ok: false, error: msg("mcp_server_limit", { max: MAX_SERVERS }) };
    const same = prev?.url === s.url ? prev : null;
    const next: McpServer = { name: s.name, url: s.url, savedAt: Date.now(), runs: same?.runs ?? false, tools: mergeTools(s.tools, same?.tools ?? null), ...credential };
    await this.kv.put(keyOf(s.name), next);
    if (prev?.auth === "oauth") this.background(this.dropReplaced(prev, next));
    return { ok: true, added: !prev, server: publicServer(next) };
  }

  /** 同じ client の前のログインを取り消すと、新しいログインまで取り消すサービスがある（Google）。そのときは残す */
  private async dropReplaced(prev: OAuthServer, next: McpServer): Promise<void> {
    if (next.auth === "oauth" && (await this.signIn.clientId(prev)) === (await this.signIn.clientId(next))) return;
    await this.signIn.forget(prev);
  }

  private get(name: string): Promise<McpServer | undefined> {
    return this.kv.get<McpServer>(keyOf(name));
  }

  /** clientFrom は、貼ったクライアントを写す元のサーバの名前 */
  async connect({ clientFrom, ...p }: Parameters<McpSignIn["start"]>[0] & { clientFrom?: string | null }) {
    const prev = (await this.get(p.name)) ?? null;
    if (!prev && (await this.servers()).length >= MAX_SERVERS) return { ok: false as const, error: msg("mcp_server_limit", { max: MAX_SERVERS }) };
    return this.signIn.start(p, prev, clientFrom ? ((await this.get(clientFrom)) ?? null) : null);
  }

  async finishConnect(c: Callback): Promise<Saved> {
    const r = await this.signIn.finish(c);
    if (!r.ok) return r;
    const found = await discoverTools(r.url, r.tokens.access, this.send);
    const saved: Saved = found.ok ? await this.save({ name: r.name, url: r.url, tools: found.tools }, await this.signIn.record(r)) : found;
    if (!saved.ok) {
      const prev = await this.get(r.name);
      if (prev?.auth !== "oauth" || (await this.signIn.clientId(prev)) !== r.client.id) this.background(this.signIn.cancel(r.target, r.client, r.tokens));
    }
    return saved;
  }

  /** 許す道具と、API の run に許すか。中継が要求ごとに読むので、すぐに効く */
  async update(name: string, p: { tools?: string[]; runs?: boolean }): Promise<{ ok: true; server: PublicServer } | { ok: false; status: 400 | 404; error: Msg }> {
    const s = await this.get(name);
    if (!s) return { ok: false, status: 404, error: msg("mcp_server_not_found") };
    const allow = p.tools ? new Set(p.tools) : null;
    if (allow && [...allow].some((t) => !s.tools.some((x) => x.name === t))) return { ok: false, status: 400, error: msg("mcp_server_tools_invalid") };
    const next: McpServer = { ...s, runs: p.runs ?? s.runs, tools: allow ? s.tools.map((t) => ({ ...t, allowed: allow.has(t.name) })) : s.tools };
    await this.kv.put(keyOf(name), next);
    return { ok: true, server: publicServer(next) };
  }

  remove(name: string): Promise<boolean> {
    return this.kv.delete(keyOf(name));
  }

  /** revoked は、サービスの側のログインも取り消せたか。固定のトークンのサーバでは null */
  async disconnect(name: string): Promise<{ removed: boolean; revoked: boolean | null }> {
    const s = await this.get(name);
    if (!(await this.remove(name))) return { removed: false, revoked: null };
    return { removed: true, revoked: s?.auth === "oauth" ? await this.signIn.forget(s) : null };
  }

  /**
   * 中継してよいかを決め、よければ上流の URL とトークンを Worker の中継にだけ渡す。
   * 道具の呼び出しは上流へ送る前に記録するので、中継が途中で切れても、呼んだことは残る
   */
  async mcpOpen(name: string, tool: string | null, from: EgressFrom): Promise<McpGrant> {
    if (isSettingsUnit(from.container)) return { ok: false, reason: EXTERNAL_MCP_CLOSED };
    const now = Date.now();
    if (tool !== null) {
      if (now - this.minute.at >= 60_000) this.minute = { at: now, calls: 0 };
      if (++this.minute.calls > CALLS_PER_MINUTE) return { ok: false, reason: `action app: too many MCP calls (${CALLS_PER_MINUTE} a minute). Wait a minute and try again.` };
    }
    const s = await this.get(name);
    if (!s) return { ok: false, reason: "action app: no such MCP server. It may have been removed on the action page." };
    const runs = await this.activeRuns();
    const reason = refuseMcp(s, runsFor(runs, from), tool);
    const call = tool === null ? null : crypto.randomUUID();
    if (call && tool !== null) {
      const rec: McpCall = { id: call, at: now, server: name, tool, runs: runs.map((r) => r.id), container: from.container, outcome: reason ? "refused" : "started", bytes: null };
      await this.kv.put("mcpCalls", [rec, ...(await this.calls())].slice(0, KEEP_CALLS));
    }
    if (reason) return { ok: false, reason };
    const credential = s.auth === "oauth" ? await this.signIn.credential(s) : { ok: true as const, token: await open(s.box, this.secret, "mcp-server"), rev: null };
    if (!credential.ok) {
      if (call) await this.mcpDone(call, "error", 0);
      return credential;
    }
    return { ok: true, url: s.url, token: credential.token, rev: credential.rev, allow: s.tools.filter((t) => t.allowed).map((t) => t.name), call };
  }

  mcpRenew(name: string, rev: string) {
    return this.signIn.renew(name, rev);
  }

  async mcpDone(call: string, outcome: McpCall["outcome"], bytes: number): Promise<void> {
    await this.kv.put("mcpCalls", (await this.calls()).map((c) => (c.id === call ? { ...c, outcome, bytes } : c)));
  }
}
