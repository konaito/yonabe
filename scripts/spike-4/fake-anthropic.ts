// #4 の試作でだけ使う偽の Messages API。Anthropic に届かず、課金されない
//   bun scripts/spike-4/fake-anthropic.ts <port>
const port = Number(process.argv[2] ?? 37850);
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function reply(model: string, text: string) {
  const id = `msg_fake_${Date.now()}`;
  const parts = [
    sse("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
    sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
    sse("content_block_stop", { type: "content_block_stop", index: 0 }),
    sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } }),
    sse("message_stop", { type: "message_stop" }),
  ];
  return new Response(parts.join(""), { headers: { "content-type": "text/event-stream" } });
}

Bun.serve({
  port,
  hostname: "0.0.0.0",
  async fetch(req) {
    const u = new URL(req.url);
    console.log(`${new Date().toISOString()} ${req.method} ${u.pathname}`);
    if (req.method === "POST" && u.pathname === "/v1/messages/count_tokens") return Response.json({ input_tokens: 10 });
    if (req.method === "POST" && u.pathname === "/v1/messages") {
      const body = (await req.json()) as { model?: string; stream?: boolean; system?: unknown };
      const model = body.model ?? "claude-haiku-5-5";
      const text = `fake upstream reply from ${process.env.SPIKE_LABEL ?? "spike"}`;
      if (body.stream) return reply(model, text);
      return Response.json({ id: `msg_fake_${Date.now()}`, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 8 } });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`fake anthropic on :${port}`);
