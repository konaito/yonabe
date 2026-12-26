import { expect, test } from "bun:test";
import { crossOrigin, downstreamResponse, DROPPED_FROM_CONTAINER, relayable, upstreamRequest } from "../lib/proxy";

const url = "https://action.example.com/api/x?q=1";
test("Access の資格情報と Cookie をコンテナへ渡さず、bearer を付け替える", () => {
  const up = upstreamRequest(
    new Request(url, { headers: { "cf-access-jwt-assertion": "j", "cf-connecting-ip": "1.1.1.1", cookie: "CF_Authorization=j", authorization: "Bearer mine", "x-void-sandbox-port": "22", "if-none-match": "e" } }),
    "t3token",
  );
  expect(up.url).toBe("http://localhost:3780/api/x?q=1");
  expect([...up.headers]).toEqual([["authorization", "Bearer t3token"], ["if-none-match", "e"]]);
});
test("別のオリジンと、Origin の無い書き込み・WebSocket を断る", () => {
  const r = (init?: RequestInit) => crossOrigin(new Request(url, init));
  expect(r()).toBe(false);
  expect(r({ method: "POST" })).toBe(true);
  expect(r({ method: "POST", headers: { origin: "https://evil.example" } })).toBe(true);
  expect(r({ method: "POST", headers: { origin: "https://action.example.com" } })).toBe(false);
  expect(r({ headers: { upgrade: "websocket" } })).toBe(true);
  expect(r({ headers: { upgrade: "websocket", origin: "https://evil.example" } })).toBe(true);
});
test("t3 の Cookie と CORS の許可を外して返す", () => {
  const d = downstreamResponse(new Response("x", { headers: { "set-cookie": "t3=1", "access-control-allow-origin": "*", etag: "e" } }));
  expect(d.headers.get("set-cookie")).toBeNull();
  expect(d.headers.get("access-control-allow-origin")).toBeNull();
  expect(d.headers.get("etag")).toBe("e");
});

test("コンテナの応答から、Service Worker の scope を広げる見出しと、ブラウザの保存を消す見出しを外す", () => {
  const d = downstreamResponse(new Response("x", { headers: { "service-worker-allowed": "/", "clear-site-data": '"storage", "cookies"', "content-type": "text/javascript" } }));
  expect(d.headers.get("service-worker-allowed")).toBeNull();
  expect(d.headers.get("clear-site-data")).toBeNull();
  expect(d.headers.get("content-type")).toBe("text/javascript");
  const all = downstreamResponse(new Response("x", { headers: DROPPED_FROM_CONTAINER.map((h) => [h, "1"]) }));
  for (const h of DROPPED_FROM_CONTAINER) expect(all.headers.get(h)).toBeNull();
});

test("中継する t3 の応答は、同じ origin の枠の中でだけ表示させる。t3 の CSP と DENY は弱めない", () => {
  const d = downstreamResponse(new Response("x"));
  expect(d.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  expect(d.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const own = downstreamResponse(new Response("x", { headers: { "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "x-frame-options": "DENY" } }));
  expect(own.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none', frame-ancestors 'self'");
  expect(own.headers.get("x-frame-options")).toBe("DENY");
});

test("/api/runs の下は、決めていない道と method でも t3 へ中継しない", () => {
  for (const p of ["/api/runs", "/api/runs/r_abc/cancel", "/api/runs/x/y/z"]) expect(relayable(p)).toBe(false);
  for (const p of ["/", "/api/projects", "/api/runsx", "/ws"]) expect(relayable(p)).toBe(true);
});
