// scripts/routing-check.sh が使う中継。1つのホスト名で、t3 serve を2台へ振り分ける。決め方と足すスクリプトは、Worker と同じ lib/ の関数を使う
//   bun scripts/routing-relay.ts <中継の port> <偽の Messages API の port> <記録.jsonl> <名前=port:bearer のファイル>...
// 1台目を入口とする。偽の Messages API も一緒に立てるので、Anthropic に届かず、課金されない
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { CHAT_PATH, chatScript, isAppPage, withChatScript } from "../lib/chat-script";
import { downstreamResponse, isWebSocket, upstreamRequest } from "../lib/proxy";
import { ENV_HEADER, ENV_QUERY, route, withEnvironment, withoutMark } from "../lib/routing";

type Target = { name: string; port: number; bearer: string; env: string };
type Peer = { target: Target | null; path: string; protocol: string; up?: WebSocket; queue: (string | Uint8Array<ArrayBuffer>)[] };

const [port, modelPort, logFile, ...specs] = process.argv.slice(2);
const targets = await Promise.all(
  specs.map(async (spec: string): Promise<Target> => {
    const [, name, at, file] = /^(\w+)=(\d+):(.+)$/.exec(spec)!;
    const { environmentId } = (await (await fetch(`http://127.0.0.1:${at}/.well-known/t3/environment`)).json()) as { environmentId: string };
    return { name, port: Number(at), bearer: readFileSync(file, "utf8").trim(), env: environmentId };
  }),
);
const byEnv = new Map(targets.map((t) => [t.env, t]));
writeFileSync(logFile, "");
const log = (entry: Record<string, unknown>) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
const open = new Set<ServerWebSocket<Peer>>();
let pageDelay = 0;

const marks = (req: Request) => ({ header: req.headers.get(ENV_HEADER), query: new URL(req.url).searchParams.get(ENV_QUERY) });
const echo = async (req: Request) => ({ method: req.method, ...marks(req), referer: req.headers.get("referer"), custom: req.headers.get("x-a"), body: await req.text() });
const SELFTEST = readFileSync(new URL("./routing-selftest.html", import.meta.url), "utf8");

/** 検査のための口。t3 へは流さない */
async function check(req: Request, url: URL): Promise<Response> {
  const name = url.pathname.slice("/__check/".length);
  if (name === "echo") return Response.json(await echo(req));
  if (name === "slow") return Bun.sleep(5000).then(() => new Response("late"));
  if (name === "late" || name === "result") {
    log({ check: name, from: url.searchParams.get("from"), ...(await echo(req)) });
    return new Response(null, { status: 204 });
  }
  if (name === "delay") return Response.json((pageDelay = Number(url.searchParams.get("ms"))));
  if (name === "drop") {
    const hit = [...open].filter((ws) => ws.data.target?.name === url.searchParams.get("to"));
    for (const ws of hit) ws.close(1012, "check");
    log({ drop: url.searchParams.get("to"), n: hit.length });
    return Response.json(hit.length);
  }
  if (name !== "selftest") return new Response("", { headers: { "content-type": "text/html" } });
  const page = SELFTEST.replaceAll("OTHER_ORIGIN", `http://${url.hostname}:${modelPort}`).replaceAll("ENV", targets[0].env);
  return withEnvironment(req, new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }), targets[0].env);
}

Bun.serve<Peer, never>({
  port: Number(port),
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req, server) {
    const url = new URL(req.url);
    const protocol = (req.headers.get("sec-websocket-protocol") ?? "").split(",")[0].trim();
    const upgrade = (target: Target | null, path: string) =>
      server.upgrade(req, { data: { target, path, protocol, queue: [] }, ...(protocol ? { headers: { "sec-websocket-protocol": protocol } } : {}) }) ? undefined : new Response(null, { status: 400 });
    if (url.pathname.startsWith("/__check/")) return isWebSocket(req) ? upgrade(null, url.search) : check(req, url);
    if (url.pathname === CHAT_PATH) return new Response(chatScript("en").body, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    if (url.pathname.startsWith("/yonabe/api/links")) return Response.json({ hidden: [] });

    if (req.headers.get("sec-fetch-dest") === "document") await Bun.sleep(pageDelay);
    const to = route(req, byEnv);
    const target = to.to === "container" ? byEnv.get(to.env)! : to.to === "entry" ? targets[0] : null;
    const entry = { method: req.method, path: url.pathname, dest: req.headers.get("sec-fetch-dest"), ws: isWebSocket(req), to: target?.name ?? null, by: to.to === "entry" ? "entry" : to.by };
    if (!target) return log({ ...entry, status: 404 }), new Response("no such container", { status: 404 });

    const up = upstreamRequest(withoutMark(req), target.bearer);
    const inner = new URL(up.url);
    const left = marks(up);
    if (isWebSocket(req)) return log({ ...entry, left }), upgrade(target, inner.pathname + inner.search);
    up.headers.set("accept-encoding", "identity");
    const res = await fetch(`http://127.0.0.1:${target.port}${inner.pathname}${inner.search}`, { method: up.method, headers: up.headers, body: up.body, redirect: "manual", duplex: "half" } as RequestInit);
    log({ ...entry, status: res.status, left });
    const out = downstreamResponse(res);
    return isAppPage(req, res) ? withChatScript(withEnvironment(req, out, target.env), "en") : out;
  },
  websocket: {
    open(ws) {
      const { target, path, protocol } = ws.data;
      if (!target) return void ws.send(JSON.stringify({ path, protocol }));
      open.add(ws);
      const up = new WebSocket(`ws://127.0.0.1:${target.port}${path}`, { headers: { authorization: `Bearer ${target.bearer}` } } as unknown as string[]);
      up.binaryType = "arraybuffer";
      ws.data.up = up;
      up.onopen = () => ws.data.queue.splice(0).forEach((m) => up.send(m));
      up.onmessage = (e) => ws.send(e.data as string | ArrayBuffer);
      up.onclose = () => ws.close(1011);
    },
    message(ws, m) {
      const { up, queue } = ws.data;
      if (up?.readyState === WebSocket.OPEN) up.send(m);
      else queue.push(m as string | Uint8Array<ArrayBuffer>);
    },
    close(ws) {
      open.delete(ws);
      ws.data.up?.close();
    },
  },
});

const sse = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const reply = (model: string, text: string) =>
  [
    sse("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
    sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    sse("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
    sse("content_block_stop", { index: 0 }),
    sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
    sse("message_stop", {}),
  ].join("");

Bun.serve({
  port: Number(modelPort),
  hostname: "0.0.0.0",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (pathname === "/__check/other") return log({ check: "other", ...(await echo(req)) }), new Response("ok", { headers: cors });
    if (!pathname.startsWith("/v1/messages")) return new Response(null, { status: 404 });
    const { model = "", stream } = (await req.json()) as { model?: string; stream?: boolean };
    if (pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 1 });
    if (stream) return new Response(reply(model, "reply from the fake model"), { headers: { "content-type": "text/event-stream" } });
    return Response.json({ id: "msg_1", type: "message", role: "assistant", model, content: [{ type: "text", text: "reply from the fake model" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  },
});
console.log("ready");
