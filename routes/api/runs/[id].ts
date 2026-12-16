// GET /api/runs/:id: 状態、t3 のスレッドの URL、PR の URL、失敗の理由
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { caller } from "../../../lib/runs-auth";
import { publicRun } from "../../../lib/runs";
import { errorBody, msg, pickLang } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const who = await caller(c.req.raw);
  if (who instanceof Response) return who;
  const id = c.req.param("id") ?? "";
  if (!/^r_[a-z0-9]{6,20}$/.test(id)) return c.json(errorBody(msg("run_not_found"), lang), 404);
  const r = await workspace().run(id, who.id);
  return r.status === 200 ? c.json({ run: publicRun(r.run, new URL(c.req.url).origin, lang) }) : c.json(errorBody(r.error, lang), r.status);
});
