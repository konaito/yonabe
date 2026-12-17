import { expect, setSystemTime, test } from "bun:test";
import type { T3List, T3Thread } from "../../lib/history";
import { put, stored, t3, workspace } from "./world";

type Ledger = {
  syncSessions(): Promise<void>;
  unitSessions(id: string, session: string, batch: { list: T3List; details?: Record<string, T3Thread> }): Promise<{ read: string[] }>;
  openSession(threadId: string): Promise<unknown>;
  history(q: object): Promise<{ sessions: { threadId: string; gone?: boolean; container?: string }[]; total: number }>;
  listSessions(q: { tokenId: string }): Promise<{ sessions: { threadId: string }[]; total: number }>;
};
const ledger = workspace as unknown as Ledger;
const now = Date.UTC(2026, 11, 17, 3);
const at = new Date(now).toISOString();
const row = (id: string) => stored(`sess:${id}`) as { gone?: boolean; container?: string; branch?: string | null } | undefined;

test("main と台 b の見回りは、互いの行を消えた扱いにしない。履歴と MCP の一覧には両方が並び、b の行は開かずに理由を返す", async () => {
  setSystemTime(now);
  t3.projects = [{ id: "p", repositoryIdentity: { provider: "github", owner: "octo", name: "app" } }];
  t3.list = [{ threadId: "m1", projectId: "p", title: "入口の会話", updatedAt: at, link: "https://yonabe.example.com/env-main/m1" }];
  t3.heads = { m1: { threadId: "m1", branch: "fix/main" } };
  await ledger.syncSessions();
  expect(t3.reads).toEqual(["m1"]);
  expect(row("m1")).toMatchObject({ branch: "fix/main" });
  expect(row("m1")).not.toHaveProperty("container");

  put("boxes", { b: { session: "sb", startedAt: now, seenAt: now } });
  const list: T3List = { threads: [{ threadId: "b1", projectId: "p", title: "repo の会話", updatedAt: at, link: "https://yonabe.example.com/env-b/b1" }], repos: { p: "octo/app" }, complete: true };
  expect(await ledger.unitSessions("b", "sb", { list })).toEqual({ read: ["b1"] });
  expect(row("b1")).toBeUndefined();
  expect(await ledger.unitSessions("b", "sb", { list, details: { b1: { threadId: "b1", branch: "fix/b" } } })).toEqual({ read: [] });
  expect(row("b1")).toMatchObject({ container: "b", branch: "fix/b" });
  expect(row("m1")?.gone).toBeUndefined();

  await ledger.syncSessions();
  expect(t3.reads).toEqual(["m1"]);
  expect(row("b1")?.gone).toBeUndefined();
  await expect(ledger.unitSessions("b", "stale", { list })).rejects.toThrow();
  await expect(ledger.unitSessions("c", "sc", { list })).rejects.toThrow();

  const h = await ledger.history({});
  expect(h.sessions.map((s) => [s.threadId, s.container ?? "main"]).sort()).toEqual([["b1", "b"], ["m1", "main"]]);
  const tokenId = (stored("apiTokens") as { id: string }[])[0].id;
  expect((await ledger.listSessions({ tokenId })).sessions.map((s) => s.threadId).sort()).toEqual(["b1", "m1"]);
  expect(await ledger.openSession("b1")).toEqual({ ok: false, error: { code: "session_other_container" } });
  expect(await ledger.openSession("m1")).toMatchObject({ ok: true, path: "/env-main/m1" });

  await ledger.unitSessions("b", "sb", { list: { ...list, threads: [] } });
  expect(row("b1")?.gone).toBe(true);
  expect(row("m1")?.gone).toBeUndefined();
  t3.list = [];
  await ledger.syncSessions();
  expect(row("m1")?.gone).toBe(true);
  expect(row("b1")).toMatchObject({ gone: true, container: "b" });
  setSystemTime();
});
