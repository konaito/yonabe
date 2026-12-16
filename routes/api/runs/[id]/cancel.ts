// POST /api/runs/:id/cancel: 途中で止める。t3 のスレッドは画面に残る
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { caller } from "../../../../lib/runs-auth";
import { publicRun } from "../../../../lib/runs";
import { errorBody, msg, pickLang } from "../../../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const who = await caller(c.req.raw);
  if (who instanceof Response) return who;
  const id = c.req.param("id") ?? "";
  if (!/^r_[a-z0-9]{6,20}$/.test(id)) return c.json(errorBody(msg("run_not_found"), lang), 404);
  const r = await workspace().cancelRun(id, who.id);
  if (r.forbidden) return c.json(errorBody(r.error ?? msg("run_not_found"), lang), 403);
  const run = r.run ? publicRun(r.run, new URL(c.req.url).origin, lang) : undefined;
  return c.json(r.ok ? { run } : { ...errorBody(r.error ?? msg("run_not_found"), lang), ...(run ? { run } : {}) }, r.ok ? 200 : r.run ? 409 : 404);
});
