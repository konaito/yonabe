import { defineHandler } from "void";
import { pickLang } from "../../lib/messages";
import { page } from "../../lib/page";

export const GET = defineHandler((c) => {
  c.header("cache-control", "no-store");
  c.header("x-frame-options", "DENY");
  c.header("referrer-policy", "no-referrer");
  c.header("vary", "accept-language");
  return c.html(page(pickLang(c.req.header("accept-language"))));
});
