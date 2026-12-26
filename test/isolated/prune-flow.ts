import { beforeEach, expect, setSystemTime, test } from "bun:test";
import type { Session } from "../../lib/history";
import { keys, logs, pruned, put, stored, t3, workspace } from "./world";

const ledger = workspace as unknown as { syncSessions(): Promise<void>; pruneWorktrees(): Promise<void> };
const tick = async () => {
  pruned.calls = [];
  await ledger.syncSessions();
  await ledger.pruneWorktrees();
  return pruned.calls;
};
const DAY = 24 * 3_600_000;
const now = Date.UTC(2026, 11, 24, 3);
const W = (id: string) => `/home/node/.t3/worktrees/app/${id}`;
const row = (id: string) => stored(`sess:${id}`) as Session;
type Given = { days?: number; status?: string; row?: Partial<Session>; listed?: Record<string, unknown>; head?: Record<string, unknown> };

function world(all: Record<string, Given>) {
  for (const k of keys().filter((x) => x.startsWith("sess:"))) put(k, { ...row(k.slice(5)), gone: true, worktreePath: null });
  t3.list = [];
  t3.heads = {};
  for (const [threadId, g] of Object.entries(all)) {
    const at = now - (g.days ?? 15) * DAY;
    const t = { threadId, projectId: "p", title: threadId, status: g.status ?? "completed", createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(), ...g.listed };
    const s: Session = { threadId, title: threadId, repo: "octo/app", branch: `b-${threadId}`, worktreePath: W(threadId), threadPath: null, status: t.status, createdAt: at, updatedAt: at, pr: null, runId: null, issue: null, source: "ui", error: null, ...g.row };
    put(`sess:${threadId}`, s);
    t3.list.push(t);
    t3.heads[threadId] = { ...t, branch: s.branch, worktreePath: s.worktreePath, ...g.head };
  }
}
beforeEach(() => {
  setSystemTime(now);
  t3.projects = [{ id: "p", repositoryIdentity: { provider: "github", owner: "octo", name: "app" } }];
  t3.down = false;
  pruned.reply = {};
});
const merged = { row: { pr: { number: 1, url: "u", state: "merged" as const } } };

test("無視されたファイルがあって残した worktree は、理由を控え、会話が動くまで調べ直さない（#105）", async () => {
  world({ a: merged, b: merged, c: merged, d: merged });
  for (const id of ["a", "b", "c"]) pruned.reply[W(id)] = { removed: false, reason: "ignored" };
  expect(await tick()).toEqual(["a", "b", "c"].map((id) => `prune ${W(id)}`));
  expect(row("a").worktreeKept).toBe("ignored");
  expect(await tick()).toEqual([`prune ${W("d")}`]);
  expect(await tick()).toEqual([]);
  expect(row("a").worktreeKept).toBe("ignored");
  expect(row("d").worktreeRemoved).toBe(true);

  const at = new Date(now).toISOString();
  t3.list = t3.list.map((t) => (t.threadId === "a" ? { ...t, updatedAt: at } : t));
  t3.heads.a = { ...t3.heads.a, updatedAt: at };
  pruned.reply = {};
  expect(await tick()).toEqual([`prune ${W("a")}`]);
  expect(await tick()).toEqual([]);
});

test("14日動いていない会話の worktree だけを試す", async () => {
  world({
    old: {},
    young: { days: 13 },
    running: { status: "running" },
    waiting: { status: "waiting" },
    open: { row: { pr: { number: 1, url: "u", state: "open" } } },
  });
  expect(await tick()).toEqual([`prune ${W("old")}`]);
  expect(row("old").worktreeRemoved).toBe(true);
  expect(await tick()).toEqual([]);
});

test("変更がある、push していない、無視されたファイルがある worktree は理由を控えて残し、14日たつまで試さない", async () => {
  world({ dirty: {}, unpushed: {}, ignored: {} });
  pruned.reply = { [W("dirty")]: { removed: false, reason: "dirty" }, [W("unpushed")]: { removed: false, reason: "unpushed" }, [W("ignored")]: { removed: false, reason: "ignored" } };
  expect(await tick()).toHaveLength(3);
  for (const id of ["dirty", "unpushed", "ignored"]) {
    expect(row(id).worktreeIdle).toEqual({ at: now, reason: id });
    expect(row(id).worktreeRemoved).toBeUndefined();
  }
  expect(await tick()).toEqual([]);
  setSystemTime(now + 14 * DAY);
  pruned.reply = {};
  expect(await tick()).toHaveLength(3);
  expect(row("dirty").worktreeRemoved).toBe(true);
});

test("1回の見回りで試すのは、PR が閉じた分と合わせて3件まで。PR が閉じた分は今までの prune で先に試す", async () => {
  world({ a: {}, b: {}, c: {}, d: {}, m: merged });
  const first = await tick();
  expect(first).toHaveLength(3);
  expect(first[0]).toBe(`prune ${W("m")}`);
  expect(await tick()).toHaveLength(2);
  expect(await tick()).toEqual([]);
});

test("控えが古く、t3 では動いている会話や、開いた PR のある会話は消さない", async () => {
  world({
    turn: { head: { status: "running" } },
    background: { head: { pendingBackgroundTasks: [{ kind: "command" }] } },
  });
  expect(await tick()).toEqual([]);
  world({ moved: { head: { updatedAt: new Date(now).toISOString() } }, pr: { head: { pullRequests: [{ repository: "octo/app", number: 9, url: "u", state: "open" }] } } });
  expect(await tick()).toEqual([]);
});

test("t3 が7日後に Settled にして updatedAt を進めた会話も、最後に動いてから14日で試す。続きが送られていたら試さない（#5）", async () => {
  const iso = (days: number) => new Date(now - days * DAY).toISOString();
  const settled = { updatedAt: iso(8), settled: true, settledAt: iso(15) };
  world({
    old: { row: { updatedAt: now - 8 * DAY }, listed: settled },
    young: { row: { updatedAt: now - 6 * DAY }, listed: { updatedAt: iso(6), settled: true, settledAt: iso(13) } },
    resumed: { row: { updatedAt: now - 8 * DAY }, listed: settled, head: { updatedAt: iso(0), settled: false, settledAt: null } },
  });
  expect(await tick()).toEqual([`prune ${W("old")}`]);
  expect(row("old").worktreeRemoved).toBe(true);
  expect(logs.join("\n")).toContain('"idleDays":15');
});

test("PR が閉じたときに残した worktree は、同じ見回りで二度試さず、14日動かなければもう一度見る", async () => {
  world({ m: merged });
  pruned.reply = { [W("m")]: { removed: false, reason: "dirty" } };
  expect(await tick()).toHaveLength(1);
  expect(await tick()).toEqual([]);
  setSystemTime(now + 14 * DAY);
  pruned.reply = {};
  expect(await tick()).toHaveLength(1);
  expect(row("m").worktreeRemoved).toBe(true);
});

test("t3 の一覧を読めなかった見回りでは、動いていない worktree を片付けない", async () => {
  world({ old: {} });
  t3.down = true;
  expect(await tick()).toEqual([]);
  expect(row("old").worktreeIdle).toBeUndefined();
  t3.down = false;
  expect(await tick()).toHaveLength(1);
  expect(logs.join("\n")).toContain("worktree-pruned");
});
