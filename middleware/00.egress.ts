// コンテナから GitHub と Anthropic へ出る要求を、Access の検査より前に受けて中継する（lib/egress.ts）。
// 架空のホストへの要求は、外部の MCP への中継に回す（lib/mcp-gateway.ts）。
// Sandbox の Durable Object が intercept に渡した入口だけが props を持つ。外から来た要求は props が無いので次へ回る
import { defineMiddleware } from "void";
import { workspace } from "../durable-objects/workspace";
import { egressFrom, relay, type EgressFrom } from "../lib/egress";
import { gateway } from "../lib/mcp-gateway";
import { MCP_GATEWAY_HOST } from "../lib/mcp-servers";

function fromSandbox(c: { executionCtx: unknown }): EgressFrom | null {
  try {
    return egressFrom((c.executionCtx as { props?: unknown } | undefined)?.props);
  } catch {
    return null;
  }
}

export default defineMiddleware(async (c, next) => {
  const from = fromSandbox(c);
  if (!from) return next();
  if (new URL(c.req.url).hostname === MCP_GATEWAY_HOST) return gateway(c.req.raw, from, workspace(), (p) => c.executionCtx.waitUntil(p));
  return relay(c.req.raw, from, (f) => workspace().egressSecrets(f));
});
