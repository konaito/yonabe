import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { browserCookie, callbackUrl } from "../../../../lib/connect-flow";
import { parseClient, parseName, parseUrl } from "../../../../lib/mcp-servers";
import { errorBody, pickLang } from "../../../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as { name?: unknown; url?: unknown; clientId?: unknown; clientSecret?: unknown; clientFrom?: unknown } | null;
  const name = parseName(body?.name);
  if (typeof name !== "string") return c.json(errorBody(name.error, lang), 400);
  const url = parseUrl(body?.url);
  if (typeof url !== "string") return c.json(errorBody(url.error, lang), 400);
  const client = parseClient(body?.clientId, body?.clientSecret);
  if (client && "error" in client) return c.json(errorBody(client.error, lang), 400);
  const clientFrom = body?.clientFrom === undefined ? null : parseName(body.clientFrom);
  if (clientFrom !== null && typeof clientFrom !== "string") return c.json(errorBody(clientFrom.error, lang), 400);
  const browser = browserCookie(c.req.url, c.req.header("cookie"));
  const r = await workspace().connectMcp({ name, url, redirectUri: callbackUrl(c.req.url), browser: browser.id, client, clientFrom });
  c.header("cache-control", "no-store");
  if (!r.ok) return c.json({ ok: false, ...errorBody(r.error, lang) }, 400);
  c.header("set-cookie", browser.header);
  return c.json(r);
});
