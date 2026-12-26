// 画面で登録した外部の MCP のサーバ。登録の形、入力の検査、通すかの判断、画面に返す形、コンテナに置く設定をここにまとめる。
// 上流のトークンは box（AES-GCM）でだけ持つ。publicServer と managedMcp に box を足さない（test/mcp-gateway.test.ts）
import type { EgressFrom } from "./egress";
import { msg, type Msg } from "./messages";
import type { OAuthTarget } from "./mcp-oauth";

/** コンテナの中だけで通じる架空のホスト。外の DNS には無い。lib/egress-intercept.ts が Worker に回す */
export const MCP_GATEWAY_HOST = "mcp-gateway.internal";
export const MAX_SERVERS = 20;
export const MAX_TOOLS = 500;
export const KEEP_CALLS = 100;
/** 呼び出しごとに Durable Object に書くので、コンテナの中の暴走した繰り返しをここで止める */
export const CALLS_PER_MINUTE = 120;

export type McpTool = { name: string; readOnly: boolean; allowed: boolean };
type Registered = {
  name: string;
  url: string;
  box: string;
  savedAt: number;
  /** API の run が動いている間も通すか */
  runs: boolean;
  tools: McpTool[];
};
export type TokenServer = Registered & { auth: "token" };
/** OAuth でログインしたサーバ。秘密でない値だけを signIn に置き、トークンと client secret は box に入れる（lib/mcp-sign-in.ts） */
export type OAuthServer = Registered & { auth: "oauth"; signIn: SignIn };
export type McpServer = TokenServer | OAuthServer;
export type SignIn = {
  /** トークンを受け取るたびに変わる。断られたトークンが、いまのトークンかを比べる */
  rev: string;
  state: "ok" | "reconnect";
  /** つなぎ直しが要る理由。認可サーバのエラーの code だけで、説明の文は入れない */
  reason: string | null;
  renewAt: number | null;
  expiresAt: number | null;
  target: OAuthTarget;
};
/**
 * runs は、その時に動いていた API の run。同じコンテナの中のスレッドと run は見分けられないので、断定しない（docs/07）。
 * container は、要求を出したコンテナの id。読めなかったときは null で、入れる前の記録には無い
 */
export type McpCall = { id: string; at: number; server: string; tool: string; runs: string[]; container?: string | null; outcome: "started" | "ok" | "error" | "refused"; bytes: number | null };
/** rev は OAuth のサーバだけが持つ。固定のトークンは更新できないので null */
export type McpGrant = { ok: true; url: string; token: string; rev: string | null; allow: string[]; call: string | null } | { ok: false; reason: string };

/**
 * Gmail の保護リソースの文書は、送信と削除を含む20個の scope を挙げる。
 * Gmail の /mcp/v1self には送る道具が無く、確認を求める仕組み（elicitation）が無くても使える道具だけがある（developers.google.com/workspace/gmail/api/guides/configure-mcp-server）
 */
export const PRESETS = [
  { name: "notion", label: "Notion", url: "https://mcp.notion.com/mcp", scope: null, paste: false },
  { name: "gmail", label: "Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1self", scope: "https://www.googleapis.com/auth/gmail.readonly", paste: true },
] as const;
export const presetScope = (url: string): string | null => PRESETS.find((p) => p.url === url)?.scope ?? null;

export const SERVER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** t3 が渡す MCP、Claude Code が予約している名前（code.claude.com/docs/en/mcp）、設定のチャットの MCP（lib/settings-chat.ts の SETTINGS_MCP_NAME） */
const RESERVED = new Set(["t3-code", "workspace", "claude-in-chrome", "computer-use", "claude-preview", "claude-browser", "action-settings"]);
const TOOL = /^[A-Za-z0-9_.\-/]{1,128}$/;
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

export const isToolName = (v: unknown): v is string => typeof v === "string" && TOOL.test(v);

export function parseName(input: unknown): string | { error: Msg } {
  const s = typeof input === "string" ? input.trim() : "";
  return SERVER_NAME.test(s) && !RESERVED.has(s) ? s : { error: msg("mcp_server_name_invalid") };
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

const CLIENT_VALUE = /^[\x21\x23-\x5b\x5d-\x7e]{1,512}$/;

export function parseClient(id: unknown, secret: unknown): { id: string; secret: string } | null | { error: Msg } {
  const [i, s] = [id, secret].map((v) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : null));
  if (i === "" && s === "") return null;
  return i !== null && s !== null && CLIENT_VALUE.test(i) && CLIENT_VALUE.test(s) ? { id: i, secret: s } : { error: msg("mcp_oauth_client_invalid") };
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

export const publicServer = (s: McpServer) => ({
  name: s.name,
  url: s.url,
  auth: s.auth,
  savedAt: s.savedAt,
  runs: s.runs,
  tools: s.tools.map(({ name, readOnly, allowed }) => ({ name, readOnly, allowed })),
  ...(s.auth === "oauth" ? { signIn: { state: s.signIn.state, reason: s.signIn.reason } } : {}),
});
export type PublicServer = ReturnType<typeof publicServer>;

/** コンテナの managed settings に足す分。名前と架空のホストだけで、上流の URL とトークンは入れない */
export const managedMcp = (names: string[]) => ({
  managedMcpServers: Object.fromEntries(names.map((n) => [n, { type: "http", url: `https://${MCP_GATEWAY_HOST}/${n}` }])),
});

/** 始めたか動いている API の run と、それを動かすコンテナ。main で動く run は main */
export type ActiveRun = { id: string; container: string };

/** 要求に当てる run。id の読めない要求は、どの台から来たか分からないので、全部の run を当てる */
export const runsFor = (runs: ActiveRun[], from: EgressFrom): ActiveRun[] => (from.container === null ? runs : runs.filter((r) => r.container === from.container));

/**
 * 断る理由。通すなら null。文はコンテナの claude が読むので英語だけ。
 * 同じコンテナの中の要求からは、スレッドと run を見分けられない。そのコンテナで run が動いている間は、run に許したサーバだけを通す
 */
export function refuseMcp(s: McpServer, runs: ActiveRun[], tool: string | null): string | null {
  if (runs.length && !s.runs) return `action app: the MCP server "${s.name}" is closed while an API run is active, because it is not allowed for API runs. Try again after the run ends, or allow it for API runs on the action page.`;
  if (tool !== null && !s.tools.some((t) => t.name === tool && t.allowed)) return `action app: the tool "${tool}" of the MCP server "${s.name}" is not allowed. The owner can allow it on the action page.`;
  return null;
}
