// scripts/routing-check.sh が使う中継。1つのホスト名で、t3 serve を2台へ振り分ける。行き先、止まった台の画面、画面に足すものは、Worker と同じ lib/relay.ts の relay() と plan() が決める
//   bun scripts/routing-relay.ts <中継の port> <main だけの中継の port> <偽の Messages API の port> <記録.jsonl> <台>...
//   台は <名前>=<port>:<bearer のファイル>（t3 が動いている台）か <名前>=stopped:<environmentId>（止まっている台）。動いている1台目を main とする
// main だけの中継は、台帳の environments に main しか無い導入と同じに応答する。偽の Messages API も一緒に立てるので、Anthropic に届かず、課金されない
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { CHAT_PATH, chatScript } from "../lib/chat-script";
import type { Environments } from "../lib/fleet";
import { crossOrigin, isWebSocket, upstreamRequest } from "../lib/proxy";
import { plan, relay, type RelayDeps } from "../lib/relay";
import { ENV_HEADER, ENV_QUERY, isEnvironmentId, route, withEnvironment, withoutMark } from "../lib/routing";
import { T3_CLIENT_DIR, type Assets } from "../lib/t3-client";
import { ensureT3Client } from "./t3-client";

type Live = { name: string; port: number; bearer: string; env: string };
type Peer = { target: Live | null; path: string; protocol: string; up?: WebSocket; queue: (string | Uint8Array<ArrayBuffer>)[] };
type Marks = { header: string | null; query: string | null };

const [port, soloPort, modelPort, logFile, ...specs] = process.argv.slice(2);
const live: Live[] = [];
const stopped = new Map<string, string>();
for (const spec of specs) {
  const down = /^(\w+)=stopped:(.+)$/.exec(spec);
  const up = /^(\w+)=(\d+):(.+)$/.exec(spec);
  if (down && isEnvironmentId(down[2])) stopped.set(down[2], down[1]);
  else if (up) {
    const [, name, at, file] = up;
    const { environmentId } = (await (await fetch(`http://127.0.0.1:${at}/.well-known/t3/environment`)).json()) as { environmentId: string };
    live.push({ name, port: Number(at), bearer: readFileSync(file, "utf8").trim(), env: environmentId });
  } else throw new Error(`unknown spec: ${spec}`);
}
const main = live[0];
await ensureT3Client();
const T3_DIR = new URL(`../public${T3_CLIENT_DIR}`, import.meta.url).pathname;
/** Worker の c.env.ASSETS の代わり。relay() が lock にある道だけを渡す */
const assets: Assets = {
  fetch: async (path) => {
    const file = Bun.file(T3_DIR + path);
    return (await file.exists()) ? new Response(file, { headers: { "content-type": file.type } }) : new Response(null, { status: 404 });
  },
};
const byId = new Map(live.map((t, i) => [i === 0 ? "main" : t.name, t]));
const nameOf = (id: string) => byId.get(id)?.name ?? id;
const everyone: Environments = Object.fromEntries([...[...byId].map(([id, t]) => [t.env, id]), ...stopped]);
const mainOnly: Environments = { [main.env]: "main" };
const woken = new Set<string>();

writeFileSync(logFile, "");
const log = (entry: Record<string, unknown>) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
const open = new Set<ServerWebSocket<Peer>>();
let pageDelay = 0;

const marks = (req: Request): Marks => ({ header: req.headers.get(ENV_HEADER), query: new URL(req.url).searchParams.get(ENV_QUERY) });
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
  const page = SELFTEST.replaceAll("OTHER_ORIGIN", `http://${url.hostname}:${modelPort}`).replaceAll("ENV", main.env);
  return withEnvironment(req, new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }), main.env);
}

/** 止まった台の画面が読む口（routes/action/api/environments/）の代わり。「起こす」を押すと、台帳が台を数え始め、見る口は running を返す */
function unitApi(req: Request, url: URL, envs: Environments): Response {
  const [env, action = ""] = url.pathname.slice("/action/api/environments/".length).split("/");
  const name = Object.hasOwn(envs, env) ? stopped.get(env) : undefined;
  const headers = { "cache-control": "no-store" };
  if (!name) return Response.json({ code: "environment_not_found" }, { status: 404, headers });
  if (req.method === "POST" && action === "start") {
    woken.add(name);
    log({ unit: "start", to: name });
    return Response.json({ ok: true }, { headers });
  }
  if (req.method !== "GET" || action) return Response.json({ code: "environment_not_found" }, { status: 404, headers });
  const phase = woken.has(name) ? "running" : "stopped";
  log({ unit: "view", to: name, phase });
  return Response.json({ phase, error: null }, { headers });
}

/** 台帳と台の Durable Object の代わり。起こした止まった台は台帳に数えるが、t3 には届かないので、中継は起動中の画面を返す */
function depsFor(envs: Environments, seen: { left?: Marks }): RelayDeps {
  const sandbox = (id: string) => {
    const t = byId.get(id);
    if (!t) throw new Error(`the relay asked for the container of ${id}`);
    return {
      running: async () => true,
      fetch: async (_: number, up: Request) => {
        seen.left = marks(up);
        const inner = new URL(up.url);
        up.headers.set("accept-encoding", "identity");
        return fetch(`http://127.0.0.1:${t.port}${inner.pathname}${inner.search}`, { method: up.method, headers: up.headers, body: up.body, redirect: "manual", duplex: "half" } as RequestInit);
      },
    };
  };
  return {
    lang: "en",
    ledger: {
      relayInfo: async () => ({ main: { bearer: main.bearer }, environments: envs, up: Object.values(envs).filter((id) => id !== "main" && (byId.has(id) || woken.has(id))) }),
      environmentView: async () => null,
      suspect: async () => void log({ suspect: "main" }),
    },
    transcript: async () => null,
    unit: (id) => ({ unitAccess: async () => (byId.has(id) ? { bearer: byId.get(id)!.bearer } : null), unitSuspect: async () => void log({ suspect: id }) }),
    sandbox: async (id) => sandbox(id),
    assets,
  };
}

const websocket: WebSocketHandler<Peer> = {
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
};

function serve(listen: number, envs: Environments, tag: Record<string, string>) {
  Bun.serve<Peer, never>({
    port: listen,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      const protocol = (req.headers.get("sec-websocket-protocol") ?? "").split(",")[0].trim();
      const upgrade = (target: Live | null, path: string) =>
        server.upgrade(req, { data: { target, path, protocol, queue: [] }, ...(protocol ? { headers: { "sec-websocket-protocol": protocol } } : {}) }) ? undefined : new Response(null, { status: 400 });
      if (url.pathname.startsWith("/__check/")) return isWebSocket(req) ? upgrade(null, url.search) : check(req, url);
      // Worker の middleware/01.access.ts と同じ Origin の検査。無いと、sandbox の文書（Origin: null）の要求が、本番と違って通る
      if (crossOrigin(req)) return log({ method: req.method, path: url.pathname, refused: "cross-origin", origin: req.headers.get("origin") }), new Response("cross-origin request refused", { status: 403 });
      if (url.pathname === CHAT_PATH) return new Response(chatScript("en").body, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      if (url.pathname.startsWith("/action/api/links")) return Response.json({ hidden: [] });
      if (url.pathname.startsWith("/action/api/environments/")) return unitApi(req, url, envs);

      if (req.headers.get("sec-fetch-dest") === "document") await Bun.sleep(pageDelay);
      const by = route(req, { has: (env) => Object.hasOwn(envs, env) });
      const p = plan(req, envs);
      const id = p.to === "main" ? "main" : p.to === "unit" ? p.id : null;
      const entry = { ...tag, method: req.method, path: url.pathname, dest: req.headers.get("sec-fetch-dest"), ws: isWebSocket(req), to: id && nameOf(id), by: by.to === "entry" ? "entry" : by.by };
      const target = id ? byId.get(id) : undefined;
      // Bun は 101 の Response を返せない。t3 へつなぐ WebSocket だけは relay() を通さず、plan() の行き先へ upgrade する
      if (isWebSocket(req) && target) {
        const up = upstreamRequest(withoutMark(req), target.bearer);
        const inner = new URL(up.url);
        return log({ ...entry, left: marks(up) }), upgrade(target, inner.pathname + inner.search);
      }
      const seen: { left?: Marks } = {};
      const res = await relay(req, depsFor(envs, seen));
      const unitPage = res.status !== 200 && (res.headers.get("content-type") ?? "").startsWith("text/html");
      const phase = unitPage ? (/data-unit-phase="(\w+)"/.exec(await res.clone().text())?.[1] ?? null) : undefined;
      log({ ...entry, status: res.status, ...(unitPage ? { phase } : {}), ...seen });
      return res;
    },
    websocket,
  });
}

serve(Number(port), everyone, {});
serve(Number(soloPort), mainOnly, { relay: "main-only" });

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
