// Cloudflare Access の JWT を Worker でも確かめる。誰を通すかは Access のポリシーだけが決め、ここに許可リストは持たない。
// 確かめられないものは全部断る。Access の値が無いときも、形がおかしいときも断る
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { AUD, TEAM_DOMAIN } from "./settings";

export type AccessEnv = { CF_ACCESS_TEAM_DOMAIN?: string; CF_ACCESS_AUD?: string; CF_ACCESS_RUNS_AUD?: string; CF_ACCESS_MCP_AUD?: string; DEV_NO_AUTH?: string };
export type Refusal = { status: 401 | 403; text: string; headers?: Record<string, string> };
/** person は、Access のログイン（email）か Managed OAuth で本人と分かったとき true。サービストークンなら false */
export type Verdict = { no: Refusal } | { no: null; person: boolean };

const remote = new Map<string, JWTVerifyGetKey>();
function keysFor(team: string): JWTVerifyGetKey {
  let k = remote.get(team);
  if (!k) remote.set(team, (k = createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`))));
  return k;
}

/** API の run の経路。/api/runs と /api/runs/… だけ（/api/runsx は含まない） */
export const isRunsPath = (pathname: string) => pathname === "/api/runs" || pathname.startsWith("/api/runs/");
/** MCP の経路。/api/mcp と /api/mcp/… だけ */
export const isMcpPath = (pathname: string) => pathname === "/api/mcp" || pathname.startsWith("/api/mcp/");
/** 401 に付ける、認可サーバの探し方（RFC 9728）。この URL には Access の Managed OAuth が答える */
export const mcpChallenge = (origin: string) => `Bearer realm="OAuth", error="invalid_token", resource_metadata="${origin}/.well-known/cloudflare-access-protected-resource/api/mcp"`;

/**
 * 人のログイン（email あり）は全部に通す。サービストークンは、画面と t3 の Access アプリ（aud）では /__void/ にだけ、
 * /api/runs だけを守る Access アプリ（runsAud）では /api/runs にだけ通す
 */
export function allowed(payload: JWTPayload, pathname: string, runsApp = false): boolean {
  if (runsApp) return isRunsPath(pathname);
  if (typeof payload.email === "string" && payload.email) return true;
  return pathname.startsWith("/__void/");
}

/** 通してよければ null */
export const refuse = async (req: Request, env: AccessEnv, keys?: JWTVerifyGetKey): Promise<Refusal | null> => (await inspect(req, env, keys)).no;

/** /api/mcp は、そこだけを守る Access アプリ（mcpAud）の JWT だけを受ける。人のログインか OAuth なら person、サービストークンなら yon_ も要る */
export async function inspect(req: Request, env: AccessEnv, keys?: JWTVerifyGetKey): Promise<Verdict> {
  const url = new URL(req.url);
  const mcp = isMcpPath(url.pathname);
  const no = (status: 401 | 403, text: string): Verdict => ({ no: { status, text, ...(mcp && status === 401 ? { headers: { "www-authenticate": mcpChallenge(url.origin) } } : {}) } });
  // 手元の void dev だけ。.env に DEV_NO_AUTH=1 を書く。.env は本番に送られない
  if (env.DEV_NO_AUTH === "1" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return { no: null, person: false };
  const team = env.CF_ACCESS_TEAM_DOMAIN ?? "";
  const aud = env.CF_ACCESS_AUD ?? "";
  if (!TEAM_DOMAIN.test(team) || !AUD.test(aud)) return no(403, "Yonabe: Cloudflare Access is not configured, so every request is refused. Run `bun run setup`.");
  const mcpAud = env.CF_ACCESS_MCP_AUD ?? "";
  if (mcp && !AUD.test(mcpAud)) return no(403, "Yonabe: MCP is not set up. Add access.mcpAud to yonabe.config.json.");
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) return no(401, "unauthorized");
  // runsAud の JWT を受けるのは /api/runs の経路だけ。ほかの経路では aud だけを受ける
  const runsAud = env.CF_ACCESS_RUNS_AUD ?? "";
  const audiences = mcp ? [mcpAud] : isRunsPath(url.pathname) && AUD.test(runsAud) && runsAud !== aud ? [aud, runsAud] : [aud];
  try {
    const { payload } = await jwtVerify(token, keys ?? keysFor(team), { issuer: team, audience: audiences, algorithms: ["RS256"], requiredClaims: ["exp"] });
    const person = typeof payload.email === "string" && payload.email !== "";
    if (mcp) return { no: null, person };
    const runsApp = audiences.length > 1 && (Array.isArray(payload.aud) ? payload.aud.includes(runsAud) : payload.aud === runsAud);
    return allowed(payload, url.pathname, runsApp) ? { no: null, person } : no(403, "forbidden");
  } catch (e) {
    console.warn(`access jwt rejected: ${e instanceof Error ? e.message : e}`);
    return no(403, "forbidden");
  }
}
