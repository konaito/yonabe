// 全部を1台にまとめていた版が残した保存の上で、いまの版を動かす（#96）。保存は、その版のコードを cluster.ts の上で動かして取った
import { expect, test } from "bun:test";
import type { Session } from "../../lib/history";
import type { StoredLink } from "../../lib/links";
import type { Run } from "../../lib/runs";
import { api, boxOf, bucket, endTask, endTurn, github, MIN, pass, phaseOf, post, run, stored, threadOf, until, upgradeFrom } from "./cluster";

const SRC = "t-src";
type View = { link: { state: string; target: { threadId: string; path: string } | null; error: { code: string } | null } | null; role: string | null; previous?: { role: string; text: string }[] };
const ledger = api as unknown as {
  linkOf(thread: string): Promise<View>;
  revertLink(id: string): Promise<{ ok: boolean; path?: string }>;
  openSession(thread: string): Promise<{ ok: boolean; path?: string }>;
};
const runsIn = (state: string) => (stored<string[]>("runIds") ?? []).map(run).filter((r) => r.state === state);
const linkIds = () => stored<string[]>(`linkBy:${SRC}`) ?? [];
const link = (id = linkIds()[0]) => stored<StoredLink>(`link:${id}`)!;
const units = () => Object.keys(stored<Record<string, unknown>>("boxes") ?? {});
const running = (id: string) => until(`${id} running`, () => run(id).state === "running");
const mainRunning = () => until("main running", () => phaseOf("main") === "running");
async function finish(r: Run) {
  if (!github.pulls.some((p) => p.branch === run(r.id).branch)) github.pulls.push({ number: 100 + github.pulls.length, branch: run(r.id).branch });
  endTurn(threadOf(run(r.id)));
  await until(`${r.id} ended`, () => !["queued", "starting", "running"].includes(run(r.id).state));
}

const SETTINGS: [string, Record<string, string>][] = [["台数を渡さない", {}], ["台数が1のまま", { MAX_CONTAINERS: "1" }]];
for (const [name, vars] of SETTINGS) {
  test(`${name}導入を上げても、main は退避から起き、前の会話を開いて続きを送れる。新しい run は main と並んで専用の台で動く`, async () => {
    await upgradeFrom("stopped", vars);
    const [old] = runsIn("done");
    const before = Object.keys((JSON.parse(await savedMain()) as { threads: object }).threads).sort();
    expect(before).toHaveLength(3);
    expect(await api.start()).toEqual({ ok: true });
    await mainRunning();
    expect(Object.keys(boxOf("main").home.threads).sort()).toEqual(before);
    for (const id of [old.threadId!, SRC]) expect(await ledger.openSession(id)).toMatchObject({ ok: true, path: `/threads/${boxOf("main").home.environment}/${id}` });
    expect(stored<Session>(`sess:${SRC}`)).toMatchObject({ threadId: SRC });
    for (const id of before) expect(stored<Session>(`sess:${id}`)?.gone ?? false).toBe(false);

    github.pulls.push({ number: 34, branch: old.branch });
    const next = (await api.createRun({ repo: "octo/app", pr: 34, text: "テストを足して", new: false, source: null, model: null }, "t_1", null)).run!;
    expect(next).toMatchObject({ kind: "follow-up", threadId: old.threadId! });
    expect(next.container).toBeUndefined();
    await running(next.id);
    expect(boxOf("main").home.threads[old.threadId!].sent).toEqual([expect.stringContaining("テストを足して")]);

    const fresh = await post(9);
    expect(fresh.container).toBe(`run-${fresh.id.slice(2)}`);
    await running(fresh.id);
    expect([phaseOf("main"), units()]).toEqual(["running", [fresh.container!]]);
    await finish(next);
    await finish(fresh);
    expect([run(next.id).state, run(fresh.id).state]).toEqual(["done", "done"]);
    await until("all stopped", () => phaseOf("main") === "stopped" && !units().length);
    expect(Object.keys((JSON.parse(await savedMain()) as { threads: object }).threads).sort()).toEqual(before);
  });
}
async function savedMain() {
  return bucket.get([...bucket.keys()].filter((k) => k.startsWith("workspaces/main/")).sort().at(-1)!)!;
}

test("上げたときに main で動いているか並んでいた run は、main で終わる。その後の run から専用の台になる", async () => {
  await upgradeFrom("running", { MAX_PARALLEL_RUNS: "3" });
  const [[a], [b]] = [runsIn("running"), runsIn("queued")];
  const c = await post(9);
  expect(c.container).toBe(`run-${c.id.slice(2)}`);
  await running(b.id);
  await running(c.id);
  expect(phaseOf("main")).toBe("running");
  for (const r of [a, b, c]) await finish(r);
  expect([a, b, c].map((r) => [run(r.id).state, run(r.id).container ?? "main"])).toEqual([["done", "main"], ["done", "main"], ["done", c.container!]]);
});

test("上げたときに main に並んでいた決まった命令の run は、main で終わる", async () => {
  await upgradeFrom("task");
  const [t] = runsIn("queued");
  expect(t).toMatchObject({ kind: "task" });
  await until("the command starts", () => boxOf("main").tasks[t.id] !== undefined && run(t.id).state === "running");
  endTask(boxOf("main").tasks[t.id]);
  await until("the run ends", () => run(t.id).state === "done");
  expect(run(t.id)).toMatchObject({ exitCode: 0 });
  expect(run(t.id).container).toBeUndefined();
});

test("前の版で始め終えたつなぎは main に残る。元の会話からも対象の会話からも読め、戻せる", async () => {
  await upgradeFrom("stopped");
  await api.start();
  await mainRunning();
  await pass(2 * MIN);
  const l = link();
  expect(l.container).toBeUndefined();
  expect(await ledger.linkOf(SRC)).toMatchObject({ role: "source", link: { state: "ready", target: l.target! } });
  expect((await ledger.linkOf(l.target!.threadId)).previous?.[0]).toEqual({ role: "user", text: "ShopApp の続きをやろう" });
  expect(units()).toEqual([]);
  const target = boxOf("main").home.threads[l.target!.threadId]!;
  target.status = "running";
  expect(await ledger.revertLink(l.id)).toEqual({ ok: true, path: l.source.path });
  expect(link().state).toBe("reverted");
  await until("target retired", () => link().archive !== undefined && link().archive !== null);
  expect(target.killed).toBe(1);
  expect(units()).toEqual([]);
  expect(phaseOf("main")).toBe("running");
});

test("上げたときに main で始めようとしていたつなぎは、専用の台へ移して起こす。main では clone しない", async () => {
  await upgradeFrom("starting");
  expect(link().container).toBeUndefined();
  await until("link ready", () => link().state === "ready");
  const l = link();
  expect(l.container).toBe(`chat-${l.id.slice(2)}`);
  expect(stored(`unitRepo:${l.container}`)).toEqual({ repo: "octo/app" });
  const unit = boxOf(l.container!);
  expect(l.target!.path).toContain(unit.home.environment);
  expect(Object.keys(unit.home.threads)).toEqual([l.target!.threadId]);
  expect([unit.home.repos, boxOf("main").home.repos]).toEqual([["octo/app"], []]);
  expect(stored<string[]>("linkActive")).toEqual([]);
});

test("上げたときに main でスレッドを起こしかけていたつなぎは、頼み直せると分かる理由を出してやめる。頼み直すと専用の台で始まる", async () => {
  await upgradeFrom("launching");
  const old = link().id;
  await until("link failed", () => link(old).state === "failed", 5 * MIN);
  expect(link(old)).toMatchObject({ error: { code: "link_update_interrupted" } });
  expect((await ledger.linkOf(SRC)).link).toMatchObject({ state: "failed" });
  expect([stored<string[]>("linkActive"), units(), Object.keys(boxOf("main").home.threads)]).toEqual([[], [], [SRC]]);

  boxOf("main").starts.push({ repo: "octo/app", reason: "題が一致した", thread: SRC });
  await pass(MIN);
  await ledger.linkOf(SRC);
  expect(link().id).not.toBe(old);
  await until("link ready", () => link().state === "ready");
  expect(link().container).toMatch(/^chat-/);
});
