// 登録するときに、上流の MCP の道具の一覧を読む。トークンが通ることの確かめを兼ねる。
// 上流の応答の文は、エラーにもログにも入れない。渡したトークンが混ざることがあるため
import { Client, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CLIENT_INFO } from "./mcp-gateway";
import { isToolName, MAX_TOOLS, type McpTool } from "./mcp-servers";
import { msg, type Msg } from "./messages";

export type Discovered = { ok: true; tools: Pick<McpTool, "name" | "readOnly">[] } | { ok: false; error: Msg };

const TIMEOUT_MS = 20_000;

export async function discoverTools(url: string, token: string, send: typeof fetch = fetch): Promise<Discovered> {
  let status = 0;
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: async (_u, init) => {
      // クライアントが開く GET の SSE は使わない。送り先は登録する URL だけに固定する
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${token}`);
      const r = await send(url, { ...init, headers, redirect: "manual", signal: deadline });
      if (!r.ok) status = r.status;
      return r;
    },
  });
  const client = new Client(CLIENT_INFO);
  try {
    await client.connect(transport, { timeout: TIMEOUT_MS });
    const tools: Pick<McpTool, "name" | "readOnly">[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await client.listTools(cursor ? { cursor } : {}, { timeout: TIMEOUT_MS });
      for (const t of r.tools) if (isToolName(t.name) && !tools.some((x) => x.name === t.name)) tools.push({ name: t.name, readOnly: t.annotations?.readOnlyHint === true });
      cursor = r.nextCursor;
      if (!cursor || tools.length > MAX_TOOLS) break;
    }
    if (!tools.length) return { ok: false, error: msg("mcp_server_no_tools") };
    if (tools.length > MAX_TOOLS) return { ok: false, error: msg("mcp_server_too_many_tools", { max: MAX_TOOLS }) };
    return { ok: true, tools };
  } catch (e) {
    const s = status || (e instanceof SdkHttpError ? e.status : 0);
    if (s === 401 || s === 403) return { ok: false, error: msg("mcp_server_token_refused", { status: s }) };
    return { ok: false, error: s ? msg("mcp_server_status", { status: s }) : msg("mcp_server_unreachable") };
  } finally {
    await client.close().catch(() => {});
  }
}
