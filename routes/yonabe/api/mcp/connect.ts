import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { browserCookie, callbackUrl } from "../../../../lib/connect-flow";
import { parseName, parseUrl } from "../../../../lib/mcp-servers";
import { errorBody, pickLang } from "../../../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as { name?: unknown; url?: unknown } | null;
  const name = parseName(body?.name);
  if (typeof name !== "string") return c.json(errorBody(name.error, lang), 400);
  const url = parseUrl(body?.url);
  if (typeof url !== "string") return c.json(errorBody(url.error, lang), 400);
  const browser = browserCookie(c.req.url, c.req.header("cookie"));
  const r = await workspace().connectMcp({ name, url, redirectUri: callbackUrl(c.req.url), browser: browser.id });
  c.header("cache-control", "no-store");
  if (!r.ok) return c.json({ ok: false, ...errorBody(r.error, lang) }, 400);
  c.header("set-cookie", browser.header);
  return c.json(r);
});
