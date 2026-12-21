// 外部の MCP の中継が run の間に断るかを、Sandbox が付ける props から lib/mcp-gateway と台帳の Durable Object まで通して見る（#46）
import { beforeEach, expect, test } from "bun:test";
import { api, boxOf, endTurn, github, node, phaseOf, post, redeploy, reset, run, stored, threadOf, until, upgradeFrom } from "./cluster";
import type { Run } from "../../lib/runs";

const { egressFrom, egressProps } = await import("../../lib/egress");
const { gateway } = await import("../../lib/mcp-gateway");
type Store = Parameters<typeof gateway>[2];

type Ledger = Store & {
  setMcp(s: { name: string; url: string; token: string; tools: { name: string; readOnly: boolean }[] }): Promise<{ ok: boolean }>;
  updateMcp(name: string, p: { runs?: boolean }): Promise<{ ok: boolean }>;
  startEnvironment(env: string): Promise<{ ok: boolean; error?: { code: string } }>;
  listMcp(): Promise<{ calls: { tool: string; container?: string | null; runs: string[]; outcome: string }[] }>;
};
const ledger = node("main") as unknown as Ledger;
const SERVER = "notes";
const upstreamCalls: string[] = [];
const upstream = (async (_url: string, init: RequestInit) => {
  const m = JSON.parse(String(init.body));
  if (m.method === "tools/call") upstreamCalls.push(m.params.name);
  return Response.json({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "hello" }] } });
}) as unknown as typeof fetch;

/** container が undefined なら、名前を読めなかった Sandbox の props になる */
async function ask(container: string | undefined, method = "tools/call") {
  const params = method === "tools/call" ? { name: "search", arguments: {} } : method === "initialize" ? { protocolVersion: "2025-11-25" } : {};
  const req = new Request(`https://mcp-gateway.internal/${SERVER}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const waiting: Promise<unknown>[] = [];
  const res = await gateway(req, egressFrom(egressProps(container))!, ledger, (p) => void waiting.push(p), upstream);
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  await Promise.all(waiting);
  if (body.result) return "ok";
  return body.error?.message.includes("closed while an API run is active") ? "refused" : `error: ${body.error?.message}`;
}
const asks = async (from: (string | undefined)[]) => {
  const out: string[] = [];
  for (const c of from) out.push(await ask(c));
  return out;
};

const envOf = (box: string) => boxOf(box).home.environment;
const units = () => Object.keys(stored<Record<string, unknown>>("boxes") ?? {});
const running = (id: string) => until(`${id} running`, () => run(id).state === "running");
async function finish(r: Run) {
  const pr = 100 + github.pulls.length;
  github.pulls.push({ number: pr, branch: run(r.id).branch });
  endTurn(threadOf(run(r.id)));
  await until(`${r.id} ended`, () => !["queued", "starting", "running"].includes(run(r.id).state));
  return pr;
}
const followUp = async (pr: number) => {
  const r = await api.createRun({ repo: "octo/app", pr, text: "add a test", new: false, source: null, model: null }, "t_1", null);
  if (r.status !== 202) throw new Error(JSON.stringify(r));
  return r.run!;
};
/** run の台を1台使い終え、止まった後に、人が履歴から開いた形にする（#58） */
async function openedUnit() {
  const r = await post();
  await running(r.id);
  const pr = await finish(r);
  await until("unit stopped", () => phaseOf(`container:${r.container}`) === "stopped" && !units().includes(r.container!));
  expect(await ledger.startEnvironment(envOf(r.container!))).toEqual({ ok: true });
  await until("unit opened", () => phaseOf(`container:${r.container}`) === "running");
  return { unit: r.container!, pr };
}
async function mainUp() {
  expect((await api.start()).ok).toBe(true);
  await until("main running", () => phaseOf("main") === "running");
}

beforeEach(async () => {
  await reset({ MAX_CONTAINERS: "3" });
  upstreamCalls.length = 0;
  expect((await ledger.setMcp({ name: SERVER, url: "https://mcp.example.com/mcp/", token: "upstream-token", tools: [{ name: "search", readOnly: true }] })).ok).toBe(true);
});

const registered = async () => expect((await ledger.setMcp({ name: SERVER, url: "https://mcp.example.com/mcp/", token: "upstream-token", tools: [{ name: "search", readOnly: true }] })).ok).toBe(true);
const oldRun = (state: string) => stored<string[]>("runIds")!.map(run).find((r) => r.state === state)!;

test("上げる前から main で動いている run の間は、main からの要求も id の読めない要求も、run に許したサーバだけを通す（#96）", async () => {
  await upgradeFrom("running", { MAX_PARALLEL_RUNS: "1" });
  await registered();
  const r = oldRun("running");
  expect(r.container).toBeUndefined();
  expect(await asks(["main", undefined])).toEqual(["refused", "refused"]);
  for (const m of ["initialize", "tools/list"]) expect(await ask("main", m)).toBe("refused");
  expect((await ledger.updateMcp(SERVER, { runs: true })).ok).toBe(true);
  expect(await asks(["main", undefined])).toEqual(["ok", "ok"]);
  expect((await ledger.updateMcp(SERVER, { runs: false })).ok).toBe(true);
  const waiting = oldRun("queued");
  await finish(r);
  await running(waiting.id);
  await finish(run(waiting.id));
  expect(await asks(["main", undefined])).toEqual(["ok", "ok"]);
  expect(upstreamCalls).toHaveLength(4);
});

test("run の台からの要求だけを絞る。人が開いた台と、run の無い main は、run の間も絞らない。id の読めない要求は絞る", async () => {
  const { unit: opened } = await openedUnit();
  await mainUp();
  const r = await post();
  await running(r.id);
  expect(r.container).toBeDefined();
  expect(r.container).not.toBe(opened);
  expect(await asks([r.container, opened, "main", undefined])).toEqual(["refused", "ok", "ok", "refused"]);
  for (const m of ["initialize", "tools/list"]) expect([await ask(r.container, m), await ask(opened, m)]).toEqual(["refused", "ok"]);
  expect(upstreamCalls).toEqual(["search", "search"]);

  expect((await ledger.updateMcp(SERVER, { runs: true })).ok).toBe(true);
  expect(await asks([r.container, undefined])).toEqual(["ok", "ok"]);
  expect((await ledger.updateMcp(SERVER, { runs: false })).ok).toBe(true);

  await finish(r);
  expect(await asks([r.container, opened, "main", undefined])).toEqual(["ok", "ok", "ok", "ok"]);
  const calls = (await ledger.listMcp()).calls.slice(0, 4).reverse();
  expect(calls.map((c) => [c.container, c.outcome, c.runs])).toEqual([
    [r.container, "ok", []],
    [opened, "ok", []],
    ["main", "ok", []],
    [null, "ok", []],
  ]);
  const during = (await ledger.listMcp()).calls.filter((c) => c.runs.length);
  expect(during.find((c) => c.container === opened)).toMatchObject({ outcome: "ok", runs: [r.id] });
});

test("main の会話への続きは main で動き、その間は main を絞る。人が開いた台は絞らない", async () => {
  await upgradeFrom("stopped", { MAX_CONTAINERS: "3" });
  await registered();
  const pr = 34;
  github.pulls.push({ number: pr, branch: oldRun("done").branch });
  const { unit: opened } = await openedUnit();
  const next = await followUp(pr);
  expect(next.container).toBeUndefined();
  await running(next.id);
  expect(await asks(["main", opened, undefined])).toEqual(["refused", "ok", "refused"]);
  await finish(next);
  expect(await asks(["main", opened, undefined])).toEqual(["ok", "ok", "ok"]);
});

test("人が開いた台の会話へ続きの run が来ると、その run の間は、その台からの要求も絞る。同じコンテナの中の会話は見分けられない", async () => {
  const { unit: opened, pr } = await openedUnit();
  const next = await followUp(pr);
  expect(next.container).toBe(opened);
  await running(next.id);
  expect(await asks([opened, "main", undefined])).toEqual(["refused", "ok", "refused"]);
  await finish(next);
  expect(await asks([opened, "main", undefined])).toEqual(["ok", "ok", "ok"]);
});
