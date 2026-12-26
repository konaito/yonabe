// 設定のチャットの MCP（#8、docs/11-settings-chat.md）。コンテナの外向きの通信を受ける入口（middleware/00.egress.ts）だけが呼ぶ。
// routes/ には置かない。置くと、Access の内側から届く口になる。
// 要求を出したコンテナが設定の台でなければ、道具の一覧も返さずに断る。道具の中身は台帳が答える（lib/settings-chat.ts）
import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EgressFrom } from "./egress";
import { readText } from "./mcp-gateway";
import { fromSettingsUnit, NOT_THE_SETTINGS_CHAT, SETTINGS_MCP_NAME, type ReadTool, type ToolResult } from "./settings-chat";

export type SettingsBackend = { settingsTool(from: EgressFrom, tool: string, args: unknown): Promise<ToolResult> };

const MAX_BODY = 64 * 1024;
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const INSTRUCTIONS =
  "Tools to read the settings of this Yonabe: the limits that stop containers, the default model, the registered MCP servers and which tools are allowed, and whether a Claude credential and GitHub tokens are saved. " +
  "They never return the value of a key or a token, and never take one. When the user wants to enter, replace or delete a key or a token, send them to the Yonabe page (/action). Never ask the user to paste a secret into this chat.";

function server(backend: SettingsBackend, from: EgressFrom) {
  const s = new McpServer({ name: SETTINGS_MCP_NAME, version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const call = async (tool: string, args: unknown = {}): Promise<CallToolResult> => {
    const r = await backend.settingsTool(from, tool, args);
    return r.ok ? { content: [{ type: "text", text: JSON.stringify(r.value) }], structuredContent: r.value } : { content: [{ type: "text", text: JSON.stringify({ error: r.error }) }], isError: true };
  };
  const read = (name: ReadTool, title: string, description: string) => s.registerTool(name, { title, description, inputSchema: z.object({}), annotations: READ_ONLY }, () => call(name));
  read(
    "get_settings",
    "Get the settings",
    "Read the limits that stop containers (hours a month, hours for one session, idle minutes, idle minutes after API runs, parallel runs, minutes for one run): the value in use, the value in the config file, whether it was set on the Yonabe page, and the range the page accepts. Also the container limit and the default model with the models to choose from.",
  );
  read("list_mcp_servers", "List MCP servers", "List the external MCP servers registered on the Yonabe page: name, URL, how it signs in, each tool with whether it is read-only and allowed, whether API runs may use it, and the sign-in state. No tokens.");
  read("get_credentials", "Get which credentials are saved", "Read whether a Claude credential is saved (its kind and when) and which GitHub tokens are saved (owner, kind, when, which is the default). The values are never returned.");
  read(
    "get_status",
    "Get container and limit status",
    "Read whether the entry container is running and when it stops next, this month's container time, runs running and queued, how many separate containers are running, and until when Claude's usage limit holds runs back. Times are Unix ms.",
  );
  return s;
}

const rpcError = (id: string | number, message: string) => Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message } }, { headers: { "cache-control": "no-store" } });

/** 断るときも HTTP は 200 にする。401 と 403 を返すと、Claude Code はそのサーバを認証待ちにする（lib/mcp-gateway.ts と同じ） */
async function refuse(req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response("Yonabe: this endpoint has no event stream\n", { status: 405, headers: { allow: "POST" } });
  const text = req.headers.get("content-encoding") ? null : await readText(req.body, MAX_BODY);
  let id: unknown;
  try {
    id = text === null ? undefined : (JSON.parse(text) as { id?: unknown } | null)?.id;
  } catch {}
  if (typeof id !== "string" && !(typeof id === "number" && Number.isInteger(id))) return new Response(null, { status: 202 });
  return rpcError(id, NOT_THE_SETTINGS_CHAT);
}

/** 1回の要求に1回答えて終わる。セッションも、開いたままの購読も持たない */
export async function settingsMcp(req: Request, from: EgressFrom, backend: SettingsBackend): Promise<Response> {
  if (!fromSettingsUnit(from)) {
    console.warn(`settings mcp refused: ${from.container}`);
    return refuse(req);
  }
  const handler = createMcpHandler(() => server(backend, from), { maxSubscriptions: 0, maxRequestBodySize: MAX_BODY, onerror: (e) => console.warn(`settings mcp: ${e.message}`) });
  const res = await handler.fetch(req);
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store");
  return new Response(res.body, { status: res.status, headers });
}
