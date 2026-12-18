import { expect, test } from "bun:test";
import serviceWorkerGate from "../middleware/02.service-worker";
import { isServiceWorkerScript, SERVICE_WORKER_REMOVAL, serviceWorkerRemoval } from "../lib/service-worker";

const at = "https://yonabe.example.com";
const swFetch = (path: string, headers: Record<string, string>) => new Request(`${at}${path}`, { headers });

test("Service Worker の台本を取りに来た要求を見分ける", () => {
  expect(isServiceWorkerScript(swFetch("/sw.js", { "service-worker": "script" }))).toBe(true);
  expect(isServiceWorkerScript(swFetch("/assets/x.js", { "sec-fetch-dest": "serviceworker" }))).toBe(true);
  for (const h of [{}, { "sec-fetch-dest": "script" }, { "sec-fetch-dest": "document", accept: "text/html" }, { "sec-fetch-dest": "worker" }] as Record<string, string>[])
    expect(isServiceWorkerScript(swFetch("/sw.js", h))).toBe(false);
});

test("台本の要求には、自分を消す台本を返す。どの scope の登録でも更新で入れ替わるよう、Service-Worker-Allowed は / にする", async () => {
  const res = serviceWorkerRemoval();
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("service-worker-allowed")).toBe("/");
  expect(res.headers.get("clear-site-data")).toBeNull();
  expect(await res.text()).toBe(SERVICE_WORKER_REMOVAL);
});

test("消す台本は、待たずに入れ替わり、Cache Storage を空にして登録を外す。fetch は横取りしない", async () => {
  const listeners = new Map<string, (e: unknown) => void>();
  const deleted: string[] = [];
  let skipped = 0;
  let unregistered = 0;
  const self = {
    addEventListener: (type: string, f: (e: unknown) => void) => listeners.set(type, f),
    skipWaiting: async () => void skipped++,
    registration: { unregister: async () => (unregistered++, true) },
  };
  const caches = { keys: async () => ["evil", "t3-icons"], delete: async (k: string) => (deleted.push(k), true) };
  new Function("self", "caches", SERVICE_WORKER_REMOVAL)(self, caches);
  expect([...listeners.keys()].sort()).toEqual(["activate", "install"]);
  listeners.get("install")!({});
  expect(skipped).toBe(1);
  let done: Promise<unknown> | undefined;
  listeners.get("activate")!({ waitUntil: (p: Promise<unknown>) => void (done = p) });
  await done;
  expect(deleted).toEqual(["evil", "t3-icons"]);
  expect(unregistered).toBe(1);
});

test("Cache Storage を読めなくても、登録は外す", async () => {
  const listeners = new Map<string, (e: unknown) => void>();
  let unregistered = 0;
  const self = { addEventListener: (type: string, f: (e: unknown) => void) => listeners.set(type, f), skipWaiting: async () => {}, registration: { unregister: async () => (unregistered++, true) } };
  const caches = { keys: async () => Promise.reject(new Error("SecurityError")), delete: async () => true };
  new Function("self", "caches", SERVICE_WORKER_REMOVAL)(self, caches);
  let done: Promise<unknown> | undefined;
  listeners.get("activate")!({ waitUntil: (p: Promise<unknown>) => void (done = p) });
  await done?.catch(() => {});
  expect(unregistered).toBe(1);
});

test("全部の道の手前で、台本の要求だけを消す台本で答え、中継や画面へは渡さない", async () => {
  let passed = 0;
  const run = async (r: Request) => {
    const c = { req: { raw: r, url: r.url } };
    const out = await (serviceWorkerGate as unknown as (c: unknown, n: () => Promise<void>) => Promise<Response | undefined>)(c, async () => void passed++);
    return out;
  };
  for (const p of ["/sw.js", "/assets/index-abc.js", "/yonabe/sw.js", "/x/y/z.js"]) {
    const res = await run(swFetch(p, { "service-worker": "script", "sec-fetch-dest": "serviceworker" }));
    expect(await res?.text()).toBe(SERVICE_WORKER_REMOVAL);
  }
  expect(passed).toBe(0);
  for (const p of ["/", "/sw.js", "/yonabe"]) expect(await run(swFetch(p, { "sec-fetch-dest": "document" }))).toBeUndefined();
  expect(passed).toBe(3);
});
