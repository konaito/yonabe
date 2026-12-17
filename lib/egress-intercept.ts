// Sandbox の Durable Object が、コンテナを start する前に、GitHub と Anthropic への HTTPS を Worker の入口へ回す。
// Void 1.16 が作る Sandbox のクラスは `class <className> extends VoidPlatformSandbox {}` だけで、差し込む口が無い。
// そこで VoidPlatformSandbox の beforeStart を包む。HTTPS の intercept は start の前に登録しないと、
// コンテナの CA のファイル（EGRESS_CA）ができない（Cloudflare の outbound-traffic の文書）。
// 包めていないと CA が無いので、起動の途中の trustEgressCa が失敗して止まる（test/egress.test.ts も形を見る）
import { VoidPlatformSandbox } from "void/sandbox";
import { EGRESS_HOSTS, egressProps } from "./egress";
import { MCP_GATEWAY_HOST } from "./mcp-servers";

export const EGRESS_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

type SandboxThis = {
  ctx: DurableObjectState & { exports: { default: (o: { props: Record<string, unknown> }) => Fetcher } };
};
type Proto = { beforeStart(this: SandboxThis): Promise<void> };

const proto = VoidPlatformSandbox.prototype as unknown as Proto & { __yonabeEgress?: true };
if (!proto.__yonabeEgress) {
  const original = proto.beforeStart;
  proto.beforeStart = async function (this: SandboxThis) {
    await original.call(this);
    const container = this.ctx.container;
    if (!container) throw new Error("Sandbox container binding is missing");
    const name = this.ctx.id?.name;
    console.log(JSON.stringify({ egress: "intercept", container: name ?? null }));
    const handler = this.ctx.exports.default({ props: egressProps(name) });
    for (const host of [...EGRESS_HOSTS, MCP_GATEWAY_HOST]) await container.interceptOutboundHttps(host, handler);
  };
  proto.__yonabeEgress = true;
}
