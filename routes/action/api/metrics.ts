import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { errorBody, msg, pickLang } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const m = await workspace().metrics();
  return m ? c.json(m) : c.json(errorBody(msg("not_running"), pickLang(c.req.header("accept-language"))), 409);
});
