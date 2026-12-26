// 01.access の後ろに置く。古い道でも、Access の検査と別のサイトからの要求の検査を先に通す
import { defineMiddleware } from "void";
import { legacyRoute } from "../lib/legacy-names";

export default defineMiddleware(async (c, next) => {
  if (c.isRewritten()) return next();
  const old = legacyRoute(c.req.raw);
  if (!old) return next();
  return old.move ? c.redirect(old.to, 302) : c.rewrite(old.to);
});
