// GET /api/runs/:id: 状態、t3 のスレッドの URL、PR の URL、失敗の理由。決まった命令の run は、終わった後の出力の末尾（output）も返す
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
  if (r.status !== 200) return c.json(errorBody(r.error, lang), r.status);
  const run = publicRun(r.run, new URL(c.req.url).origin, lang);
  return c.json({ run: r.run.kind === "task" ? { ...run, output: await workspace().runOutput(id, who.id) } : run });
});
