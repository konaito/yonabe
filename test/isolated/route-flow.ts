// 画面の要求を、Worker と同じ中継（lib/relay.ts）から、台帳と台の Durable Object を通して流す（#58）
import { beforeEach, expect, test } from "bun:test";
import { alarmOf, api, boxOf, clock, dropAlarm, endTurn, github, MIN, node, pass, phaseOf, post, put, redeploy, reset, rpc, run, stored, threadOf, until } from "./cluster";
import type { Lang } from "../../lib/messages";
import type { Run } from "../../lib/runs";

const { containerOf } = await import("../../lib/container");
const { relay } = await import("../../lib/relay");
const { CACHE_CLEARED_COOKIE } = await import("../../lib/t3-client");

type Ledger = {
  startEnvironment(env: string): Promise<{ ok: boolean; error?: { code: string; args?: Record<string, unknown> } }>;
  environmentView(env: string): Promise<{ phase: string } | null>;
  openSession(threadId: string): Promise<{ ok: boolean; path?: string | null; phase?: string; unit?: boolean; error?: { code: string } }>;
};
const ledger = api as unknown as Ledger;
const ORIGIN = "https://action.example.com";
const UNKNOWN = [8, 4, 4, 4, 12].map((n) => "1".repeat(n)).join("-");
const ASSETS_PAGE = '<!doctype html><html><head><title>t3 from Assets</title></head><body><div id="root"></div></body></html>';
const assets = { fetch: async (path: string) => (path === "/index.html" ? new Response(ASSETS_PAGE, { headers: { "content-type": "text/html", etag: '"assets"' } }) : new Response(null, { status: 404 })) };
const deps = (lang: Lang = "en") =>
  ({
    lang,
    ledger: node("main"),
    unit: (id: string) => node(`container:${id}`),
    sandbox: (id: string) => containerOf(id).openSandbox(),
    assets,
    transcript: async () => null,
  }) as unknown as Parameters<typeof relay>[1];
const page = (path: string, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { headers: { accept: "text/html", "sec-fetch-dest": "document", ...headers } });
const call = (path: string, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { headers: { accept: "application/json", "sec-fetch-dest": "empty", ...headers } });
const socket = (path: string) => new Request(`${ORIGIN}${path}`, { headers: { upgrade: "websocket", origin: ORIGIN } });
const seen = async (res: Response) => {
  const body = await res.text();
  const m = /<script>(\{.*?\})<\/script>/.exec(body);
  return JSON.parse(m ? m[1] : body) as { box: string; path: string; authorization: string | null; mark: string | null };
};
const envOf = (box: string) => boxOf(box).home.environment;
/** t3 の画面は Assets から返る（GHSA-78gf）。どの台の会話かは、画面に足した pin（Cookie とスクリプト）で決まる */
const shown = async (res: Response) => ({ fromAssets: (await res.text()).includes("t3 from Assets"), env: /action-env=([^;,]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? null });
const pagesRelayed = (box: string) => boxOf(box).log.filter((l) => l.startsWith("relay GET /threads/") || l === "relay GET /" || l.startsWith("relay GET /settings"));
const units = () => Object.keys(stored<Record<string, unknown>>("boxes") ?? {});
const running = (id: string) => until(`${id} running`, () => run(id).state === "running");
async function finish(r: Run) {
  github.pulls.push({ number: 100 + github.pulls.length, branch: run(r.id).branch });
  endTurn(threadOf(run(r.id)));
  await until(`${r.id} ended`, () => !["queued", "starting", "running"].includes(run(r.id).state));
}
const stopped = (box: string) => until(`${box} stopped`, () => phaseOf(`container:${box}`) === "stopped" && !units().includes(box));
async function mainUp() {
  expect((await api.start()).ok).toBe(true);
  await until("main running", () => phaseOf("main") === "running");
}
/** run の台を1台起こし、run が終わって止まるまで進める */
async function stoppedUnit() {
  const r = await post();
  await running(r.id);
  await finish(r);
  await stopped(r.container!);
  return r;
}

beforeEach(() => reset({ MAX_CONTAINERS: "3" }));

test("台の environmentId の道は台へ、印は台へ、印の無いページは入口（main）へ送る。足した印は t3 に渡さない", async () => {
  const r = await post();
  await running(r.id);
  await mainUp();
  const unit = r.container!;
  const path = `/threads/${envOf(unit)}/${run(r.id).threadId}`;

  rpc.length = 0;
  const res = await relay(page(path), deps());
  expect(rpc).toEqual(["main.relayInfo", `container:${unit}.unitAccess`]);
  expect(res.status).toBe(200);
  expect(await shown(res.clone())).toEqual({ fromAssets: true, env: envOf(unit) });
  expect(pagesRelayed(unit)).toEqual([]);
  expect(res.headers.get("set-cookie")).toContain(`action-env=${envOf(unit)}`);
  expect(res.headers.get("etag")).toBeNull();
  expect(await res.text()).toContain("pinEnvironment");

  expect(await seen(await relay(call("/api/x", { "x-action-env": envOf(unit) }), deps()))).toMatchObject({ box: unit, mark: null });
  expect(await seen(await relay(call("/api/x", { cookie: `action-env=${envOf(unit)}` }), deps()))).toMatchObject({ box: unit });

  rpc.length = 0;
  const entry = await relay(page("/"), deps());
  expect(rpc).toEqual(["main.relayInfo"]);
  expect(await shown(entry.clone())).toEqual({ fromAssets: true, env: envOf("main") });
  expect(pagesRelayed("main")).toEqual([]);
  expect(entry.headers.get("set-cookie")).toContain(`action-env=${envOf("main")}`);
});

test("止まった台への要求は台を起こさない。ページには起こす画面を出し、fetch と /ws は 503", async () => {
  const r = await stoppedUnit();
  await mainUp();
  const unit = r.container!;
  const boots = boxOf(unit).boots;
  rpc.length = 0;
  const res = await relay(page(`/threads/${envOf(unit)}/${run(r.id).threadId}`), deps("ja"));
  expect(res.status).toBe(503);
  const body = await res.text();
  expect(body).toContain('data-unit-phase="stopped"');
  expect(body).toContain(envOf(unit));
  expect((await relay(call("/api/x", { "x-action-env": envOf(unit) }), deps())).status).toBe(503);
  expect((await relay(socket(`/ws?action-env=${envOf(unit)}`), deps())).status).toBe(503);
  expect([boxOf(unit).up, boxOf(unit).boots, units()]).toEqual([false, boots, []]);
  expect(rpc.filter((c) => c.startsWith(`container:${unit}.`))).toEqual([]);
});

test("起こす画面のボタンで台を起こす。人が起こした台は、main と同じ止めるまでの時間（IDLE_MINUTES）で止まる", async () => {
  const r = await stoppedUnit();
  const unit = r.container!;
  const env = envOf(unit);
  expect(await ledger.environmentView(env)).toMatchObject({ phase: "stopped" });
  expect(await ledger.startEnvironment(env)).toEqual({ ok: true });
  await until("unit running", () => phaseOf(`container:${unit}`) === "running");
  expect(await ledger.environmentView(env)).toMatchObject({ phase: "running" });
  expect(await shown(await relay(page(`/threads/${env}/${run(r.id).threadId}`), deps()))).toEqual({ fromAssets: true, env });
  const up = clock();
  await stopped(unit);
  expect(clock() - up).toBeGreaterThan(14 * MIN);
  expect(clock() - up).toBeLessThanOrEqual(16 * MIN);

  redeploy({ IDLE_MINUTES: "30" });
  expect(await ledger.startEnvironment(env)).toEqual({ ok: true });
  await until("unit running again", () => phaseOf(`container:${unit}`) === "running");
  const again = clock();
  await stopped(unit);
  expect(clock() - again).toBeGreaterThan(29 * MIN);
});

test("同時の台数の上限に当たると、台を起こさず理由を返す。ほかの台を止めない", async () => {
  await reset({ MAX_CONTAINERS: "2" });
  const r = await stoppedUnit();
  const unit = r.container!;
  await mainUp();
  const other = await post();
  await running(other.id);
  const boots = boxOf(unit).boots;
  expect(await ledger.startEnvironment(envOf(unit))).toEqual({ ok: false, error: { code: "container_limit", args: { max: 2 } } });
  expect([boxOf(unit).boots, phaseOf("main"), phaseOf(`container:${other.container}`)]).toEqual([boots, "running", "running"]);
  const opened = await ledger.openSession(run(r.id).threadId!);
  expect(opened).toMatchObject({ ok: false, error: { code: "container_limit" } });
  expect(boxOf(unit).boots).toBe(boots);

});

test("履歴の台の行を開くと、台を起こしてその会話の道を返す。動いている run だけの台は、人が開くと IDLE_MINUTES で止まる形に変わる", async () => {
  const r = await stoppedUnit();
  const unit = r.container!;
  const threadId = run(r.id).threadId!;
  expect(await ledger.openSession(threadId)).toEqual({ ok: true, path: `/threads/${envOf(unit)}/${threadId}`, phase: "starting", unit: true });
  await until("unit running", () => phaseOf(`container:${unit}`) === "running");

  const busy = await post();
  await running(busy.id);
  expect(stored<{ apiOnly: boolean }>("session", `container:${busy.container}`)?.apiOnly).toBe(true);
  await finish(busy);
  expect(await ledger.openSession(run(busy.id).threadId!)).toMatchObject({ ok: true, unit: true });
  expect(stored<{ apiOnly: boolean }>("session", `container:${busy.container}`)?.apiOnly).toBe(false);
  await pass(5 * MIN);
  expect(phaseOf(`container:${busy.container}`)).toBe("running");
});

test("写しのある会話は、止まった台のときだけ写しの画面へ移る。起動の途中は待つ画面のまま、動いたら普通の画面を開く（#95）", async () => {
  const r = await stoppedUnit();
  const unit = r.container!;
  const copied = { ...deps(), transcript: async () => ({ dropped: [], view: {}, items: {} }) } as unknown as Parameters<typeof relay>[1];
  const open = () => relay(page(`/threads/${envOf(unit)}/${run(r.id).threadId}`), copied);
  const boots = boxOf(unit).boots;
  const reading = await open();
  expect([reading.status, reading.headers.get("location")?.startsWith("/guest?share=")]).toEqual([302, true]);
  expect(boxOf(unit).boots).toBe(boots);
  expect(await ledger.openSession(run(r.id).threadId!)).toMatchObject({ ok: true, phase: "starting" });
  const waiting = await open();
  expect([waiting.status, (await waiting.text()).includes('data-unit-phase="starting"')]).toEqual([503, true]);
  await until("unit running", () => phaseOf(`container:${unit}`) === "running");
  expect((await open()).status).toBe(200);
});

test("知らない environmentId はページに 404 の画面、fetch に 404。main の id をまだ読めていなければ main へ送る", async () => {
  const r = await post();
  await running(r.id);
  const unknown = UNKNOWN;
  await mainUp();
  const res = await relay(page(`/${unknown}/t`), deps());
  expect(res.status).toBe(404);
  expect(await res.text()).toContain('data-unit-phase="missing"');
  expect((await relay(call("/api/x", { "x-action-env": unknown }), deps())).status).toBe(404);

  const envs = stored<Record<string, string>>("environments")!;
  put("environments", Object.fromEntries(Object.entries(envs).filter(([, id]) => id !== "main")));
  const toMain = await relay(page(`/${unknown}/t`), deps());
  expect([toMain.status, await shown(toMain)]).toEqual([200, { fromAssets: true, env: null }]);
});

test("動いている台の alarm が無くなっていたら、中継が予約し直す。30秒に1回まで", async () => {
  const r = await post();
  await running(r.id);
  const name = `container:${r.container}`;
  const mark = { "x-action-env": envOf(r.container!) };
  dropAlarm(name);
  await relay(call("/api/x", mark), deps());
  expect(alarmOf(name)).not.toBeNull();
  dropAlarm(name);
  await relay(call("/api/x", mark), deps());
  expect(alarmOf(name)).toBeNull();
  await pass(31_000);
  await relay(call("/api/x", mark), deps());
  expect(alarmOf(name)).not.toBeNull();
});

test("振り分けを通さない導入（台の対応が main だけ）では、応答は今と同じ。Cookie もスクリプトも足さず、ETag も残す", async () => {
  await reset();
  await mainUp();
  expect(Object.values(stored<Record<string, string>>("environments") ?? {})).toEqual(["main"]);
  rpc.length = 0;
  const res = await relay(page(`/${envOf("main")}/t`, { cookie: `action-env=${UNKNOWN}; ${CACHE_CLEARED_COOKIE}=ghsa-78gf` }), deps());
  expect(res.status).toBe(200);
  expect(res.headers.get("set-cookie")).toBeNull();
  expect(res.headers.get("etag")).toBe('"assets"');
  expect(await res.text()).not.toContain("pinEnvironment");
  expect(await seen(await relay(call("/api/x", { "x-action-env": UNKNOWN }), deps()))).toMatchObject({ box: "main" });
  expect(rpc).toEqual(["main.relayInfo", "main.relayInfo"]);
});

test("main が止まっているとき、main の会話を名指しするページには起こす画面を出す。入口のページは今までどおり /action へ移す（#63）", async () => {
  await stoppedUnit();
  await mainUp();
  const env = envOf("main");
  expect((await api.stop()).ok).toBe(true);
  await until("main stopped", () => phaseOf("main") === "stopped");
  const path = `/threads/${env}/t-entry`;
  const res = await relay(page(path), deps());
  expect(res.status).toBe(503);
  const body = await res.text();
  expect(body).toContain('data-unit-phase="stopped"');
  expect(body).toContain(env);
  expect((await relay(call("/api/x", { "x-action-env": env }), deps())).status).toBe(503);
  const entry = await relay(page("/"), deps());
  expect([entry.status, entry.headers.get("location")]).toEqual([302, "/action"]);
  const pinned = await relay(page("/settings", { cookie: `action-env=${env}` }), deps());
  expect([pinned.status, pinned.headers.get("location")]).toEqual([302, "/action"]);

  expect(await ledger.startEnvironment(env)).toEqual({ ok: true });
  expect(await (await relay(page(path), deps())).text()).toContain('data-unit-phase="starting"');
  await until("main running", () => phaseOf("main") === "running");
  expect(await shown(await relay(page(path), deps()))).toEqual({ fromAssets: true, env });
});
