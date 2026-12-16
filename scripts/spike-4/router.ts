// #4 の試作。1つのホスト名で、Docker の t3 serve を2台以上へ振り分ける中継。Worker の relay と同じ lib/proxy.ts で、要求と応答を組み直す
//   SPIKE_TARGETS='a=37841:<bearer のファイル>,b=37842:<bearer のファイル>' SPIKE_LOG=<jsonl> bun scripts/spike-4/router.ts <port>
// 決め方の順: ホスト名の1つ目のラベル（a.localhost）、yenv のクエリ、x-yonabe-env のヘッダー、パスの environmentId（/<env>/… と /threads/<env>/…）、Referer、Cookie、入口（1台目）
import { appendFileSync, readFileSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { downstreamResponse, isWebSocket, upstreamRequest } from "../../lib/proxy";

type Target = { name: string; port: number; bearer: string; envId: string };
type Pick = { target: Target; via: string; path: string };
type WsData = { pick: Pick; host: string; up?: WebSocket; queue: (string | ArrayBuffer | Uint8Array)[] };

const port = Number(process.argv[2] ?? 5391);
const logFile = process.env.SPIKE_LOG;
const COOKIE = "yonabe_c";
const inject = process.env.SPIKE_INJECT === "1";
const passthru = new Set((process.env.SPIKE_PASSTHRU ?? "").split(",").filter(Boolean));
const raw = (pick: Pick) => pick.via === "host" && passthru.has(pick.target.name);
const sockets = new Set<ServerWebSocket<WsData>>();
const pinScript = (envId: string) =>
  `<script>(()=>{const E=${JSON.stringify(envId)};const K="yonabe-env";const S=sessionStorage.getItem(K);const P=location.pathname.split("/");const inPath=/^[0-9a-f-]{36}$/.test((P[1]==="threads"?P[2]:P[1])||"");const R=K+"-retry";if(!inPath&&S&&S!==E&&!sessionStorage.getItem(R)){sessionStorage.setItem(R,"1");document.cookie="${COOKIE}="+S+"; Path=/; SameSite=Lax";location.reload();return}sessionStorage.removeItem(R);sessionStorage.setItem(K,E);const W=window.WebSocket;window.WebSocket=class extends W{constructor(u,p){const x=new URL(u,location.href);if(x.host===location.host)x.searchParams.set("yenv",E);super(x,p)}};const F=window.fetch;window.fetch=(i,o={})=>{const r=new Request(i,o);if(new URL(r.url).host===location.host){const h=new Headers(r.headers);h.set("x-yonabe-env",E);return F(new Request(r,{headers:h}))}return F(r)}})();</script>`;

const targets: Target[] = [];
for (const item of (process.env.SPIKE_TARGETS ?? "").split(",").filter(Boolean)) {
  const [name, rest] = item.split("=");
  const [p, file] = rest.split(":");
  const bearer = readFileSync(file, "utf8").trim();
  const d = (await (await fetch(`http://127.0.0.1:${p}/.well-known/t3/environment`)).json()) as { environmentId: string };
  targets.push({ name, port: Number(p), bearer, envId: d.environmentId });
}
const byName = (n: string | undefined) => targets.find((t) => t.name === n);
const byEnv = (seg: string | undefined) => targets.find((t) => t.envId === seg);
const envSeg = (pathname: string) => {
  const parts = pathname.split("/");
  return decodeURIComponent((parts[1] === "threads" ? parts[2] : parts[1]) ?? "");
};
const cookieOf = (req: Request, key: string) =>
  (req.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .map((kv) => kv.split("="))
    .find(([k]) => k === key)?.[1];

function choose(req: Request): Pick {
  const u = new URL(req.url);
  const host = (req.headers.get("host") ?? "").split(":")[0];
  const label = host.endsWith(".localhost") ? host.split(".")[0] : undefined;
  const h = byName(label);
  if (h) return { target: h, via: "host", path: u.pathname + u.search };
  const q = u.searchParams.get("yenv");
  const qt = q ? (byEnv(q) ?? byName(q)) : undefined;
  if (qt) return { target: qt, via: "query", path: u.pathname + u.search };
  const hd = req.headers.get("x-yonabe-env");
  const ht = hd ? byEnv(hd) : undefined;
  if (ht) return { target: ht, via: "header", path: u.pathname + u.search };
  const env = byEnv(envSeg(u.pathname));
  if (env) return { target: env, via: "path-env", path: u.pathname + u.search };
  const ref = req.headers.get("referer");
  if (ref) {
    const r = new URL(ref);
    const re = r.host === u.host ? byEnv(envSeg(r.pathname)) : undefined;
    if (re) return { target: re, via: "referer", path: u.pathname + u.search };
  }
  const cv = cookieOf(req, COOKIE);
  const c = byName(cv) ?? byEnv(cv);
  if (c) return { target: c, via: "cookie", path: u.pathname + u.search };
  return { target: targets[0], via: "entry", path: u.pathname + u.search };
}

function log(entry: Record<string, unknown>) {
  if (logFile) appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

Bun.serve<WsData, never>({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req, server) {
    const u = new URL(req.url);
    if (u.pathname === "/__spike/drop") {
      let n = 0;
      for (const ws of sockets) if (ws.data.pick.target.name === u.searchParams.get("to")) (ws.close(1012, "spike drop"), n++);
      log({ drop: u.searchParams.get("to"), n });
      return Response.json({ dropped: n });
    }
    const pick = choose(req);
    const base = { method: req.method, path: u.pathname, search: u.search, host: req.headers.get("host"), via: pick.via, to: pick.target.name, referer: req.headers.get("referer"), dest: req.headers.get("sec-fetch-dest") };
    if (isWebSocket(req)) {
      log({ ...base, ws: true });
      return server.upgrade(req, { data: { pick, host: req.headers.get("host") ?? "", queue: [] } }) ? undefined : new Response("upgrade failed", { status: 400 });
    }
    if (raw(pick)) {
      const headers = new Headers(req.headers);
      headers.delete("cookie");
      headers.set("x-forwarded-proto", "http");
      const res = await fetch(`http://127.0.0.1:${pick.target.port}${pick.path}`, { method: req.method, headers, body: req.body, redirect: "manual", duplex: "half", decompress: false } as RequestInit);
      const h = new Headers(res.headers);
      h.delete("set-cookie");
      log({ ...base, raw: true, auth: (req.headers.get("authorization") ?? "").split(" ")[0] || null, dpop: req.headers.has("dpop"), origin: req.headers.get("origin"), status: res.status });
      return new Response(res.body, { status: res.status, headers: h });
    }
    const up = upstreamRequest(req, pick.target.bearer);
    const res = await fetch(`http://127.0.0.1:${pick.target.port}${pick.path}`, { method: up.method, headers: up.headers, body: up.body, redirect: "manual", duplex: "half", decompress: false } as RequestInit);
    const html = (res.headers.get("content-type") ?? "").startsWith("text/html") && (base.dest === "document" || base.dest === null) && !/^\/(api|assets|attachments)\//.test(u.pathname);
    let out = downstreamResponse(res);
    if (html && inject && res.status === 200) {
      const headers = new Headers(out.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      const text = await new Response(await fetch(`http://127.0.0.1:${pick.target.port}${pick.path}`, { headers: up.headers }).then((r) => r.text())).text();
      out = new Response(text.replace("</head>", `${pinScript(pick.target.envId)}</head>`), { status: 200, headers });
    }
    if (html && pick.via === "path-env") out.headers.append("set-cookie", `${COOKIE}=${pick.target.envId}; Path=/; SameSite=Lax`);
    log({ ...base, status: res.status });
    return out;
  },
  websocket: {
    open(ws: ServerWebSocket<WsData>) {
      sockets.add(ws);
      const { pick } = ws.data;
      const wsHeaders: Record<string, string> = raw(pick) ? { host: ws.data.host, "x-forwarded-proto": "http" } : { authorization: `Bearer ${pick.target.bearer}` };
      const up = new WebSocket(`ws://127.0.0.1:${pick.target.port}${pick.path}`, { headers: wsHeaders } as unknown as string[]);
      up.binaryType = "arraybuffer";
      ws.data.up = up;
      up.onopen = () => {
        for (const m of ws.data.queue) up.send(m);
        ws.data.queue = [];
      };
      up.onmessage = (e) => ws.send(e.data as string | ArrayBuffer);
      up.onclose = (e) => {
        log({ wsClose: "upstream", to: pick.target.name, code: e.code, reason: e.reason });
        ws.close(e.code >= 3000 || e.code === 1000 ? e.code : 1011, e.reason);
      };
      up.onerror = () => log({ wsError: "upstream", to: pick.target.name });
    },
    message(ws, m) {
      const up = ws.data.up;
      if (up && up.readyState === WebSocket.OPEN) up.send(m);
      else ws.data.queue.push(m);
    },
    close(ws, code) {
      sockets.delete(ws);
      log({ wsClose: "browser", to: ws.data.pick.target.name, code });
      ws.data.up?.close();
    },
  },
});
console.log(JSON.stringify({ port, targets: targets.map((t) => ({ name: t.name, port: t.port, envId: t.envId })) }));
