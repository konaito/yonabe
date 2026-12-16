import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { errorBody, pickLang } from "../../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const r = await workspace().start();
  return r.ok ? c.json(r, 202) : c.json({ ...r, ...errorBody(r.error, lang) }, 429);
});
