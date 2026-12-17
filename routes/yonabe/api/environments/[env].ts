// 止まった台の画面（lib/unit-page.ts）が、台が起きるのを待つ間に読む。読むだけで、台を起こさない
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { errorBody, msg, pickLang, render } from "../../../../lib/messages";
import { isEnvironmentId } from "../../../../lib/routing";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const env = c.req.param("env") ?? "";
  const v = isEnvironmentId(env) ? await workspace().environmentView(env) : null;
  if (!v) return c.json(errorBody(msg("environment_not_found"), lang), 404);
  return c.json({ phase: v.phase, error: v.error ? render(v.error, lang) : null });
});
