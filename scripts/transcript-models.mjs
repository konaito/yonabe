// 偽の Messages API（9901）と Responses API（9988）。scripts/transcript-check.ts がコンテナの中で動かす。Anthropic と OpenAI には出ない。
// トークンは偽物で、写しで伏せられることを見るためにある。目印は printf で組み、コマンドの文には出さない。出力が写ったことを文と見分けるため
import { createServer } from "node:http";

const DIR = "/home/node/work/demo";
const LONG = "alpha branch commit deploy ".repeat(1200);
const id = (p) => `${p}_${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
const textOf = (c) => (typeof c === "string" ? c : (c ?? []).map((b) => b.text ?? "").join("\n"));
const body = async (req) => {
  let b = "";
  for await (const c of req) b += c;
  return b ? JSON.parse(b) : {};
};

const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const tool = (name, input) => ({ type: "tool_use", id: id("toolu"), name, input });
const say = (text) => ({ type: "text", text });
const CLAUDE = [
  () => [say("Starting."), tool("Bash", { command: `printf 'claude-%s gh%s_%s\\n' output p FAKE0000 && seq 1 2000`, description: "print" })],
  () => [tool("Write", { file_path: `${DIR}/claude.md`, content: "claude-line-one\n" })],
  () => [tool("Agent", { description: "sub check", prompt: "SUB: reply", subagent_type: "general-purpose" })],
  () => [say(`Claude final answer. ${LONG}`)],
];
function anthropic(blocks, model) {
  const stop = blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
  let s = sse("message_start", { message: { id: id("msg"), type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    const text = b.type === "text";
    s += sse("content_block_start", { index, content_block: text ? { type: "text", text: "" } : { ...b, input: {} } });
    s += sse("content_block_delta", { index, delta: text ? { type: "text_delta", text: b.text } : { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    s += sse("content_block_stop", { index });
  });
  return s + sse("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }) + sse("message_stop", {});
}
createServer(async (req, res) => {
  if (!req.url.startsWith("/v1/messages")) return res.writeHead(404).end();
  const j = await body(req);
  if (req.url.includes("count_tokens")) return res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
  const msgs = j.messages ?? [];
  const said = msgs.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
  const step = msgs.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").length;
  const blocks = said.includes("SCN:main") && (j.tools ?? []).length ? CLAUDE[Math.min(step, CLAUDE.length - 1)]() : [say(said.includes("SUB:") ? "sub agent answer" : "ok")];
  if (j.stream) return res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropic(blocks, j.model));
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: id("msg"), type: "message", role: "assistant", model: j.model, content: blocks, stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
}).listen(9901, "127.0.0.1");

const code = (js) => `await (async () => { ${js} })();`;
const PATCH = "*** Begin Patch\n*** Add File: codex.md\n+codex-line-one\n*** End Patch\n";
const CODEX = [
  code(`text(JSON.stringify(await tools.exec_command({ cmd: "printf codex-%s output && seq 1 400" })).slice(0, 4000));`),
  code(`text(JSON.stringify(await tools.apply_patch(${JSON.stringify(PATCH)})).slice(0, 2000));`),
  // ターンが終わった後に終わるコマンド。写した後に項目が変わる
  code(`text(JSON.stringify(await tools.exec_command({ cmd: "sleep 25; printf codex-late-%s output", yield_time_ms: 1000 })).slice(0, 2000));`),
];
createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url.includes("/responses")) return res.writeHead(200, { "content-type": "application/json" }).end('{"object":"list","data":[],"models":[]}');
  const j = await body(req);
  const input = j.input ?? [];
  const step = input.filter((x) => /_output$/.test(x.type ?? "")).length;
  const js = JSON.stringify(input).includes("SCN:main") && !j.text?.format?.schema ? CODEX[step] : undefined;
  const item = js
    ? { id: id("ctc"), type: "custom_tool_call", status: "completed", call_id: id("call"), namespace: "functions", name: "exec", input: js }
    : { id: id("msg"), type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: `Codex final answer. ${LONG}`, annotations: [] }] };
  const response = { id: id("resp"), object: "response", output: [] };
  const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    sse("response.created", { response: { ...response, status: "in_progress" } }) +
      sse("response.output_item.added", { output_index: 0, item }) +
      sse("response.output_item.done", { output_index: 0, item }) +
      sse("response.completed", { response: { ...response, status: "completed", output: [item], usage } }),
  );
}).listen(9988, "127.0.0.1");
