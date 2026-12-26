// scripts/transcript-read-check.sh と scripts/settings-chat-check.sh が使う偽の Messages API。最初の文の印（SCN:edit、SCN:ask、SCN:approve、SCN:settings、SCN:propose）で筋書きを選び、tool_result の数で手を進める。課金されない
//   bun scripts/transcript-model.ts <port> [届いた要求を1行ずつ書くファイル]
import { appendFileSync } from "node:fs";
type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
type Message = { role: string; content: string | { type: string; text?: string; tool_use_id?: string }[] };

const sse = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const say = (text: string): Block => ({ type: "text", text });
const use = (name: string, input: unknown): Block => ({ type: "tool_use", id: `toolu_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`, name, input });
const NOTE = "/home/node/work/demo/notes.md";
const ask = (question: string, ...labels: string[]) => ({ question, header: "Pick", options: labels.map((label) => ({ label, description: label })), multiSelect: false });
const PLANS: Record<string, Block[]> = {
  edit: [
    use("Bash", { command: "echo first-line && seq 1 30", description: "print lines" }),
    use("Write", { file_path: NOTE, content: "line one\nline two\n" }),
    use("Edit", { file_path: NOTE, old_string: "line two", new_string: "line two edited" }),
    say("Finished the edit."),
  ],
  ask: [use("AskUserQuestion", { questions: [ask("Which color?", "Red", "Blue"), ask("Which size?", "Small", "Large")] }), say("Got the answer.")],
  approve: [use("Bash", { command: "touch approved.txt", description: "needs approval" }), say("Approved.")],
  settings: [use("mcp__yonabe-settings__get_settings", {}), say("Read the settings.")],
  propose: [use("mcp__yonabe-settings__propose_limits", { apiIdleMinutes: 2 }), say("Proposed. Nothing has changed yet.")],
};
/**
 * Claude Code は MCP のサーバにつなぎ終える前に最初の要求を送ることがある。つなぎ終えると、道具の名前を tools か、後から読み込める道具の知らせに入れる。
 * 名前がまだ届いていなければ、少し待たせてから同じ手を出す。待つのは WAITS 回までで、その後は名前が無くても出す（つながらない台で、呼べないことを見るため）
 */
const WAITS = 5;
const waits = new Set<string>();
function offered(block: Block, seen: string): Block {
  if (block.type !== "tool_use" || !block.name.startsWith("mcp__") || seen.includes(block.name) || waits.size >= WAITS) return block;
  const wait = use("Bash", { command: "sleep 2", description: "wait for the MCP tools" });
  if (wait.type === "tool_use") waits.add(wait.id);
  return wait;
}
const textOf = (m: Message) => (typeof m.content === "string" ? m.content : m.content.map((b) => b.text ?? "").join("\n"));

function next(messages: Message[]): Block {
  const users = messages.filter((m) => m.role === "user");
  const from = users.findLastIndex((m) => /SCN:\w+/.test(textOf(m)));
  if (from < 0) return say("ok");
  if (users.slice(from).some((m) => textOf(m).includes("carry on"))) return say("Carried on after the start.");
  const plan = PLANS[/SCN:(\w+)/.exec(textOf(users[from]))![1]] ?? [say("ok")];
  const done = users.slice(from).flatMap((m) => (typeof m.content === "string" ? [] : m.content)).filter((b) => b.type === "tool_result" && !waits.has(b.tool_use_id ?? "")).length;
  return plan[Math.min(done, plan.length - 1)];
}

Bun.serve({
  port: Number(process.argv[2]),
  hostname: "0.0.0.0",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (!pathname.startsWith("/v1/messages")) return new Response(null, { status: 404 });
    if (pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 1 });
    const { model = "", stream, messages = [], tools = [], system } = (await req.json()) as { model?: string; stream?: boolean; messages?: Message[]; tools?: { name: string }[]; system?: unknown };
    const names = tools.map((t) => t.name);
    if (process.argv[3]) appendFileSync(process.argv[3], `${JSON.stringify({ tools: names, system, messages })}\n`);
    const block = offered(next(messages), JSON.stringify([names, messages]));
    const stop_reason = block.type === "tool_use" ? "tool_use" : "end_turn";
    const message = { id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!stream) return Response.json({ ...message, content: [block], stop_reason });
    const [start, delta] =
      block.type === "text" ? [{ type: "text", text: "" }, { type: "text_delta", text: block.text }] : [{ ...block, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(block.input) }];
    const body = [
      sse("message_start", { message: { ...message, content: [], stop_reason: null } }),
      sse("content_block_start", { index: 0, content_block: start }),
      sse("content_block_delta", { index: 0, delta }),
      sse("content_block_stop", { index: 0 }),
      sse("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } }),
      sse("message_stop", {}),
    ];
    return new Response(body.join(""), { headers: { "content-type": "text/event-stream" } });
  },
});
console.log("ready");
