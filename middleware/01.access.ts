// 全部の経路の手前で、Access の JWT と、別のサイトからの要求を確かめる。判断は lib/access.ts と lib/proxy.ts
import { defineMiddleware } from "void";
import { inspect, isMcpPath, isRunsPath, type AccessEnv } from "../lib/access";
import { crossOrigin, foreignOrigin } from "../lib/proxy";

declare module "void" {
  interface CloudContextVariables {
    /** Access のログインか Managed OAuth で、本人と分かった要求か。サービストークンなら false */
    person: boolean;
  }
}

export default defineMiddleware(async (c, next) => {
  const v = await inspect(c.req.raw, c.env as AccessEnv);
  if (v.no) return c.text(v.no.text, v.no.status, v.no.headers);
  c.set("person", v.person);
  // /api/runs は Cookie でなく API トークン（Authorization）で認証するので、別のサイトのページからは送れない
  const path = new URL(c.req.url).pathname;
  const foreign = isMcpPath(path) ? foreignOrigin(c.req.raw) : !path.startsWith("/__void/") && !isRunsPath(path) && crossOrigin(c.req.raw);
  if (foreign) return c.text("cross-origin request refused", 403);
  return next();
});
