// コンテナの Claude Code から外部の MCP（Streamable HTTP）への中継（docs/07-mcp-gateway.md）。
// コンテナは https://mcp-gateway.internal/<名前> に送る。上流の URL とトークンは Worker だけが持つ。
//
// コンテナの中のプロセスは、Claude Code を通さずに curl でもここへ送れる。なので、届いた本文とヘッダは転送せず、
// 検査した値から組み直して送る。JSON の鍵の大文字小文字を区別しない上流（GitHub の MCP）では、
// {"name":"get_me","Name":"delete_file"} のような本文で、検査した道具と上流が読む道具がずれるため。
//
// 通すのは initialize、ping、tools/list、tools/call と、その通知だけ。resources と prompts は道具の許可リストの外なので通さない。
// GET の SSE は 405 で断る（仕様で許されている）。つないだままの応答がコンテナの自動停止を妨げるかを確かめていないため
import { createParser } from "eventsource-parser";
import type { EgressFrom } from "./egress";
import { isToolName, type McpCall, type McpGrant } from "./mcp-servers";
import { refusedAgain, type Credential } from "./mcp-sign-in";

export interface GatewayStore {
  mcpOpen(server: string, tool: string | null, from: EgressFrom): Promise<McpGrant>;
  mcpRenew(server: string, rev: string): Promise<Credential>;
  mcpDone(call: string, outcome: McpCall["outcome"], bytes: number): Promise<void>;
}

const MAX_REQUEST = 8 * 1024 * 1024;
const MAX_RESPONSE = 16 * 1024 * 1024;
const TIMEOUT_MS = 5 * 60_000;
/** 登録のときに道具の一覧を読むクライアントと同じ名前を名乗り、上流が返す道具をそろえる */
export const CLIENT_INFO = { name: "action", version: "1.0.0" };

type Json = Record<string, unknown>;
type Id = string | number;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is Id => typeof v === "string" || (typeof v === "number" && Number.isInteger(v));
const enc = new TextEncoder();

const refused = (status: number, text: string, headers: Record<string, string> = {}) => new Response(`action app: ${text}\n`, { status, headers });
/** 断るときも HTTP は 200 にする。401 と 403 を返すと、Claude Code はそのサーバを認証待ちにする */
const rpcError = (id: Id | null, code: number, message: string, status = 200) => Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });

export function rebuild(m: unknown): { body: Json; id: Id | null; tool: string | null } | Response {
  if (!isObject(m)) return rpcError(null, -32600, "action app: send one JSON-RPC message at a time", 400);
  if (m.id !== undefined && !isId(m.id)) return rpcError(null, -32600, "action app: invalid JSON-RPC id", 400);
  const id = m.id ?? null;
  const params = isObject(m.params) ? m.params : {};
  const make = (p?: Json, tool: string | null = null) => ({ body: { jsonrpc: "2.0", ...(id === null ? {} : { id }), method: m.method as string, ...(p ? { params: p } : {}) }, id, tool });
  if (id === null) {
    if (m.method === "notifications/initialized") return make();
    if (m.method === "notifications/cancelled" && isId(params.requestId)) return make({ requestId: params.requestId });
    return new Response(null, { status: 202 });
  }
  if (m.method === "initialize") {
    const v = params.protocolVersion;
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return rpcError(id, -32602, "action app: invalid protocolVersion");
    return make({ protocolVersion: v, capabilities: {}, clientInfo: CLIENT_INFO });
  }
  if (m.method === "ping") return make();
  if (m.method === "tools/list") return make(typeof params.cursor === "string" ? { cursor: params.cursor } : {});
  if (m.method === "tools/call") {
    if (!isToolName(params.name)) return rpcError(id, -32602, "action app: invalid tool name");
    const progress = isObject(params._meta) && isId(params._meta.progressToken) ? { _meta: { progressToken: params._meta.progressToken } } : {};
    return make({ name: params.name, arguments: isObject(params.arguments) ? params.arguments : {}, ...progress }, params.name);
  }
  return rpcError(id, -32601, "Method not found");
}

export function filterMessage(m: unknown, allow: string[]): Json | null {
  if (!isObject(m)) return null;
  if (typeof m.method === "string") return m.id === undefined && m.method.startsWith("notifications/") ? m : null;
  if (!isObject(m.result)) return m;
  const result = { ...m.result };
  if ("tools" in result) result.tools = Array.isArray(result.tools) ? result.tools.filter((t) => isObject(t) && typeof t.name === "string" && allow.includes(t.name)) : [];
  if ("capabilities" in result) result.capabilities = isObject(result.capabilities) && result.capabilities.tools ? { tools: {} } : {};
  return { ...m, result };
}

export async function readText(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const dec = new TextDecoder();
  let size = 0;
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + dec.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    out += dec.decode(value, { stream: true });
  }
}

const failed = (m: Json) => m.error !== undefined || (isObject(m.result) && m.result.isError === true);
/** 上流が認証のヘッダをそのまま返しても、トークンをコンテナに入れない */
const serialize = (m: Json, token: string) => JSON.stringify(m).replaceAll(token, "[hidden by the action app]");

type Finish = (outcome: McpCall["outcome"], bytes: number) => void;

function relayEvents(body: ReadableStream<Uint8Array>, g: Extract<McpGrant, { ok: true }>, finish: Finish): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let bytes = 0;
  let outcome: McpCall["outcome"] = "error";
  let out: string[] = [];
  let broken = false;
  const parser = createParser({
    maxBufferSize: MAX_RESPONSE,
    onError: (e) => {
      if (e.type === "max-buffer-size-exceeded") broken = true;
    },
    onComment: () => out.push(":\n\n"),
    onEvent: (e) => {
      const head = (e.event ? `event: ${e.event}\n` : "") + (e.id !== undefined ? `id: ${e.id}\n` : "");
      if (!e.data) return void out.push(`${head}data: \n\n`);
      let m: Json | null = null;
      try {
        m = filterMessage(JSON.parse(e.data), g.allow);
      } catch {}
      if (!m) return;
      if (m.method === undefined) outcome = failed(m) ? "error" : "ok";
      const data = serialize(m, g.token);
      bytes += enc.encode(data).length;
      out.push(`${head}data: ${data}\n\n`);
    },
  });
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        while (!out.length) {
          const { done, value } = await reader.read();
          if (done) {
            finish(outcome, bytes);
            return c.close();
          }
          parser.feed(dec.decode(value, { stream: true }));
          if (broken) throw new Error("action app: the MCP server sent an event that is too large");
        }
        c.enqueue(enc.encode(out.join("")));
        out = [];
      } catch (e) {
        finish("error", bytes);
        await reader.cancel().catch(() => {});
        c.error(e);
      }
    },
    async cancel(reason) {
      finish("error", bytes);
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/** 中継の本体。Worker の入口が、Sandbox の Durable Object から渡した props の付いた要求だけをここへ回す */
export async function gateway(req: Request, from: EgressFrom, store: GatewayStore, waitUntil: (p: Promise<unknown>) => void, send: typeof fetch = fetch): Promise<Response> {
  const name = /^\/([a-z0-9-]{1,32})\/?$/.exec(new URL(req.url).pathname)?.[1];
  if (!name) return refused(404, "no such MCP server");
  if (req.method !== "POST" && req.method !== "DELETE") return refused(405, "this endpoint has no event stream", { allow: "POST, DELETE" });

  let message: { body: Json; id: Id | null; tool: string | null } | null = null;
  if (req.method === "POST") {
    if (req.headers.get("content-encoding")) return refused(415, "compressed requests are not accepted");
    const text = await readText(req.body, MAX_REQUEST);
    if (text === null) return refused(413, "the request is too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(null, -32700, "Parse error", 400);
    }
    const r = rebuild(parsed);
    if (r instanceof Response) return r;
    message = r;
  }
  const id = message?.id ?? null;
  const fail = (text: string) => (id === null ? refused(502, text) : rpcError(id, -32000, `action app: ${text}`));

  let g = await store.mcpOpen(name, message?.tool ?? null, from);
  if (!g.ok) return id === null ? new Response(null, { status: message ? 202 : 405 }) : rpcError(id, -32000, g.reason);
  const { url, call } = g;
  let finished = false;
  const finish: Finish = (outcome, bytes) => {
    if (finished || call === null) return;
    finished = true;
    waitUntil(store.mcpDone(call, outcome, bytes));
  };

  const headers = new Headers({ accept: "application/json, text/event-stream", "user-agent": "action" });
  if (message) headers.set("content-type", "application/json");
  for (const h of ["mcp-session-id", "mcp-protocol-version"]) {
    const v = req.headers.get(h);
    if (v && /^[\x21-\x7e]{1,512}$/.test(v)) headers.set(h, v);
  }
  const ask = (token: string) => {
    headers.set("authorization", `Bearer ${token}`);
    return send(url, { method: req.method, headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...(message ? { body: JSON.stringify(message.body) } : {}) });
  };
  let res: Response;
  let signInFailure: string | null = null;
  try {
    res = await ask(g.token);
    if (res.status === 401 && g.rev !== null && message) {
      const renewed = await store.mcpRenew(name, g.rev);
      if (renewed.ok) {
        await res.body?.cancel();
        g = { ...g, token: renewed.token };
        res = await ask(g.token);
        if (res.status === 401) signInFailure = refusedAgain(name);
      } else signInFailure = renewed.reason;
    }
  } catch {
    finish("error", 0);
    return fail(`could not reach the MCP server "${name}"`);
  }
  const session = res.headers.get("mcp-session-id");
  const out: Record<string, string> = { "cache-control": "no-store", ...(session ? { "mcp-session-id": session } : {}) };

  if (!res.ok || !message || id === null) {
    await res.body?.cancel();
    if (!res.ok) finish("error", 0);
    if (!message) return new Response(null, { status: res.ok ? 204 : 405 });
    if (res.ok) return new Response(null, { status: 202, headers: out });
    // 切れたセッションは、仕様どおり 404 で返す。Claude Code が initialize からやり直す
    if (res.status === 404 && headers.has("mcp-session-id")) return refused(404, "the MCP session has ended");
    if (signInFailure !== null) return rpcError(id, -32000, signInFailure);
    if (res.status === 403 && g.rev !== null) return fail(`the MCP server "${name}" refused the sign-in (403). It may lack a permission. The owner can press Reconnect on the action page`);
    if (res.status === 401 || res.status === 403) return fail(`the MCP server "${name}" refused the stored token (${res.status}). It may have expired or may lack a permission. Replace it on the action page`);
    return fail(`the MCP server "${name}" returned ${res.status}`);
  }
  const type = res.headers.get("content-type") ?? "";
  if (/^text\/event-stream\b/i.test(type) && res.body) return new Response(relayEvents(res.body, g, finish), { headers: { ...out, "content-type": "text/event-stream" } });
  if (/^application\/json\b/i.test(type)) {
    try {
      const text = await readText(res.body, MAX_RESPONSE);
      const m = text === null ? null : filterMessage(JSON.parse(text), g.allow);
      if (m) {
        const body = serialize(m, g.token);
        finish(failed(m) ? "error" : "ok", enc.encode(body).length);
        return new Response(body, { headers: { ...out, "content-type": "application/json" } });
      }
    } catch {}
  } else await res.body?.cancel();
  finish("error", 0);
  return fail(`the MCP server "${name}" sent a response that could not be read`);
}
