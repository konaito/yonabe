// repo ごとの環境変数。値は返さない、ログに出さない、エラーの文にも入れない
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { parseRepo } from "../../../lib/github";
import { errorBody, msg, pickLang } from "../../../lib/messages";

type Body = { repo?: unknown; name?: unknown; value?: unknown; need?: unknown } | null;

export const GET = defineHandler(async (c) => {
  c.header("cache-control", "no-store");
  return c.json({ repos: await workspace().repoEnvs() });
});

/** { repo, name, value } で保存する。待っていた run とスレッドがあれば続ける */
export const PUT = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as Body;
  const repo = parseRepo(body?.repo);
  if (!repo) return c.json(errorBody(msg("repo_invalid"), lang), 400);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const r = await workspace().setRepoEnv(repo, name, typeof body?.value === "string" ? body.value : "");
  return r.ok ? c.json(r) : c.json({ ...r, ...errorBody(r.error, lang) }, 400);
});

/** { repo, name } で消す。need が true なら、足りない変数の一覧から外すだけ */
export const DELETE = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as Body;
  const repo = parseRepo(body?.repo);
  if (!repo || typeof body?.name !== "string") return c.json(errorBody(msg("repo_invalid"), lang), 400);
  return c.json(await workspace().deleteRepoEnv(repo, body.name.trim(), body.need === true));
});
