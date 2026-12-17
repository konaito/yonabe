// MCP の読むだけの道具が返す形。DO が持つ値から、許可した項目だけを拾う。
// 鍵、GitHub のトークンとアカウント、ログ、API トークンの id、run に送った文は入れない（test/mcp.test.ts、test/meta.test.ts）
import { inMain, stateOf, type Session } from "./history";
import type { StopReason } from "./limits";
import { render, type Lang } from "./messages";
import { modelFor, type Run } from "./runs";

/** DO の status() のうち、ここで読む項目 */
export type StatusSource = {
  now: number;
  phase: "stopped" | "starting" | "running" | "stopping";
  startedAt: number | null;
  turnActive: boolean;
  idleStopAt: number | null;
  reason: StopReason | null;
  usage: { month: string; usedMs: number; limitMs: number };
  limits: { sessionMs: number; idleMs: number; disabled: boolean };
  runs: { queued: number; running: number; holdUntil: number | null };
  /** API の run で動いている、main 以外のコンテナの数 */
  runContainers?: number;
};

export function publicSession(s: Session, origin: string, lang: Lang) {
  return {
    threadId: s.threadId,
    title: s.title,
    repo: s.repo,
    branch: s.branch,
    state: stateOf(s),
    t3Status: s.status,
    source: s.source,
    issue: s.issue,
    runId: s.runId,
    pr: s.pr ? { number: s.pr.number, url: s.pr.url, state: s.pr.state } : null,
    error: s.error === null ? null : render(s.error, lang),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    threadUrl: s.threadPath && inMain(s) ? `${origin}${s.threadPath}` : null,
    gone: Boolean(s.gone),
    worktreeRemoved: Boolean(s.worktreeRemoved),
  };
}

export function runMeta(r: Run, lang: Lang) {
  return {
    id: r.id,
    kind: r.kind ?? "issue",
    state: r.state,
    repo: r.repo,
    issue: (r.kind ?? "issue") === "issue" ? r.issue : null,
    pr: r.prNumber ?? r.pr ?? null,
    prUrl: r.prUrl ?? null,
    model: r.model,
    turns: r.turns,
    createdAt: r.createdAt,
    startedAt: r.startedAt ?? null,
    endedAt: r.endedAt ?? null,
    error: r.error ? { kind: r.error.kind, message: render(r.error.message, lang), code: typeof r.error.message === "string" ? null : r.error.message.code } : null,
  };
}

type StopBy = "idle" | "max-session" | "month-limit";

export function publicStatus(s: StatusSource, defaultModel: string | null) {
  const remainingMs = Math.max(0, s.usage.limitMs - s.usage.usedMs);
  const candidates: [number, StopBy][] =
    s.phase === "running" && s.startedAt !== null
      ? [
          ...(s.idleStopAt !== null ? ([[s.idleStopAt, "idle"]] as [number, StopBy][]) : []),
          [s.startedAt + s.limits.sessionMs, "max-session"],
          [s.now + remainingMs, "month-limit"],
        ]
      : [];
  const next = candidates.sort((a, b) => a[0] - b[0])[0] ?? null;
  return {
    now: s.now,
    container: {
      phase: s.phase,
      startedAt: s.startedAt,
      turnActive: s.turnActive,
      stopAt: next ? next[0] : null,
      stopBy: next ? next[1] : null,
      lastStopReason: s.phase === "stopped" ? s.reason : null,
    },
    usage: { month: s.usage.month, usedMs: s.usage.usedMs, limitMs: s.usage.limitMs, remainingMs },
    runs: { running: s.runs.running, queued: s.runs.queued, claudeLimitedUntil: s.runs.holdUntil },
    ...(s.runContainers ? { runContainers: s.runContainers } : {}),
    limits: { idleMs: s.limits.idleMs, sessionMs: s.limits.sessionMs, disabled: s.limits.disabled },
    defaultModel: modelFor(null, defaultModel),
  };
}
