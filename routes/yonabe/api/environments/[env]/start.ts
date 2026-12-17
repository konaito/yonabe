// 止まった台の画面の「起こす」。台数と月の時間の上限に当たれば、起こさずに理由を返す
import { defineHandler } from "void";
import { workspace } from "../../../../../durable-objects/workspace";
import { errorBody, msg, pickLang } from "../../../../../lib/messages";
import { isEnvironmentId } from "../../../../../lib/routing";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const env = c.req.param("env") ?? "";
  if (!isEnvironmentId(env)) return c.json(errorBody(msg("environment_not_found"), lang), 404);
  const r = await workspace().startEnvironment(env);
  if (r.ok) return c.json({ ok: true });
  const body = errorBody(r.error, lang);
  return c.json(body, body.code === "environment_not_found" ? 404 : 409);
});
