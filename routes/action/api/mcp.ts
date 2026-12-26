// コンテナの Claude Code に渡す外部の MCP の登録（docs/07-mcp-gateway.md）。トークンの値は返さない、ログに出さない、エラーの文にも入れない。
// /yonabe/api/ の下なので、人のログインでだけ届く（lib/access.ts）
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { discoverTools } from "../../../lib/mcp-discover";
import { isToolName, MAX_TOOLS, parseName, parseToken, parseUrl } from "../../../lib/mcp-servers";
import { errorBody, msg, pickLang } from "../../../lib/messages";

type Body = { name?: unknown; url?: unknown; token?: unknown; tools?: unknown; runs?: unknown } | null;

export const GET = defineHandler(async (c) => {
  c.header("cache-control", "no-store");
  return c.json(await workspace().listMcp());
});

/** 上流から道具の一覧を読めたときだけ保存する。同じ名前なら入れ直す */
export const PUT = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as Body;
  const name = parseName(body?.name);
  if (typeof name !== "string") return c.json(errorBody(name.error, lang), 400);
  const url = parseUrl(body?.url);
  if (typeof url !== "string") return c.json(errorBody(url.error, lang), 400);
  const token = parseToken(body?.token);
  if (typeof token !== "string") return c.json(errorBody(token.error, lang), 400);
  const found = await discoverTools(url, token);
  if (!found.ok) return c.json(errorBody(found.error, lang), 400);
  const r = await workspace().setMcp({ name, url, token, tools: found.tools });
  return r.ok ? c.json(r) : c.json({ ok: false, ...errorBody(r.error, lang) }, 409);
});

/** { name, tools: [許す道具の名前], runs: API の run に許すか }。省いたほうは変えない */
export const PATCH = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as Body;
  const name = parseName(body?.name);
  if (typeof name !== "string") return c.json(errorBody(msg("mcp_server_not_found"), lang), 404);
  const { tools, runs } = body ?? {};
  if (tools !== undefined && !(Array.isArray(tools) && tools.length <= MAX_TOOLS && tools.every(isToolName))) return c.json(errorBody(msg("mcp_server_tools_invalid"), lang), 400);
  if (runs !== undefined && typeof runs !== "boolean") return c.json(errorBody(msg("mcp_server_runs_invalid"), lang), 400);
  const r = await workspace().updateMcp(name, { ...(tools === undefined ? {} : { tools: tools as string[] }), ...(runs === undefined ? {} : { runs }) });
  return r.ok ? c.json(r) : c.json({ ok: false, ...errorBody(r.error, lang) }, r.status);
});

export const DELETE = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as Body;
  const name = parseName(body?.name);
  const { removed, revoked } = typeof name === "string" ? await workspace().deleteMcp(name) : { removed: false, revoked: null };
  return removed ? c.json({ ok: true, revoked }) : c.json({ ok: false, ...errorBody(msg("mcp_server_not_found"), lang) }, 404);
});
