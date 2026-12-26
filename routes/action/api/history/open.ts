// 履歴の1件を開く。止まっていれば起こす。動いていれば t3 の画面の道を返し、画面がそこへ移る
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { errorBody, msg, pickLang } from "../../../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as { threadId?: unknown } | null;
  const id = typeof body?.threadId === "string" ? body.threadId : "";
  if (!/^[A-Za-z0-9:._-]{1,200}$/.test(id)) return c.json(errorBody(msg("thread_id_invalid"), lang), 400);
  const r = await workspace().openSession(id);
  return r.ok ? c.json(r, 200) : c.json({ ...r, ...errorBody(r.error, lang) }, 409);
});
