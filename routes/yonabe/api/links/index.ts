// そのスレッドの対応の控え。thread を省くと、t3 の左の一覧から隠すスレッドの id。画面に足したスクリプトが読む
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { isThreadId, publicView } from "../../../../lib/links";
import { errorBody, msg, pickLang } from "../../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const thread = new URL(c.req.url).searchParams.get("thread");
  if (thread === null) return c.json({ hidden: await workspace().hiddenThreads() });
  if (!isThreadId(thread)) return c.json(errorBody(msg("thread_id_invalid"), lang), 400);
  return c.json(publicView(await workspace().linkOf(thread), lang));
});
