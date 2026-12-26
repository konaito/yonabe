// 預かったトークンで読める repo の一覧と、repo を開く指示
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { parseRepo } from "../../../../lib/github";
import { errorBody, msg, pickLang } from "../../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const { repos, errors } = await workspace().repos();
  return c.json({ repos, errors: errors.map((e) => ({ owner: e.owner, ...errorBody(e.error, lang) })) });
});

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as { repo?: unknown } | null;
  const repo = parseRepo(body?.repo);
  if (!repo) return c.json(errorBody(msg("repo_invalid"), lang), 400);
  const r = await workspace().openRepo(repo);
  return r.ok ? c.json(r, 202) : c.json({ ...r, ...errorBody(r.error, lang) }, 409);
});
