// コンテナから GitHub と Anthropic へ出る要求を、Access の検査より前に受けて中継する（lib/egress.ts）。
// Sandbox の Durable Object が intercept に渡した入口だけが props を持つ。外から来た要求は props が無いので次へ回る
import { defineMiddleware } from "void";
import { workspace } from "../durable-objects/workspace";
import { relay } from "../lib/egress";
import { EGRESS_PROP } from "../lib/egress-intercept";

function fromSandbox(c: { executionCtx: unknown }): boolean {
  try {
    return (c.executionCtx as { props?: Record<string, unknown> } | undefined)?.props?.[EGRESS_PROP] === 1;
  } catch {
    return false;
  }
}

export default defineMiddleware(async (c, next) => {
  if (!fromSandbox(c)) return next();
  return relay(c.req.raw, () => workspace().egressSecrets());
});
