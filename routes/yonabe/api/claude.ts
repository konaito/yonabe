// Claude の認証の情報（API キーか setup-token）の保存と削除。値は返さない、ログに出さない、エラーの文にも入れない
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { checkClaudeAuth, parseClaudeAuth } from "../../../lib/claude-auth";
import { errorBody, pickLang } from "../../../lib/messages";

export const PUT = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
  const auth = parseClaudeAuth(body?.value);
  if ("error" in auth) return c.json(errorBody(auth.error, lang), 400);
  const checked = await checkClaudeAuth(auth);
  if (!checked.ok) return c.json(errorBody(checked.error, lang), 400);
  await workspace().setKey(auth);
  return c.json({ ok: true, kind: auth.kind });
});

export const DELETE = defineHandler(async (c) => {
  await workspace().deleteKey();
  return c.json({ ok: true });
});
