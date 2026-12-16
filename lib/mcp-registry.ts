// 外部の MCP の登録と、呼び出しの記録。Workspace の Durable Object が1つだけ持つ。
// 登録は1件1キー（mcpServer:<名前>）、記録は mcpCalls に新しい順で KEEP_CALLS 件。alarm は使わない
import { open, seal } from "./crypto";
import type { GatewayStore } from "./mcp-gateway";
import { CALLS_PER_MINUTE, KEEP_CALLS, MAX_SERVERS, mergeTools, publicServer, refuseMcp, type McpCall, type McpGrant, type McpServer, type McpTool, type PublicServer } from "./mcp-servers";
import { msg, type Msg } from "./messages";

type Kv = Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">;
const keyOf = (name: string) => `mcpServer:${name}`;

export class McpRegistry implements GatewayStore {
  /** Durable Object が入れ替わると数え直す */
  private minute = { at: 0, calls: 0 };

  constructor(
    private readonly kv: Kv,
    private readonly secret: string,
    /** 始めたか動いている API の run の id */
    private readonly activeRuns: () => Promise<string[]>,
  ) {}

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
  async set(s: { name: string; url: string; token: string; tools: Pick<McpTool, "name" | "readOnly">[] }): Promise<{ ok: true; added: boolean; server: PublicServer } | { ok: false; error: Msg }> {
    const box = await seal(s.token, this.secret, "mcp-server");
    const all = await this.servers();
    const prev = all.find((x) => x.name === s.name);
    if (!prev && all.length >= MAX_SERVERS) return { ok: false, error: msg("mcp_server_limit", { max: MAX_SERVERS }) };
    const same = prev?.url === s.url ? prev : null;
    const next: McpServer = { name: s.name, url: s.url, auth: "token", box, savedAt: Date.now(), runs: same?.runs ?? false, tools: mergeTools(s.tools, same?.tools ?? null) };
    await this.kv.put(keyOf(s.name), next);
    return { ok: true, added: !prev, server: publicServer(next) };
  }

  /** 許す道具と、API の run に許すか。中継が要求ごとに読むので、すぐに効く */
  async update(name: string, p: { tools?: string[]; runs?: boolean }): Promise<{ ok: true; server: PublicServer } | { ok: false; status: 400 | 404; error: Msg }> {
    const s = await this.kv.get<McpServer>(keyOf(name));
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

  /**
   * 中継してよいかを決め、よければ上流の URL とトークンを Worker の中継にだけ渡す。
   * 道具の呼び出しは上流へ送る前に記録するので、中継が途中で切れても、呼んだことは残る
   */
  async mcpOpen(name: string, tool: string | null): Promise<McpGrant> {
    const now = Date.now();
    if (tool !== null) {
      if (now - this.minute.at >= 60_000) this.minute = { at: now, calls: 0 };
      if (++this.minute.calls > CALLS_PER_MINUTE) return { ok: false, reason: `Yonabe: too many MCP calls (${CALLS_PER_MINUTE} a minute). Wait a minute and try again.` };
    }
    const s = await this.kv.get<McpServer>(keyOf(name));
    if (!s) return { ok: false, reason: "Yonabe: no such MCP server. It may have been removed on the Yonabe page." };
    const runs = await this.activeRuns();
    const reason = refuseMcp(s, runs, tool);
    const call = tool === null ? null : crypto.randomUUID();
    if (call && tool !== null) {
      const rec: McpCall = { id: call, at: now, server: name, tool, runs, outcome: reason ? "refused" : "started", bytes: null };
      await this.kv.put("mcpCalls", [rec, ...(await this.calls())].slice(0, KEEP_CALLS));
    }
    if (reason) return { ok: false, reason };
    return { ok: true, url: s.url, token: await open(s.box, this.secret, "mcp-server"), allow: s.tools.filter((t) => t.allowed).map((t) => t.name), call };
  }

  async mcpDone(call: string, outcome: McpCall["outcome"], bytes: number): Promise<void> {
    await this.kv.put("mcpCalls", (await this.calls()).map((c) => (c.id === call ? { ...c, outcome, bytes } : c)));
  }
}
