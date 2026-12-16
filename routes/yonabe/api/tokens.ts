// API トークン（/api/runs を呼ぶためのもの）の一覧、作成、範囲の変更、削除。値は作ったときの応答で1回だけ返す
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { parseRepo } from "../../../lib/github";
import { errorBody, msg, pickLang } from "../../../lib/messages";
import { parseAllow } from "../../../lib/token-scope";

export const GET = defineHandler(async (c) => {
  c.header("cache-control", "no-store");
  return c.json({ tokens: await workspace().apiTokens() });
});

const textFlag = (v: unknown) => (v === undefined ? false : typeof v === "boolean" ? v : null);

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const body = (await c.req.json().catch(() => null)) as { name?: unknown; repo?: unknown; allow?: unknown; text?: unknown } | null;
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!/^[^\u0000-\u001f]{1,40}$/.test(name)) return c.json(errorBody(msg("api_token_name_invalid"), lang), 400);
  const asked = typeof body?.repo === "string" && body.repo.trim() !== "";
  const repo = asked ? parseRepo(body?.repo) : null;
  if (asked && !repo) return c.json(errorBody(msg("api_token_repo_invalid"), lang), 400);
  const allow = parseAllow(body?.allow);
  if ("error" in allow) return c.json(errorBody(allow.error, lang), 400);
  const text = textFlag(body?.text);
  if (text === null) return c.json(errorBody(msg("api_token_text_flag_invalid"), lang), 400);
  const r = await workspace().createApiToken(name, repo, allow, text);
  return r.ok ? c.json(r, 201) : c.json({ ok: false, ...errorBody(r.error, lang) }, r.status);
});

export const PATCH = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const body = (await c.req.json().catch(() => null)) as { id?: unknown; allow?: unknown; text?: unknown } | null;
  const id = typeof body?.id === "string" && /^t_[0-9a-f]{8}$/.test(body.id) ? body.id : null;
  if (!id) return c.json(errorBody(msg("id_invalid"), lang), 400);
  const allow = parseAllow(body?.allow);
  if ("error" in allow) return c.json(errorBody(allow.error, lang), 400);
  const text = textFlag(body?.text);
  if (text === null) return c.json(errorBody(msg("api_token_text_flag_invalid"), lang), 400);
  const r = await workspace().updateApiToken(id, allow, text);
  return r.ok ? c.json(r) : c.json({ ok: false, ...errorBody(r.error, lang) }, r.status);
});

export const DELETE = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof body?.id === "string" && /^t_[0-9a-f]{8}$/.test(body.id) ? body.id : null;
  if (!id) return c.json(errorBody(msg("id_invalid"), lang), 400);
  const r = await workspace().deleteApiToken(id);
  return r.ok ? c.json(r) : c.json({ ...r, ...errorBody(msg("api_token_not_found"), lang) }, 404);
});
