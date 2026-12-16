import { expect, test } from "bun:test";
import { publicSession, publicStatus, runMeta, type StatusSource } from "../lib/meta";
import type { Run } from "../lib/runs";

const HOUR = 3_600_000;
const base: StatusSource = {
  now: 10 * HOUR,
  phase: "running",
  startedAt: 9 * HOUR,
  turnActive: false,
  idleStopAt: 10 * HOUR + 15 * 60_000,
  reason: null,
  usage: { month: "2026-12", usedMs: 5 * HOUR, limitMs: 40 * HOUR },
  limits: { sessionMs: 6 * HOUR, idleMs: 15 * 60_000, disabled: false },
  runs: { queued: 0, running: 0, holdUntil: null },
};

test("動いていれば、止まる時刻は、手が止まった後、1回の上限、月の上限のうち早いもの", () => {
  expect(publicStatus(base, null).container).toMatchObject({ stopAt: base.idleStopAt, stopBy: "idle" });
  const long = { ...base, idleStopAt: 20 * HOUR };
  expect(publicStatus(long, null).container).toMatchObject({ stopAt: 15 * HOUR, stopBy: "max-session" });
  const month = { ...long, usage: { ...base.usage, usedMs: 39.5 * HOUR } };
  expect(publicStatus(month, null).container).toMatchObject({ stopAt: 10.5 * HOUR, stopBy: "month-limit" });
});

test("止まっていれば止まる時刻は無く、最後に止めた理由を返す。残りは負にしない", () => {
  const s = publicStatus({ ...base, phase: "stopped", startedAt: null, idleStopAt: null, reason: "month-limit", usage: { ...base.usage, usedMs: 41 * HOUR } }, "claude-sonnet-5-5");
  expect(s.container).toEqual({ phase: "stopped", startedAt: null, turnActive: false, stopAt: null, stopBy: null, lastStopReason: "month-limit" });
  expect(s.usage.remainingMs).toBe(0);
  expect(s.defaultModel).toBe("claude-sonnet-5-5");
  expect(publicStatus({ ...base, phase: "starting", idleStopAt: null }, null).container).toMatchObject({ stopAt: null, stopBy: null, lastStopReason: null });
});

test("画面から始めたセッションは run も issue も無い。消えたものは gone", () => {
  const s = publicSession(
    { threadId: "t", title: "x", repo: null, branch: null, worktreePath: null, threadPath: null, status: "running", createdAt: 1, updatedAt: 2, pr: null, runId: null, issue: null, source: "ui", error: null, gone: true },
    "https://h",
    "en",
  );
  expect(s).toMatchObject({ state: "running", runId: null, threadUrl: null, gone: true, source: "ui" });
});

test("issue の run は issue の番号、失敗は種類と理由だけ", () => {
  const r: Run = {
    id: "r_abcdef", repo: "me/app", issue: 7, title: "t", source: null, model: null, state: "failed", createdAt: 1, updatedAt: 2, endedAt: 3, branch: "b", base: "main",
    turns: 1, answered: 0, nudged: 0, retries: 0, tokenId: "t_x", error: { kind: "limit", message: "上限", resetAt: 99 },
  };
  expect(runMeta(r, "en")).toMatchObject({ kind: "issue", issue: 7, pr: null, model: null, endedAt: 3, error: { kind: "limit", message: "上限" } });
});
