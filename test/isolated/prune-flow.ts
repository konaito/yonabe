import { beforeEach, expect, setSystemTime, test } from "bun:test";
import type { Session } from "../../lib/history";
import { keys, pruned, put, stored, t3, workspace } from "./world";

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
type Given = { days?: number; status?: string; row?: Partial<Session>; head?: Record<string, unknown> };

function world(all: Record<string, Given>) {
  for (const k of keys().filter((x) => x.startsWith("sess:"))) put(k, { ...row(k.slice(5)), gone: true, worktreePath: null });
  t3.list = [];
  t3.heads = {};
  for (const [threadId, g] of Object.entries(all)) {
    const at = now - (g.days ?? 15) * DAY;
    const t = { threadId, projectId: "p", title: threadId, status: g.status ?? "completed", createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString() };
    const s: Session = { threadId, title: threadId, repo: "octo/app", branch: `b-${threadId}`, worktreePath: W(threadId), threadPath: null, status: t.status, createdAt: at, updatedAt: at, pr: null, runId: null, issue: null, source: "ui", error: null, ...g.row };
    put(`sess:${threadId}`, s);
    t3.list.push(t);
    t3.heads[threadId] = { ...t, branch: s.branch, worktreePath: s.worktreePath, ...g.head };
  }
}
beforeEach(() => {
  setSystemTime(now);
  t3.projects = [{ id: "p", repositoryIdentity: { provider: "github", owner: "octo", name: "app" } }];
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
