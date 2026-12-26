// つないだ会話の確認画面。戻すのは POST だけで、GET では何も変えない
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { linkPage } from "../../../lib/link-page";
import { isLinkId, publicLink } from "../../../lib/links";
import { msg, pickLang, render } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const id = c.req.param("id");
  const l = isLinkId(id) ? await workspace().link(id) : null;
  c.header("cache-control", "no-store");
  c.header("vary", "accept-language");
  if (!l) return c.text(render(msg("link_not_found"), lang), 404);
  c.header("x-frame-options", "DENY");
  c.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  // no-referrer だと、フォームの POST の Origin が null になり、別のサイトからの要求として断られる
  c.header("referrer-policy", "same-origin");
  return c.html(linkPage(publicLink(l, lang), lang));
});

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const id = c.req.param("id");
  const r = isLinkId(id) ? await workspace().revertLink(id) : null;
  return r?.ok ? c.redirect(r.path, 303) : c.text(render(msg("link_not_found"), lang), 404);
});
