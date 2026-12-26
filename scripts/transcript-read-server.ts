// scripts/transcript-read-check.sh が使う中継。止まったコンテナの会話を、Worker と同じ lib/relay.ts の relay() から写しで読ませる
//   bun scripts/transcript-read-server.ts <中継の port> <写し.json> <コンテナ> <記録.jsonl>
// RETRY_MS=<ミリ秒> を渡すと、1日に1回のつなぎ直しをその間隔に縮める
// 写し.json は Transcript の配列で、scripts/transcript-export.mjs が本物の t3 から書き出す。「起こす」を押すと、同じコンテナを本当に起こす
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { CHAT_PATH, chatScript } from "../lib/chat-script";
import { pickLang } from "../lib/messages";
import { crossOrigin, isWebSocket, upstreamRequest } from "../lib/proxy";
import { relay, type RelayDeps } from "../lib/relay";
import { withoutMark } from "../lib/routing";
import { T3_CLIENT_DIR } from "../lib/t3-client";
import type { Transcript } from "../lib/transcript";
import { ensureT3Client } from "./t3-client";

type Peer = { up: WebSocket; queue: (string | Buffer)[] };
const [port, copiesFile, container, logFile] = process.argv.slice(2);
const copies = JSON.parse(readFileSync(copiesFile, "utf8")) as Transcript[];
const env = copies[0].env;
await ensureT3Client();
const T3_DIR = new URL(`../public${T3_CLIENT_DIR}`, import.meta.url).pathname;
writeFileSync(logFile, "");
const log = (entry: Record<string, unknown>) => appendFileSync(logFile, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);

let phase: "stopped" | "starting" | "running" = "stopped";
let failure: string | null = null;
let live: { port: string; bearer: string } | null = null;
async function sh(...args: string[]) {
  const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(" ")}: ${err.slice(0, 300)}`);
  return out.trim();
}
async function wake() {
  await sh("docker", "start", container);
  await sh("docker", "exec", container, "rm", "-f", "/tmp/agent-cloud/t3.pid");
  await sh("docker", "exec", container, "/opt/agent-cloud/start-t3.sh");
  const at = (await sh("docker", "port", container, "3780/tcp")).split("\n")[0].split(":").pop()!;
  for (let i = 0; ; i++) {
    if (await fetch(`http://127.0.0.1:${at}/`).then((r) => r.ok, () => false)) break;
    if (i > 240) throw new Error("t3 did not answer");
    await Bun.sleep(500);
  }
  live = { port: at, bearer: await sh("docker", "exec", container, "t3", "auth", "session", "issue", "--token-only", "--ttl", "1h", "--label", "check") };
  phase = "running";
}

const deps = (lang: RelayDeps["lang"], asked: string[]): RelayDeps => ({
  lang,
  ledger: {
    relayInfo: async () => (asked.push("ledger"), { main: live && { bearer: live.bearer }, environments: { [env]: "main" }, up: [] }),
    environmentView: async () => ({ phase }),
    suspect: async () => void asked.push("suspect"),
  },
  unit: (id) => {
    throw new Error(`the relay asked for the unit ${id}`);
  },
  sandbox: async () => {
    asked.push("container");
    return {
      running: async () => live !== null,
      fetch: async (_, up) => {
        const inner = new URL(up.url);
        up.headers.set("accept-encoding", "identity");
        return fetch(`http://127.0.0.1:${live!.port}${inner.pathname}${inner.search}`, { method: up.method, headers: up.headers, body: up.body, redirect: "manual", duplex: "half" } as RequestInit);
      },
    };
  },
  assets: {
    fetch: async (path) => {
      const file = Bun.file(T3_DIR + path);
      return (await file.exists()) ? new Response(file, { headers: { "content-type": file.type } }) : new Response(null, { status: 404 });
    },
  },
  transcript: async (e, thread) => (asked.push("copy"), copies.find((t) => t.env === e && t.thread === thread) ?? null),
});

/** 組み替えていない写し。t3 の公式の /guest が、自分で編集の diff を出すようになったかを見る */
function official(url: URL): Response | null {
  const share = url.searchParams.get("share") ?? "";
  if (!share.startsWith("official.")) return null;
  const t = copies.find((x) => x.thread === decodeURIComponent(share.slice("official.".length)))!;
  const id = url.searchParams.get("item") ?? "";
  if (url.pathname === "/guest") return new Response(Bun.file(`${T3_DIR}/index.html`), { headers: { "content-type": "text/html" } });
  if (url.pathname === "/api/guest/session") return new Response(null, { status: 204 });
  if (url.pathname === "/api/guest/item") return Response.json({ item: t.items[id] ?? null });
  if (url.pathname !== "/api/guest/stream") return new Response(null, { status: 404 });
  const view = { shareId: share, title: t.title, guestName: "check", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), messages: [], model: { driver: null, name: "-" } };
  const frames = [{ type: "view", view }, { type: "thread", item: { kind: "snapshot", ...(t.view as object) } }];
  return new Response(`retry: 3600000\n${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")}`, { headers: { "content-type": "text/event-stream" } });
}

function environmentApi(req: Request, url: URL): Response {
  const start = url.pathname.endsWith("/start");
  log({ api: start ? "start" : "view", phase });
  if (!start) return Response.json({ phase, error: failure });
  if (req.method !== "POST") return new Response(null, { status: 405 });
  if (phase === "stopped") {
    phase = "starting";
    failure = null;
    wake().catch((e) => {
      phase = "stopped";
      failure = String(e);
    });
  }
  return Response.json({ ok: true });
}

Bun.serve<Peer, never>({
  port: Number(port),
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req, server) {
    if (crossOrigin(req)) return new Response("cross-origin request refused", { status: 403 });
    const url = new URL(req.url);
    if (url.pathname.startsWith("/action/api/environments/")) return environmentApi(req, url);
    const plain = official(url);
    if (plain) return plain;
    const lang = pickLang(req.headers.get("accept-language"));
    if (url.pathname === CHAT_PATH) return new Response(chatScript(lang).body, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    if (url.pathname.startsWith("/action")) return Response.json({ hidden: [] });
    const entry = { method: req.method, path: url.pathname, dest: req.headers.get("sec-fetch-dest"), ws: isWebSocket(req) };
    if (isWebSocket(req) && live) {
      log(entry);
      const inner = new URL(upstreamRequest(withoutMark(req), live.bearer).url);
      const up = new WebSocket(`ws://127.0.0.1:${live.port}${inner.pathname}${inner.search}`, { headers: { authorization: `Bearer ${live.bearer}` } } as unknown as string[]);
      up.binaryType = "arraybuffer";
      return server.upgrade(req, { data: { up, queue: [] } }) ? undefined : new Response(null, { status: 400 });
    }
    const asked: string[] = [];
    const res = await relay(req, deps(lang, asked));
    log({ ...entry, status: res.status, asked, last: req.headers.get("last-event-id") });
    if (process.env.RETRY_MS && url.pathname === "/api/guest/stream") return new Response((await res.text()).replace(/^retry: \d+/m, `retry: ${process.env.RETRY_MS}`), res);
    return res;
  },
  websocket: {
    open(ws: ServerWebSocket<Peer>) {
      const { up, queue } = ws.data;
      up.onmessage = (e) => void ws.send(e.data as string);
      up.onclose = () => ws.close();
      up.onopen = () => queue.splice(0).forEach((m) => up.send(m));
    },
    message(ws, m) {
      const { up, queue } = ws.data;
      if (up.readyState === WebSocket.OPEN) up.send(m);
      else queue.push(m as string);
    },
    close: (ws) => ws.data.up.close(),
  },
});
console.log("ready");
