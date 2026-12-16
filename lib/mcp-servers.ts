// 画面で登録した外部の MCP のサーバ。登録の形、入力の検査、通すかの判断、画面に返す形、コンテナに置く設定をここにまとめる。
// 上流のトークンは box（AES-GCM）でだけ持つ。publicServer と managedMcp に box を足さない（test/mcp-gateway.test.ts）
import { msg, type Msg } from "./messages";

/** コンテナの中だけで通じる架空のホスト。外の DNS には無い。lib/egress-intercept.ts が Worker に回す */
export const MCP_GATEWAY_HOST = "mcp-gateway.internal";
export const MAX_SERVERS = 20;
export const MAX_TOOLS = 500;
export const KEEP_CALLS = 100;
/** 呼び出しごとに Durable Object に書くので、コンテナの中の暴走した繰り返しをここで止める */
export const CALLS_PER_MINUTE = 120;

export type McpTool = { name: string; readOnly: boolean; allowed: boolean };
export type McpServer = {
  name: string;
  url: string;
  auth: "token";
  box: string;
  savedAt: number;
  /** API の run が動いている間も通すか */
  runs: boolean;
  tools: McpTool[];
};
/** runs は、その時に動いていた API の run。スレッドと run は見分けられないので、断定しない（docs/07） */
export type McpCall = { id: string; at: number; server: string; tool: string; runs: string[]; outcome: "started" | "ok" | "error" | "refused"; bytes: number | null };
export type McpGrant = { ok: true; url: string; token: string; allow: string[]; call: string | null } | { ok: false; reason: string };

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** t3 が渡す MCP と、Claude Code が予約している名前（code.claude.com/docs/en/mcp） */
const RESERVED = new Set(["t3-code", "workspace", "claude-in-chrome", "computer-use", "claude-preview", "claude-browser"]);
const TOOL = /^[A-Za-z0-9_.\-/]{1,128}$/;
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

export const isToolName = (v: unknown): v is string => typeof v === "string" && TOOL.test(v);

export function parseName(input: unknown): string | { error: Msg } {
  const s = typeof input === "string" ? input.trim() : "";
  return NAME.test(s) && !RESERVED.has(s) ? s : { error: msg("mcp_server_name_invalid") };
}

/** URL は画面に出す。利用者名とパスワードの付いた URL は、値が画面に出るので受けない */
export function parseUrl(input: unknown): string | { error: Msg } {
  const bad = { error: msg("mcp_server_url_invalid") };
  if (typeof input !== "string" || input.length > 2_000) return bad;
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return bad;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || !HOST.test(u.hostname) || /\.(internal|local|localhost)$/.test(u.hostname)) return bad;
  return u.href;
}

export function parseToken(input: unknown): string | { error: Msg } {
  const s = typeof input === "string" ? input.trim().replace(/^Bearer\s+/i, "") : "";
  return /^[\x21\x23-\x5b\x5d-\x7e]{8,4096}$/.test(s) ? s : { error: msg("mcp_server_token_invalid") };
}

/**
 * 登録し直したときの道具。同じ URL なら、前に決めた許可を引き継ぎ、新しく増えた道具は許さない。
 * 初めての登録と URL を変えたときは、読むだけと上流が書いた道具だけを許す
 */
export function mergeTools(found: Pick<McpTool, "name" | "readOnly">[], prev: McpTool[] | null): McpTool[] {
  const before = prev && new Map(prev.map((t) => [t.name, t.allowed]));
  return found.map((t) => ({ ...t, allowed: before ? (before.get(t.name) ?? false) : t.readOnly }));
}

export const publicServer = (s: McpServer) => ({ name: s.name, url: s.url, auth: s.auth, savedAt: s.savedAt, runs: s.runs, tools: s.tools.map(({ name, readOnly, allowed }) => ({ name, readOnly, allowed })) });
export type PublicServer = ReturnType<typeof publicServer>;

/** コンテナの managed settings に足す分。名前と架空のホストだけで、上流の URL とトークンは入れない */
export const managedMcp = (names: string[]) => ({
  managedMcpServers: Object.fromEntries(names.map((n) => [n, { type: "http", url: `https://${MCP_GATEWAY_HOST}/${n}` }])),
});

/**
 * 断る理由。通すなら null。文はコンテナの claude が読むので英語だけ。
 * コンテナの中の要求からは、スレッドと run を見分けられない。run が動いている間は、run に許したサーバだけを通す
 */
export function refuseMcp(s: McpServer, activeRuns: string[], tool: string | null): string | null {
  if (activeRuns.length && !s.runs) return `Yonabe: the MCP server "${s.name}" is closed while an API run is active, because it is not allowed for API runs. Try again after the run ends, or allow it for API runs on the Yonabe page.`;
  if (tool !== null && !s.tools.some((t) => t.name === tool && t.allowed)) return `Yonabe: the tool "${tool}" of the MCP server "${s.name}" is not allowed. The owner can allow it on the Yonabe page.`;
  return null;
}
