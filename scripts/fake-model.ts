// 偽の Messages API。scripts/startup-stages.sh が t3 のスレッドを作るときに使う。Anthropic に届かず、課金されない
//   bun scripts/fake-model.ts <port> <返事の大きさ KB>
const [port, kb] = process.argv.slice(2);
const words = ["alpha", "branch", "commit", "deploy", "error", "fixture", "graph", "handler", "index", "json", "kernel", "lambda"];
const text = () => {
  const out: string[] = [];
  for (let n = 0; n < Number(kb) * 1000; ) {
    const w = words[Math.floor(Math.random() * words.length)];
    out.push(w);
    n += w.length + 1;
  }
  return out.join(" ");
};
const sse = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const reply = (model: string, body: string) =>
  [
    sse("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
    sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: body } }),
    sse("content_block_stop", { index: 0 }),
    sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
    sse("message_stop", {}),
  ].join("");

Bun.serve({
  port: Number(port),
  hostname: "0.0.0.0",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (!pathname.startsWith("/v1/messages")) return new Response(null, { status: 404 });
    const { model = "", stream } = (await req.json()) as { model?: string; stream?: boolean };
    if (pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 1 });
    if (stream) return new Response(reply(model, text()), { headers: { "content-type": "text/event-stream" } });
    return Response.json({ id: "msg_1", type: "message", role: "assistant", model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  },
});
console.log("ready");
