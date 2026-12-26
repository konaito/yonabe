// scripts/egress-quiet-check.sh がコンテナの中で root で立てる、偽の api.anthropic.com と GitHub。
// 届いた要求を lib/egress.ts の relay() にそのまま渡し、Worker と同じ判断で断る。relay() が送り直す先の fetch だけを偽物にし、
// Anthropic にも GitHub にも出さない。中継しないホスト（Datadog など）は、本番ではコンテナから直接出るので、記録して 200 を返す。
//   bun build --target node で1つにまとめ、node upstream.mjs <証明書> <鍵> <記録のファイル> で動かす
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { EGRESS_HOSTS, relay, type EgressSecrets } from "../../lib/egress";

const [cert, key, out] = process.argv.slice(2);
const claude: EgressSecrets["claude"] =
  process.env.EQ_AUTH === "api-key"
    ? { kind: "api-key", value: "sk-ant-api03-" + "fake".repeat(20) }
    : { kind: "setup-token", value: "sk-ant-oat01-" + "fake".repeat(20) };
const secrets: EgressSecrets = { claude, github: [] };
const log = (v: Record<string, unknown>) => appendFileSync(out, JSON.stringify({ t: Date.now(), ...v }) + "\n");
console.warn = (...a: unknown[]) => log({ warn: a.map(String).join(" ") });
// Workers と違い、node の Request は本文が stream のとき duplex を求める
const NodeRequest = globalThis.Request;
globalThis.Request = class extends NodeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, init?.body ? ({ ...init, duplex: "half" } as RequestInit) : init);
  }
} as typeof Request;

const sse = (model: string) =>
  [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_fake",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", { type: "message_stop" }],
  ]
    .map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)
    .join("");

globalThis.fetch = (async (input: Request) => {
  const path = new URL(input.url).pathname;
  if (path === "/v1/messages") {
    const body = JSON.parse((await input.text()) || "{}") as { stream?: boolean; model?: string };
    const model = body.model ?? "claude-haiku-5-5";
    if (body.stream) return new Response(sse(model), { headers: { "content-type": "text/event-stream" } });
    return Response.json({
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    });
  }
  if (path === "/v1/messages/count_tokens") return Response.json({ input_tokens: 10 });
  return Response.json({ type: "error", error: { type: "not_found_error", message: "fake upstream" } }, { status: 404 });
}) as typeof fetch;

createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
  const host = (req.headers.host ?? "").replace(/:443$/, "");
  const url = new URL(`https://${host}${req.url}`);
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const credential = `${headers.get("x-api-key") ?? ""} ${headers.get("authorization") ?? ""}`;
  const auth = credential.includes("action-placeholder") ? "placeholder" : credential.trim() ? "other" : "none";
  const entry = { host, method: req.method, path: url.pathname, query: url.search !== "", auth, beta: headers.get("anthropic-beta") ?? undefined };
  let r: Response;
  try {
    if ((EGRESS_HOSTS as readonly string[]).includes(host)) {
      const body = chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined;
      r = await relay(new Request(url, { method: req.method, headers, body }), { container: null }, async () => secrets);
      log({ ...entry, outcome: r.status === 403 ? "refused" : "relayed", status: r.status });
    } else {
      r = Response.json({});
      log({ ...entry, outcome: "direct", status: 200 });
    }
  } catch (e) {
    log({ ...entry, outcome: "error", error: String(e) });
    r = new Response("fake upstream error", { status: 500 });
  }
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
})
  .on("tlsClientError", (e, socket) => log({ tlsError: String(e.message), servername: (socket as { servername?: string }).servername }))
  .listen(443, "127.0.0.1", () => log({ ready: true }));
