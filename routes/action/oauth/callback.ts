import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { browserOf, callbackUrl } from "../../../lib/connect-flow";
import { legacyCallbackUrl } from "../../../lib/legacy-names";
import { connectFailedPage } from "../../../lib/link-page";
import { pickLang, render } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const q = new URL(c.req.url).searchParams;
  c.header("cache-control", "no-store");
  c.header("referrer-policy", "no-referrer");
  const r = await workspace().finishMcp({
    state: q.get("state"),
    code: q.get("code"),
    iss: q.get("iss"),
    error: q.get("error"),
    browser: browserOf(c.req.header("cookie")),
    redirectUri: legacyCallbackUrl(c.originalUrl()) ?? callbackUrl(c.req.url),
  });
  if (r.ok) return c.redirect(`/action#mcp=${r.server.name}`, 303);
  c.header("vary", "accept-language");
  c.header("x-frame-options", "DENY");
  c.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  return c.html(connectFailedPage(r.error.code, render(r.error, lang), lang), 400);
});
