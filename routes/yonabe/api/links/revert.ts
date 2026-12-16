// 元の No project の会話に戻す。2回呼んでも同じ結果になる
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { isLinkId } from "../../../../lib/links";
import { errorBody, msg, pickLang } from "../../../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const body = (await c.req.json().catch(() => null)) as { id?: unknown } | null;
  if (!isLinkId(body?.id)) return c.json(errorBody(msg("link_not_found"), lang), 404);
  const r = await workspace().revertLink(body.id);
  return r.ok ? c.json(r) : c.json(errorBody(r.error, lang), 404);
});
