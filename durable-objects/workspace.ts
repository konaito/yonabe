// 作業場所の持ち主。コンテナを起こす・止める・保存する判断と、鍵と使用時間の記録は全部ここに集める。
//
//   stopped → starting → running → stopping → stopped
//
// 費用の歯止め（数は lib/limits.ts と lib/settings.ts）
//   - コンテナは1台だけ（lib/container.ts の ID が固定で、起こすのは start() だけ）
//   - 今月の時間が上限なら start() が断る。動いている途中で届いたら止める
//   - alarm は running の間だけ1分ごとに続く。ターンが動いていると確かめられたときだけ期限が延びる。
//     確かめられなければ延びないので、最後に確かめたターンから IDLE_MINUTES で止まる。どの場合も MAX_SESSION_HOURS で止まる
//   - 失敗のやり直しは、保存が3回、停止が5回まで
//   - API の run（lib/runs.ts）が動いている間は、ターンが動いているのと同じに扱う。run だけが起こしたコンテナは、
//     run が全部終わってターンも無ければ3分で止める。run のための alarm は足さず、同じ1分ごとの alarm で進める
import { DurableObject } from "cloudflare:workers";
import { defineDurableObject } from "void/durable";
import { createStorage } from "void/storage";
import type { ClaudeAuth, ClaudeKind } from "../lib/claude-auth";
import * as container from "../lib/container";
import { checkpointDue } from "../lib/checkpoint";
import { open, seal, toB64 } from "../lib/crypto";
import {
  commentIssue,
  commitIdentity,
  fetchFeedback,
  fetchIssue,
  fetchPull,
  fetchPullState,
  fetchRepo,
  fetchRepoInfo,
  findPull,
  GitHubError,
  listRepoClues,
  listRepos,
  updatePullBody,
  type GitHubKind,
  type GitHubUser,
  type PullInfo,
  type Repo,
  type RepoClue,
} from "../lib/github";
import { changed, feedbackPrompt, findByPr, hasFeedback, prunable, pushToHead, sessionOf, sessionsView, textPrompt, type HistoryQuery, type Session as HistoryEntry, type T3Thread } from "../lib/history";
import { githubPlaceholder, type EgressSecrets } from "../lib/egress";
import { defaultOf, findToken, putToken, removeToken, tokenFor, type StoredToken } from "../lib/github-tokens";
import {
  checkOverrides,
  costRates,
  effectiveLimits,
  fileLimits,
  INSTANCE_SPECS,
  isInstanceType,
  LIMIT_RANGE,
  monthOf,
  readLimits,
  stopReason,
  usedMs,
  type Overrides,
  type StopReason,
  type Usage,
} from "../lib/limits";
import {
  actionable,
  CLUES_MS,
  defersSave,
  handover,
  hiddenThreads,
  isScratchThread,
  joinSessions,
  KEEP_LINKS,
  lastPosition,
  lostTargets,
  MAX_TRIES,
  modelOf,
  needsStop,
  newLink,
  parseStarts,
  pastSessions,
  POLL_MS,
  projectLinks,
  scratchProjects,
  overdue,
  SOURCE_WAIT_MS,
  sourceVerdict,
  sourceView,
  TARGET_STOP_MS,
  threadPathOf,
  utterances,
  type ArchiveResult,
  type LinkState,
  type LinkView,
  type Start,
  type StoredLink,
} from "../lib/links";
import { McpRegistry } from "../lib/mcp-registry";
import type { McpCall } from "../lib/mcp-servers";
import { AppError, msg, textOf, type Code, type Text } from "../lib/messages";
import { redact } from "../lib/redact";
import {
  branchOf,
  buildPrompt,
  failureComment,
  hashToken,
  isActive,
  isModel,
  modelFor,
  newApiToken,
  newRunId,
  nextStep,
  pickNext,
  retryDelay,
  runFileBody,
  runFileName,
  startFailure,
  withCloses,
  type ApiToken,
  type Run,
  type RunError,
  type RunRequest,
  type RunState,
} from "../lib/runs";
import {
  addNeed,
  checkName,
  checkRepoSize,
  checkValue,
  emptyEnv,
  envKey,
  envReadyText,
  MAX_REPOS,
  needsEnvComment,
  parseReports,
  publicEnv,
  readyThreads,
  resumable,
  type RepoEnv,
} from "../lib/repo-env";
import { PERSON, PERSON_SCOPE, refuseRun, refuseSession, refuseText, repoAllowed, scopeOf, type TokenScope } from "../lib/token-scope";

type Env = { AGENT_CLOUD_SECRET: string; STORAGE: R2Bucket } & Record<string, unknown>;
type Phase = "stopped" | "starting" | "running" | "stopping";
type Session = {
  id: string;
  phase: Phase;
  startedAt: number;
  /** 動いているターンを最後に確かめた時刻。始めは起動し終えた時刻 */
  lastTurnAt: number;
  turnActive: boolean;
  savedAt: number;
  /** 起動の各段が終わるまでの、押してからのミリ秒 */
  marks: Record<string, number>;
  reason?: StopReason;
  tries: number;
  /** API の run が起こし、人が起動も repo を開く操作もしていない */
  apiOnly?: boolean;
  /** 候補の道具が使う repo の一覧を、最後に GitHub から読み始めた時刻 */
  cluesAt?: number;
  /** 最後に見た Codex のログインのファイルの時刻（lib/checkpoint.ts） */
  codexAuthAt?: number | null;
};
/** kind が無いのは、setup-token を受ける前に保存した API キー */
type StoredKey = { box: string; savedAt: number; kind?: ClaudeKind };
type Chosen = { owner: string | null };
/** repo を開く仕事。alarm が順に進める。一度に1つだけ */
type RepoJob = { name: string; state: "queued" | "opening" | "ready" | "failed"; at: number; tries: number; path?: string; error?: Text };
/** 断るときは、言語を決めない文（lib/messages.ts の Msg）を返す。文にするのは routes */
type Result = { ok: true } | { ok: false; error: Text };
type Bearer = { box: string; issuedAt: number };
/** broken は、戻そうとして戻せなかったもの。次からは試さず、次に保存したときに消す */
type Backup = { object: string; keyBox: string; size: number; at: number; live: boolean; broken?: boolean };
/** 一番新しい退避を戻せず、古いものから戻したときの記録。画面に出す */
type RestoreFallback = { at: number; from: number; skipped: number; error: Text };
type LogEntry = { at: number; event: string; [k: string]: unknown };

const TICK_MS = 60_000;
const KEEP_BACKUPS = 3;
const BEARER_REUSE_MS = 20 * 24 * 3_600_000;
/** ログに出す英語の文 */
const message = (e: unknown) => redact(e instanceof Error ? e.message : String(e)).slice(0, 500);
const CLAUDE_PURPOSE = { "api-key": "anthropic-api-key", "setup-token": "claude-setup-token" } as const;
const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));
const pending = (j: RepoJob | undefined) => j?.state === "queued" || j?.state === "opening";
/** run の記録を残す数。古いものから消す */
const KEEP_RUNS = 500;
/** 控えの PR の状態を GitHub で確かめ直す間隔と、1回に確かめる数 */
const PR_REFRESH_MS = 5 * 60_000;
const PR_REFRESH_MAX = 20;
/** 1回の見回りで読み直すスレッドと、片付ける worktree の数 */
const SYNC_READS = 30;
const PRUNE_PER_TICK = 3;
type ClaudeHold = { until: number; message: Text };
export type CreateRunResult = { status: 200 | 202 | 400 | 403 | 404 | 409 | 422 | 429 | 503; run?: Run; error?: Text };

class WorkspaceObject extends DurableObject<Env> {
  private get kv() {
    return this.ctx.storage;
  }
  /** 画面で保存した上限を読むのはここだけ。読むだけで書かない */
  private async overrides() {
    return (await this.kv.get<Overrides>("limitOverrides")) ?? {};
  }
  private async limits() {
    return readLimits(this.env, await this.overrides());
  }
  private session() {
    return this.kv.get<Session>("session");
  }
  private async patch(p: Partial<Session>) {
    const s = await this.session();
    if (s) await this.kv.put("session", { ...s, ...p });
  }
  private async note(event: string, data: Record<string, unknown> = {}) {
    const log = (await this.kv.get<LogEntry[]>("log")) ?? [];
    await this.kv.put("log", [{ at: Date.now(), event, ...data }, ...log].slice(0, 60));
    console.log(JSON.stringify({ workspace: event, ...data }));
  }

  // ---- 画面と中継から呼ぶ

  async status() {
    const now = Date.now();
    const [s, usage, key, backups, log, lastError, tokens, chosen, repo, fallback, envRev] = await Promise.all([
      this.session(),
      this.kv.get<Usage>("usage"),
      this.kv.get<StoredKey>("apiKey"),
      this.kv.get<Backup[]>("backups"),
      this.kv.get<LogEntry[]>("log"),
      this.kv.get<Text>("lastError"),
      this.tokens(),
      this.kv.get<Chosen>("githubDefault"),
      this.kv.get<RepoJob>("repoJob"),
      this.kv.get<RestoreFallback>("restoreFallback"),
      this.kv.get<number>("envRev"),
    ]);
    const main = defaultOf(tokens, chosen);
    const l = await this.limits();
    const up = s && s.phase !== "stopped";
    return {
      now,
      phase: s?.phase ?? ("stopped" as Phase),
      startedAt: up ? s.startedAt : null,
      turnActive: up ? s.turnActive : false,
      idleStopAt: s?.phase === "running" ? s.lastTurnAt + l.idleMs : null,
      marks: s?.marks ?? {},
      reason: s?.reason ?? null,
      lastError: lastError ?? null,
      key: key ? { kind: key.kind ?? ("api-key" as ClaudeKind), savedAt: key.savedAt } : null,
      github: tokens.map((t) => ({ owner: t.owner, kind: t.kind, login: t.user.login, savedAt: t.savedAt, isDefault: t === main })),
      repo: repo ? { name: repo.name, state: repo.state, at: repo.at, error: repo.error ?? null } : null,
      backup: backups?.[0] ? { at: backups[0].at, size: backups[0].size, live: backups[0].live } : null,
      restoreFallback: fallback ?? null,
      usage: { month: monthOf(now), usedMs: usedMs(usage, now) + (up ? now - s.startedAt : 0), limitMs: l.monthMs },
      limits: { sessionMs: l.sessionMs, idleMs: l.idleMs, disabled: l.disabled },
      log: log ?? [],
      runs: await this.runSummary(now),
      envRev: envRev ?? 0,
    };
  }

  /** 中継に要るものだけ。動いていなければ null（中継はコンテナを起こさない） */
  async access(): Promise<{ bearer: string } | null> {
    const [s, b] = await Promise.all([this.session(), this.kv.get<Bearer>("bearer")]);
    if (s?.phase !== "running" || !b) return null;
    return { bearer: await open(b.box, this.env.AGENT_CLOUD_SECRET, "t3-bearer") };
  }

  /** apiOnly は API の run が起こすとき。人が起動したら（動いている途中でも）false に戻す */
  async start(apiOnly = false): Promise<Result> {
    const s = await this.session();
    if (s && s.phase !== "stopped") {
      if (!apiOnly && s.apiOnly) await this.patch({ apiOnly: false });
      return { ok: true };
    }
    const now = Date.now();
    const l = await this.limits();
    if (l.disabled) return { ok: false, error: msg("disabled") };
    if (usedMs(await this.kv.get<Usage>("usage"), now) >= l.monthMs) return { ok: false, error: msg("month_limit", { hours: l.monthMs / 3_600_000 }) };
    const next: Session = { id: crypto.randomUUID(), phase: "starting", startedAt: now, lastTurnAt: now, turnActive: false, savedAt: now, marks: {}, tries: 0, apiOnly };
    await this.kv.put("session", next);
    await this.kv.delete("lastError");
    await this.kv.setAlarm(now);
    return { ok: true };
  }

  async stop(reason: StopReason = "user") {
    const s = await this.session();
    if (s?.phase === "stopping" && (await this.kv.getAlarm()) === null) {
      await this.kv.setAlarm(Date.now());
      return { ok: true as const };
    }
    if (s?.phase !== "running") return { ok: false as const, error: msg("not_running") };
    await this.beginStop(reason);
    return { ok: true as const };
  }

  /** 認証の情報は動いている t3 の環境変数に残るので、変えたら止める。新しいものは次の起動から使う */
  async setKey(a: ClaudeAuth) {
    await this.kv.put("apiKey", { kind: a.kind, box: await seal(a.value, this.env.AGENT_CLOUD_SECRET, CLAUDE_PURPOSE[a.kind]), savedAt: Date.now() } satisfies StoredKey);
    await this.note("key-saved", { kind: a.kind });
    await this.stop("key-changed");
  }
  async deleteKey() {
    await this.kv.delete("apiKey");
    await this.note("key-deleted");
    await this.stop("key-changed");
  }

  // ---- GitHub

  private async tokens() {
    return (await this.kv.get<StoredToken[]>("githubTokens")) ?? [];
  }
  private unseal(t: StoredToken) {
    return open(t.box, this.env.AGENT_CLOUD_SECRET, "github-token");
  }

  /** コンテナからの GitHub と Anthropic への要求に付ける値。Worker の中継（lib/egress.ts）だけが呼ぶ。コンテナには渡さない */
  async egressSecrets(): Promise<EgressSecrets> {
    const list = await this.tokens();
    const key = await this.kv.get<StoredKey>("apiKey");
    const kind = key?.kind ?? "api-key";
    return {
      claude: key ? { kind, value: await open(key.box, this.env.AGENT_CLOUD_SECRET, CLAUDE_PURPOSE[kind]) } : null,
      github: await Promise.all(list.map(async (t) => ({ owner: t.owner, token: await this.unseal(t) }))),
    };
  }

  async setGitHubToken(t: { owner: string | null; kind: GitHubKind; value: string; user: GitHubUser }) {
    const box = await seal(t.value, this.env.AGENT_CLOUD_SECRET, "github-token");
    await this.kv.put("githubTokens", putToken(await this.tokens(), { owner: t.owner, kind: t.kind, user: t.user, box, savedAt: Date.now() }));
    await this.note("github-saved", { owner: t.owner, kind: t.kind });
    await this.githubChanged();
  }
  async deleteGitHubToken(owner: string | null) {
    await this.kv.put("githubTokens", removeToken(await this.tokens(), owner));
    await this.note("github-deleted", { owner });
    await this.githubChanged();
  }
  async setGitHubDefault(owner: string | null): Promise<Result> {
    if (!findToken(await this.tokens(), owner)) return { ok: false, error: msg("github_token_not_found") };
    await this.kv.put("githubDefault", { owner } satisfies Chosen);
    await this.githubChanged();
    return { ok: true };
  }
  /** 動いているコンテナのトークンを入れ替える。入れ替えられなければ、古いものを残さないように止める */
  private async githubChanged() {
    await this.kv.put("githubRev", crypto.randomUUID());
    if ((await this.session())?.phase !== "running") return;
    this.ctx.waitUntil(this.writeClues());
    try {
      await this.applyGitHub();
    } catch (e) {
      console.error(`github: ${message(e)}`);
      await this.stop("key-changed");
    }
  }
  /** コンテナの中の置き場は1つなので、入れ替えは1つずつ順に行う。待っている間に変わった分は、後のものがまとめて置く */
  private githubQueue: Promise<unknown> = Promise.resolve();
  private applyGitHub(): Promise<void> {
    const run = this.githubQueue.then(async () => {
      const list = await this.tokens();
      const main = defaultOf(list, await this.kv.get<Chosen>("githubDefault"));
      // コンテナには値でなく目印を置く。Worker の中継が目印を本物に替える
      const tokens = list.map((t) => ({ owner: t.owner, token: githubPlaceholder(t.owner), ...commitIdentity(t.user) }));
      await container.applyGitHub({ default: main?.owner ?? null, tokens });
    });
    this.githubQueue = run.catch(() => {});
    return run;
  }

  // ---- 外部の MCP。登録と記録は lib/mcp-registry.ts、中継は lib/mcp-gateway.ts

  private readonly mcp = new McpRegistry(
    this.ctx.storage,
    this.env.AGENT_CLOUD_SECRET,
    async () => (await this.activeRuns()).filter((r) => r.state !== "queued").map((r) => r.id),
    (p) => this.ctx.waitUntil(p),
  );

  listMcp() {
    return this.mcp.view();
  }
  async setMcp(s: Parameters<McpRegistry["set"]>[0]) {
    return this.mcpSaved(await this.mcp.set(s));
  }
  private async mcpSaved(r: Awaited<ReturnType<McpRegistry["set"]>>) {
    if (r.ok) {
      await this.note("mcp-saved", { name: r.server.name, auth: r.server.auth });
      if (r.added) await this.mcpChanged();
    }
    return r;
  }
  connectMcp(p: Parameters<McpRegistry["connect"]>[0]) {
    return this.mcp.connect(p);
  }
  async finishMcp(c: Parameters<McpRegistry["finishConnect"]>[0]) {
    const r = await this.mcpSaved(await this.mcp.finishConnect(c));
    if (!r.ok) await this.note("mcp-connect-failed", { code: r.error.code });
    return r;
  }
  async updateMcp(name: string, p: Parameters<McpRegistry["update"]>[1]) {
    const r = await this.mcp.update(name, p);
    if (r.ok) await this.note("mcp-scoped", { name, runs: r.server.runs, tools: r.server.tools.filter((t) => t.allowed).length });
    return r;
  }
  async deleteMcp(name: string) {
    const r = await this.mcp.disconnect(name);
    if (r.removed) {
      await this.note("mcp-deleted", { name, revoked: r.revoked });
      await this.mcpChanged();
    }
    return r;
  }
  /** コンテナからの要求の中継（lib/mcp-gateway.ts）だけが呼ぶ */
  mcpOpen(name: string, tool: string | null) {
    return this.mcp.mcpOpen(name, tool);
  }
  mcpRenew(name: string, rev: string) {
    return this.mcp.mcpRenew(name, rev);
  }
  mcpDone(call: string, outcome: McpCall["outcome"], bytes: number) {
    return this.mcp.mcpDone(call, outcome, bytes);
  }
  private async mcpChanged() {
    await this.kv.put("mcpRev", crypto.randomUUID());
    if ((await this.session())?.phase === "running") await this.applyMcp();
  }
  private mcpQueue: Promise<unknown> = Promise.resolve();
  /** 失敗してもコンテナは止めない。消したサーバは中継が断るので、古い設定が残っても上流には届かない */
  private applyMcp(): Promise<void> {
    const run = this.mcpQueue.then(async () => {
      try {
        await container.applyMcp(await this.mcp.names());
      } catch (e) {
        await this.note("mcp-apply-failed", { error: message(e) });
      }
    });
    this.mcpQueue = run;
    return run;
  }

  /** 預かったトークンで読める repo。読めなかったトークンは、owner と理由を返す */
  async repos(): Promise<{ repos: Repo[]; errors: { owner: string | null; error: Text }[] }> {
    const seen = new Map<string, Repo>();
    const errors: { owner: string | null; error: Text }[] = [];
    await Promise.all(
      (await this.tokens()).map(async (t) => {
        try {
          for (const r of await listRepos(await this.unseal(t), t.owner, t.user.login)) seen.set(r.name, r);
        } catch (e) {
          errors.push({ owner: t.owner, error: textOf(e) });
        }
      }),
    );
    return { repos: [...seen.values()], errors };
  }

  /**
   * repo を開く。止まっていれば起こし、無ければ clone、あれば取り込み、t3 のプロジェクトに足す。
   * 受け付けるとすぐ返り、進み具合は status の repo に出る。同じ repo で何度呼んでもよい
   */
  async openRepo(name: string): Promise<Result> {
    const now = await this.kv.get<RepoJob>("repoJob");
    if (now && pending(now)) return now.name.toLowerCase() === name.toLowerCase() ? { ok: true } : { ok: false, error: msg("repo_busy", { repo: now.name }) };
    const t = tokenFor(await this.tokens(), name);
    const owner = name.split("/")[0];
    if (!t) return { ok: false, error: msg("github_token_missing", { owner }) };
    let repo: Repo;
    try {
      repo = await fetchRepo(await this.unseal(t), name);
    } catch (e) {
      return { ok: false, error: msg("about_repo", { repo: name, reason: textOf(e) }) };
    }
    if ((await this.session())?.phase === "stopping") return { ok: false, error: msg("stopping") };
    await this.kv.put("repoJob", { name: repo.name, state: "queued", at: Date.now(), tries: 0 } satisfies RepoJob);
    const started = await this.start(false);
    if (!started.ok) {
      await this.kv.delete("repoJob");
      return started;
    }
    // 起動の途中なら、起動し終えた後の alarm が進める
    if ((await this.session())?.phase === "running") await this.kv.setAlarm(Date.now());
    return { ok: true };
  }

  /** 失敗しても投げない（コンテナは動かし続ける）。途中で切れたら1回だけやり直す */
  private async runRepoJob() {
    const job = await this.kv.get<RepoJob>("repoJob");
    if (!job || !pending(job)) return false;
    const put = (p: Partial<RepoJob>) => this.kv.put("repoJob", { ...job, at: Date.now(), ...p });
    if (job.tries >= 2) {
      await put({ state: "failed", error: msg("repo_open_interrupted") });
      return false;
    }
    await put({ state: "opening", tries: job.tries + 1 });
    try {
      const t0 = Date.now();
      const r = await container.openRepo(job.name);
      await put({ state: "ready", path: r.path });
      await this.note("repo-opened", { repo: job.name, cloned: r.cloned, added: r.added, ms: Date.now() - t0 });
    } catch (e) {
      await put({ state: "failed", error: textOf(e) });
      await this.note("repo-failed", { repo: job.name, error: message(e) });
    }
    return true;
  }

  // ---- No project の会話から始めた repo の会話（lib/links.ts、docs/08）
  //
  // 1件は link:<id>。スレッドごとの id の並び（linkBy:<threadId>、新しい順）、全部の id の並び（linkIds、新しい順）、
  // 始めている途中の id（linkActive）を別に持つ。頼みを拾うのは画面の問い合わせと1分ごとの見回り、
  // clone とスレッドを起こすのは alarm だけ。新しい alarm の周期は足さない

  private getLink(id: string) {
    return this.kv.get<StoredLink>(`link:${id}`);
  }
  private async allLinks(): Promise<StoredLink[]> {
    return [...(await this.kv.list<StoredLink>({ prefix: "link:" })).values()];
  }
  private async activeLinks(): Promise<StoredLink[]> {
    const ids = (await this.kv.get<string[]>("linkActive")) ?? [];
    const m = ids.length ? await this.kv.get<StoredLink>(ids.map((id) => `link:${id}`)) : new Map<string, StoredLink>();
    return [...m.values()].filter((l) => l.state === "starting");
  }
  /** only を渡すと、その状態のときだけ書く。始めている間に本人が戻したものを、後から上書きしないため。書けなければ null */
  private async patchLink(id: string, p: Partial<StoredLink>, only?: LinkState): Promise<StoredLink | null> {
    const l = await this.getLink(id);
    if (!l || (only && l.state !== only)) return null;
    const next = { ...l, ...p };
    await this.kv.put(`link:${id}`, next);
    if (next.state !== "starting") await this.kv.put("linkActive", ((await this.kv.get<string[]>("linkActive")) ?? []).filter((x) => x !== id));
    return next;
  }
  private async failLink(id: string, error: Text) {
    if (await this.patchLink(id, { state: "failed", step: "done", error }, "starting")) await this.note("link-failed", { link: id, error: typeof error === "string" ? error : error.code });
  }

  /** t3 の MCP を読む。トークンが断られたら、作り直して1回だけやり直す */
  private async withMcp<T>(read: (token: string) => Promise<T>): Promise<T> {
    try {
      return await read(await this.mcpToken());
    } catch (e) {
      if (!(e instanceof container.McpAuthError)) throw e;
      await this.kv.delete("mcpToken");
      return read(await this.mcpToken());
    }
  }

  private async ingestStarts(raw: unknown) {
    for (const s of parseStarts(raw)) {
      try {
        await this.createLink(s);
      } catch (e) {
        await this.note("link-refused", { repo: s.repo, thread: s.thread, error: message(e) });
      }
    }
  }

  /** 頼みを控えにする。No project の会話からのものだけを受け、同じ会話で始めている途中のものがあれば捨てる */
  private async createLink(s: Start) {
    const [head, projects] = await Promise.all([
      this.withMcp((t) => container.readHead(t, s.thread)),
      this.withMcp((t) => container.mcpTool(t, "t3_project_list", { limit: 500 })) as Promise<{ projects?: { id: string; workspaceRoot?: string }[] }>,
    ]);
    const path = threadPathOf(head);
    if (!path || !isScratchThread(head, scratchProjects(projects.projects ?? []))) return void (await this.note("link-refused", { repo: s.repo, thread: s.thread, error: "not a conversation without a project" }));
    if ((await this.activeLinks()).some((l) => l.source.threadId === s.thread)) return;
    const l = newLink(s, { threadId: s.thread, path }, Date.now());
    const ids = [l.id, ...((await this.kv.get<string[]>("linkIds")) ?? [])];
    const by = (await this.kv.get<string[]>(`linkBy:${s.thread}`)) ?? [];
    await this.kv.put({
      [`link:${l.id}`]: l,
      [`linkBy:${s.thread}`]: [l.id, ...by].slice(0, 50),
      linkIds: ids.slice(0, KEEP_LINKS),
      linkActive: [...((await this.kv.get<string[]>("linkActive")) ?? []), l.id],
    });
    for (const id of ids.slice(KEEP_LINKS)) await this.forgetLink(id);
    await this.note("link-starting", { link: l.id, repo: l.repo });
    await this.patch({ apiOnly: false });
    await this.kv.setAlarm(Date.now());
  }
  private async forgetLink(id: string) {
    const l = await this.getLink(id);
    await this.kv.delete(`link:${id}`);
    for (const t of [l?.source.threadId, l?.target?.threadId]) {
      if (!t) continue;
      const left = ((await this.kv.get<string[]>(`linkBy:${t}`)) ?? []).filter((x) => x !== id);
      if (left.length) await this.kv.put(`linkBy:${t}`, left);
      else await this.kv.delete(`linkBy:${t}`);
    }
  }

  /** 画面の問い合わせのたびに呼ぶ。頼みを拾い、元の会話のターンが終わっていれば alarm を早める。止まったコンテナは起こさない */
  private polledAt = 0;
  private async pollStarts() {
    if (Date.now() - this.polledAt < POLL_MS || (await this.session())?.phase !== "running") return;
    this.polledAt = Date.now();
    try {
      if (!(await container.running())) return;
      await this.ingestStarts(await container.takeProjectStarts());
      const waiting = (await this.activeLinks()).filter((l) => l.step === "wait");
      for (const l of waiting) {
        if (sourceVerdict(await this.withMcp((t) => container.readHead(t, l.source.threadId))) === "running") continue;
        await this.kv.setAlarm(Date.now());
        break;
      }
    } catch (e) {
      console.error(`links: ${message(e)}`);
    }
  }

  /** alarm ごとに1回。始めている途中のものがあれば true */
  private async linkTick(): Promise<boolean> {
    const active = await this.activeLinks();
    for (const l of active) {
      try {
        await this.advanceLink(l.id);
      } catch (e) {
        await this.note("link-step-failed", { link: l.id, error: message(e) });
        const cur = await this.getLink(l.id);
        if (cur?.step === "open" || (cur?.step === "wait" && overdue(cur, Date.now()))) await this.failLink(l.id, textOf(e));
        else if (cur?.step === "launch") {
          // t3 がはっきり断ったものは、やり直しても同じなので止める（startRun と同じ）
          const f = startFailure(message(e), Date.now());
          if (!f.retry || cur.launches >= MAX_TRIES) await this.failLink(l.id, f.error.message);
        }
      }
    }
    return active.length > 0;
  }

  private async advanceLink(id: string) {
    let l = (await this.getLink(id)) ?? null;
    if (l?.state !== "starting") return;
    if (l.step === "open") {
      if (l.opens >= MAX_TRIES) return this.failLink(id, msg("repo_open_interrupted"));
      l = await this.patchLink(id, { opens: l.opens + 1 }, "starting");
      if (!l) return;
      const t = tokenFor(await this.tokens(), l.repo);
      if (!t) return this.failLink(id, msg("github_token_missing", { owner: l.repo.split("/")[0] }));
      const took = { infoMs: Date.now(), openMs: 0, waitMs: 0 };
      const info = await fetchRepoInfo(await this.unseal(t), l.repo);
      took.openMs = Date.now();
      took.infoMs = took.openMs - took.infoMs;
      const opened = await container.openRepo(info.name);
      took.openMs = Date.now() - took.openMs;
      this.took.set(id, took);
      l = await this.patchLink(id, { repo: info.name, base: info.defaultBranch, repoPath: opened.path, step: "wait" }, "starting");
    }
    if (l?.step === "wait") {
      const t0 = Date.now();
      if (!(await this.sourceEnded(l))) return;
      const took = this.took.get(id);
      if (took) took.waitMs = Date.now() - t0;
      l = await this.patchLink(id, { step: "launch" }, "starting");
    }
    if (l?.step !== "launch") return;
    if (l.launches >= MAX_TRIES) return this.failLink(id, msg("link_start_interrupted"));
    const launch = this.launchLink(l);
    this.launching.set(id, launch);
    try {
      await launch;
    } finally {
      this.launching.delete(id);
    }
  }

  private async sourceEnded(l: StoredLink): Promise<boolean> {
    for (const until = Date.now() + SOURCE_WAIT_MS; ; await sleep(400)) {
      const v = sourceVerdict(await this.withMcp((t) => container.readHead(t, l.source.threadId)));
      if (v === "ended") return true;
      if (v === "stopped") await this.failLink(l.id, msg("link_source_stopped"));
      else if (overdue(l, Date.now())) await this.failLink(l.id, msg("link_source_running"));
      if ((await this.getLink(l.id))?.state !== "starting" || Date.now() > until) return false;
    }
  }

  /** スレッドを起こしている途中のもの。「戻す」は、終わるのを待ってから止める */
  private launching = new Map<string, Promise<void>>();
  /** link-ready の記録に添える内訳 */
  private took = new Map<string, { infoMs: number; openMs: number; waitMs: number }>();
  private async launchLink(before: StoredLink) {
    const t0 = Date.now();
    const l = await this.patchLink(before.id, { launches: before.launches + 1 }, "starting");
    if (!l?.repoPath) return;
    const { thread: head, items } = await this.withMcp((t) => container.readMessages(t, l.source.threadId));
    const upTo = lastPosition(items);
    const title = head.title?.trim() || l.repo;
    let startedAt = Date.now();
    let threadId = l.launches > 1 ? await this.findLaunched(l, title) : null;
    if (!threadId) {
      const past = pastSessions(await this.sessionList(), l.repo, [l.source.threadId]);
      if (!(await this.patchLink(l.id, { upTo }, "starting"))) return;
      startedAt = Date.now();
      const started = await container.startThread({
        path: l.repoPath,
        base: `origin/${l.base}`,
        branch: l.branch,
        title,
        model: modelFor(modelOf(head), await this.kv.get<string>("defaultModel")),
        message: handover(l, utterances(items, upTo), past, head.worktreePath ?? null),
        key: l.id,
      });
      threadId = started.threadId;
    }
    const at = threadId;
    const startMs = Date.now() - startedAt;
    // 先に保存する。この後で切れても、同じ控えのスレッドをもう1つ作らない
    const fallback = l.source.path.replace(/[^/]+$/, encodeURIComponent(at));
    await this.patchLink(l.id, { target: { threadId: at, path: fallback } });
    await this.kv.put(`linkBy:${at}`, [l.id]);
    const path = await this.withMcp((t) => container.readHead(t, at)).then(threadPathOf, () => null);
    const ready = await this.patchLink(l.id, { target: { threadId: at, path: path ?? fallback }, state: "ready", step: "done", readyAt: Date.now() }, "starting");
    if (!ready) return void (await container.stopThread(at));
    await this.note("link-ready", { link: l.id, repo: l.repo, ...this.took.get(l.id), startMs, ms: Date.now() - t0 });
    this.took.delete(l.id);
    this.ctx.waitUntil(this.writeLinks());
  }

  /** 前の試みが途中で切れていたら、そのスレッドを使う。題は元の会話と同じなので、控えが決めたブランチの名前で見分ける */
  private async findLaunched(l: StoredLink, title: string): Promise<string | null> {
    const found = (await this.withMcp((t) => container.mcpTool(t, "t3_thread_list", { allProjects: true, titleContains: title, limit: 30 }))) as { threads?: { threadId: string }[] };
    for (const x of found.threads ?? []) if (x.threadId !== l.source.threadId && (await this.withMcp((t) => container.readHead(t, x.threadId))).branch === l.branch) return x.threadId;
    return null;
  }

  /** GET /yonabe/api/links?thread= の中身 */
  async linkOf(thread: string): Promise<LinkView<StoredLink>> {
    await this.pollStarts();
    const id = ((await this.kv.get<string[]>(`linkBy:${thread}`)) ?? [])[0];
    const link = id ? await this.getLink(id) : undefined;
    if (!link) return { link: null, role: null };
    if (link.source.threadId === thread) {
      const target = link.target?.threadId;
      const [source, sess, session] = await Promise.all([this.kv.get<HistoryEntry>(`sess:${thread}`), target ? this.kv.get<HistoryEntry>(`sess:${target}`) : undefined, this.session()]);
      return sourceView(link, source, sess, session?.startedAt ?? 0);
    }
    if ((await this.session())?.phase !== "running" || !(await container.running())) return { link, role: "target", after: null };
    try {
      const [from, head, sess] = await Promise.all([
        this.withMcp((t) => container.readMessages(t, link.source.threadId)),
        this.withMcp((t) => container.readHead(t, thread)),
        this.kv.get<HistoryEntry>(`sess:${thread}`),
      ]);
      const branch = head.branch ?? link.branch;
      // worktree がまだ無ければ何も残らない。git で確かめられないときは、残るものを隠さないよう、ブランチの名前を出す
      const unknown = { kept: true, changes: false };
      const left = !head.worktreePath ? { kept: false, changes: false } : link.base ? await container.worktreeLeft(head.worktreePath, branch, link.base).catch(() => unknown) : unknown;
      const pr = sess?.pr ? { number: sess.pr.number, url: sess.pr.url } : null;
      return { link, role: "target", previous: utterances(from.items, link.upTo), after: { turns: head.runCount ?? 0, branch: left.kept || pr ? branch : null, pr, changes: left.changes } };
    } catch (e) {
      console.error(`links: ${message(e)}`);
      return { link, role: "target", after: null };
    }
  }
  async link(id: string) {
    return (await this.getLink(id)) ?? null;
  }
  async hiddenThreads() {
    return hiddenThreads(await this.sessionList(), await this.allLinks(), (await this.session())?.startedAt);
  }

  /** 失敗しても起動は止めない。次の見回りが履歴の控えに印を付ければ、元の会話は開ける */
  private async dropLostTargets(savedAt: number) {
    const look = (id: string) =>
      this.withMcp((t) => container.hasThread(t, id)).then(
        (there) => (there ? ("there" as const) : ("missing" as const)),
        (e) => {
          console.error(`links: ${message(e)}`);
          return "unknown" as const;
        },
      );
    try {
      for (const l of await lostTargets(await this.allLinks(), savedAt, look)) {
        if (!(await this.patchLink(l.id, { state: "failed", error: msg("link_target_lost", { repo: l.repo }), lostAt: Date.now() }, "ready"))) continue;
        const sess = await this.kv.get<HistoryEntry>(`sess:${l.target!.threadId}`);
        if (sess) await this.putSession({ ...sess, gone: true });
        await this.note("link-target-lost", { link: l.id, repo: l.repo });
      }
    } catch (e) {
      console.error(`links: ${message(e)}`);
    }
  }

  /**
   * 元の会話に戻す。本人の「戻す」（POST /yonabe/api/links/revert と /yonabe/links/<id>）だけが呼ぶ。
   * 先に控えを戻した形にしてから、対象の会話を止めてアーカイブする。止められない、アーカイブできないときも戻した形は変えず、
   * 結果を控えに残す。もう一度呼ぶと、できていないところだけをやり直す
   */
  async revertLink(id: string): Promise<{ ok: true; path: string } | { ok: false; error: Text }> {
    const l = await this.getLink(id);
    if (!l) return { ok: false, error: msg("link_not_found") };
    if (l.state !== "reverted") {
      await this.patchLink(id, { state: "reverted", step: "done" });
      await this.note("link-reverted", { link: id, repo: l.repo });
    }
    const running = this.retiring.get(id) ?? this.retireTarget(id).finally(() => this.retiring.delete(id));
    this.retiring.set(id, running);
    await running;
    return { ok: true, path: l.source.path };
  }
  private retiring = new Map<string, Promise<void>>();
  private async retireTarget(id: string) {
    await Promise.race([this.launching.get(id)?.catch(() => {}), sleep(this.launching.has(id) ? 60_000 : 0)]);
    const l = await this.getLink(id);
    if (!l?.target || l.archive?.ok) return void (await this.writeLinks());
    const threadId = l.target.threadId;
    let archive: ArchiveResult;
    try {
      await this.stopTarget(threadId);
      const access = await this.access();
      if (!access) throw new AppError(msg("not_running"));
      await container.archiveThread(access.bearer, threadId, `yonabe:revert:${id}`);
      archive = { ok: true, at: Date.now() };
    } catch (e) {
      archive = { ok: false, at: Date.now(), reason: textOf(e) };
      await this.note("link-archive-failed", { link: id, error: message(e) });
    }
    await this.patchLink(id, { archive });
    if (archive.ok) await this.pruneReverted(threadId).catch((e) => this.note("worktree-prune-failed", { error: message(e) }));
    await this.writeLinks();
  }
  /** 止まったのを見てから戻る。続けて並んでいたターンが始まったときも、時間の上限まで止める */
  private async stopTarget(threadId: string) {
    if ((await this.session())?.phase !== "running" || !(await container.running())) throw new AppError(msg("not_running"));
    for (const until = Date.now() + TARGET_STOP_MS; needsStop(await this.withMcp((t) => container.readHead(t, threadId))); ) {
      if (Date.now() > until) throw new AppError(msg("link_target_running"));
      await container.stopThread(threadId);
    }
  }
  /** 変更があるもの、push していないもの、PR が開いているものは残す（pruneWorktrees と同じ） */
  private async pruneReverted(threadId: string) {
    const sess = await this.kv.get<HistoryEntry>(`sess:${threadId}`);
    const path = sess?.worktreePath ?? (await this.withMcp((t) => container.readHead(t, threadId))).worktreePath;
    if (!path || sess?.pr?.state === "open") return;
    const r = await container.pruneWorktree(path);
    if (!r.removed) return;
    if (sess) await this.putSession({ ...sess, worktreeRemoved: true });
    await this.note("worktree-pruned", { thread: threadId });
  }

  /** 候補の道具が読むファイル。書けなくても、ほかの動きは止めない */
  private async writeLinks() {
    if ((await this.session())?.phase !== "running") return;
    try {
      await container.putProjectFile("project-links.json", projectLinks(await this.sessionList(), await this.allLinks()));
    } catch (e) {
      await this.note("project-file-failed", { error: message(e) });
    }
  }
  private async writeClues() {
    await this.patch({ cluesAt: Date.now() });
    const repos = new Map<string, RepoClue>();
    let incomplete = false;
    for (const t of await this.tokens()) {
      try {
        for (const r of await listRepoClues(await this.unseal(t), t.owner, t.user.login)) repos.set(r.name.toLowerCase(), r);
      } catch (e) {
        incomplete = true;
        await this.note("project-clues-failed", { owner: t.owner, error: message(e) });
      }
    }
    if ((await this.session())?.phase !== "running") return;
    try {
      await container.putProjectFile("projects.json", { at: Date.now(), incomplete, repos: [...repos.values()] });
    } catch (e) {
      await this.note("project-file-failed", { error: message(e) });
    }
  }

  // ---- repo ごとの環境変数
  //
  // repo ごとに env:<小文字の owner/repo> の1キー。値は seal して置き、コンテナには起動のたびと保存のたびに平文で書く（docs/03）。
  // envRev は、画面が一覧を読み直す印と、起動の途中で変わったかを見る印

  private async envRepos() {
    return (await this.kv.get<string[]>("envRepos")) ?? [];
  }
  private async loadEnv(repo: string): Promise<RepoEnv> {
    return (await this.kv.get<RepoEnv>(envKey(repo))) ?? emptyEnv(repo);
  }
  private async allEnvs(): Promise<RepoEnv[]> {
    const list = await this.envRepos();
    const out: RepoEnv[] = [];
    for (let i = 0; i < list.length; i += 100) {
      const m = await this.kv.get<RepoEnv>(list.slice(i, i + 100).map(envKey));
      for (const e of m.values()) out.push(e);
    }
    return out;
  }
  private async storeEnv(e: RepoEnv) {
    const lower = e.repo.toLowerCase();
    const list = await this.envRepos();
    if (!Object.keys(e.vars).length && !Object.keys(e.need).length) {
      await this.kv.delete(envKey(e.repo));
      if (list.includes(lower)) await this.kv.put("envRepos", list.filter((x) => x !== lower));
    } else {
      await this.kv.put(envKey(e.repo), e);
      if (!list.includes(lower)) await this.kv.put("envRepos", [...list, lower]);
    }
    await this.kv.put("envRev", ((await this.kv.get<number>("envRev")) ?? 0) + 1);
  }
  /** 新しい repo を置けるか。置いてある repo なら数えない */
  private async envRoom(e: RepoEnv) {
    return Object.keys(e.vars).length + Object.keys(e.need).length > 0 || (await this.envRepos()).length < MAX_REPOS;
  }
  private async plainEnv(e: RepoEnv): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [name, v] of Object.entries(e.vars)) out[name] = await open(v.box, this.env.AGENT_CLOUD_SECRET, "repo-env");
    return out;
  }

  /** 画面に返す一覧。名前と時刻だけ */
  async repoEnvs() {
    return (await this.allEnvs()).map(publicEnv).sort((a, b) => a.repo.localeCompare(b.repo));
  }

  async setRepoEnv(repo: string, name: string, value: string): Promise<{ ok: true; applied: boolean; continued: number } | { ok: false; error: Text }> {
    const bad = checkName(name) ?? checkValue(value);
    if (bad) return { ok: false, error: bad };
    const before = await this.loadEnv(repo);
    if (!(await this.envRoom(before))) return { ok: false, error: msg("env_repos_too_many", { max: MAX_REPOS }) };
    const plain = { ...(await this.plainEnv(before)), [name]: value };
    const size = checkRepoSize(plain);
    if (size) return { ok: false, error: size };
    const { [name]: _done, ...need } = before.need;
    const after: RepoEnv = { ...before, vars: { ...before.vars, [name]: { box: await seal(value, this.env.AGENT_CLOUD_SECRET, "repo-env"), savedAt: Date.now() } }, need };
    await this.storeEnv(after);
    await this.note("env-saved", { repo: after.repo, name });
    const applied = await this.writeEnv(after.repo, plain);
    return { ok: true, applied, continued: await this.continueAfterEnv(before, after, name) };
  }

  /** need が true なら、足りない変数の一覧から外すだけ */
  async deleteRepoEnv(repo: string, name: string, need: boolean): Promise<Result> {
    const before = await this.loadEnv(repo);
    if (need) {
      const { [name]: _gone, ...rest } = before.need;
      await this.storeEnv({ ...before, need: rest });
      return { ok: true };
    }
    if (!before.vars[name]) return { ok: true };
    const { [name]: _gone, ...vars } = before.vars;
    const after = { ...before, vars };
    await this.storeEnv(after);
    await this.note("env-deleted", { repo: after.repo, name });
    // 消した値を動いているコンテナに残さない。書き直せなければ止める（GitHub のトークンを消したときと同じ）
    if (!(await this.writeEnv(after.repo, await this.plainEnv(after)))) await this.stop("key-changed");
    return { ok: true };
  }

  /** 動いていれば、その repo のファイルを書き直す。止まっていれば次の起動で書くので true */
  private envQueue: Promise<unknown> = Promise.resolve();
  private async writeEnv(repo: string, plain: Record<string, string>): Promise<boolean> {
    if ((await this.session())?.phase !== "running") return true;
    const job = this.envQueue.then(() => container.putRepoEnv(repo, plain));
    this.envQueue = job.catch(() => {});
    try {
      await job;
      return true;
    } catch (e) {
      await this.note("env-write-failed", { repo, error: message(e) });
      return false;
    }
  }

  /** 起動のたびに全部を書く。/tmp は退避に入らないので、前の起動の分は残っていない */
  private async writeAllEnv() {
    try {
      await container.clearRepoEnv();
      for (const e of await this.allEnvs()) if (Object.keys(e.vars).length) await container.putRepoEnv(e.repo, await this.plainEnv(e));
    } catch (e) {
      await this.note("env-write-failed", { error: message(e) });
    }
  }

  /**
   * コンテナの中の Claude が yonabe-env need で知らせた名前を、画面の「足りない変数」に足す。動いている run のスレッドなら、
   * repo はその run の記録から決め、run にも名前を残す（nextStep が needs-env で終える）。GitHub のトークンの無い owner の repo は捨てる
   */
  private async ingestEnvReports(raw: unknown) {
    const reports = parseReports(raw);
    if (!reports.length) return;
    const tokens = await this.tokens();
    const active = await this.activeRuns();
    for (const rep of reports) {
      const owned = rep.thread ? active.find((r) => r.threadId === rep.thread) : undefined;
      const repo = owned?.repo ?? rep.repo;
      if (!owned && !tokenFor(tokens, repo)) continue;
      const e = await this.loadEnv(repo);
      const missing = rep.names.filter((n) => !e.vars[n]);
      // 同じ知らせの繰り返しでは書かない。コンテナの中から何度呼ばれても、行の書き込みが増えない
      const fresh = missing.some((n) => !e.need[n] || (rep.thread !== null && !e.need[n].threads.includes(rep.thread)));
      const runFresh = owned ? missing.some((n) => !(owned.envNeeded ?? []).includes(n)) : false;
      if ((!fresh && !runFresh) || !(await this.envRoom(e))) continue;
      if (runFresh && owned) {
        owned.envNeeded = [...new Set([...(owned.envNeeded ?? []), ...missing])].slice(0, 20);
        await this.putRun(owned);
      }
      if (fresh) await this.storeEnv(addNeed(e, missing, rep.thread, Date.now()));
      await this.note("env-needed", { repo: e.repo, names: missing, ...(owned ? { run: owned.id } : {}) });
    }
  }

  /**
   * 値を保存した後に続ける。needs-env で終えた run は、名前が全部そろえば同じスレッドに続きの run を並べる。
   * 画面のスレッドは、コンテナが動いていて、そのスレッドの足りない名前がほかに無ければ続きの文を送る
   */
  private async continueAfterEnv(before: RepoEnv, after: RepoEnv, name: string): Promise<number> {
    let n = 0;
    const runs = await this.listRuns({ repo: after.repo, limit: 200 });
    for (const r of resumable(runs, after, Date.now())) if (await this.resumeRun(r)) n++;
    if ((await this.session())?.phase !== "running") return n;
    const known = new Set(runs.flatMap((r) => (r.threadId ? [r.threadId] : [])));
    for (const t of readyThreads(before, name)) {
      if (known.has(t)) continue;
      try {
        await container.sendTurn(t, envReadyText([name]), `env-${Date.now()}`);
        n++;
      } catch (e) {
        await this.note("env-continue-failed", { thread: t, error: message(e) });
      }
    }
    return n;
  }

  private async resumeRun(r: Run): Promise<boolean> {
    if (await this.refuseNewRun()) return false;
    const now = Date.now();
    const id = newRunId(now);
    const res = await this.enqueue(
      {
        id, repo: r.repo, issue: r.issue, title: r.title, source: r.source, model: r.model, state: "queued", createdAt: now, updatedAt: now,
        branch: r.branch, base: r.base, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId: r.tokenId, kind: "follow-up", parent: r.parent ?? r.id,
        text: envReadyText(r.envNeeded ?? []), threadId: r.threadId, expectPr: (r.kind ?? "issue") === "issue" || r.expectPr === true,
      },
      null,
    );
    if (res.status !== 202) {
      await this.note("env-resume-refused", { run: r.id, status: res.status });
      return false;
    }
    // 終わった run は putRun が書かないので、印だけを直接置く
    await this.kv.put(`run:${r.id}`, { ...r, envResumed: id });
    return true;
  }

  async metrics() {
    if ((await this.session())?.phase !== "running" || !(await container.running())) return null;
    const [m, turns] = await Promise.all([container.metrics(), container.turns()]);
    return { ...m, turns };
  }

  /** 中継が届かなかったとき。次の alarm を早めて、コンテナが本当に動いているかを見る。失敗が続いても早めるのは30秒に1回まで */
  private suspectedAt = 0;
  async suspect() {
    if (Date.now() - this.suspectedAt < 30_000) return;
    this.suspectedAt = Date.now();
    if ((await this.session())?.phase !== "running") return;
    const at = await this.kv.getAlarm();
    if (at === null || at > Date.now() + 5_000) await this.kv.setAlarm(Date.now() + 1_000);
  }

  // ---- API の run（lib/runs.ts）
  //
  // 記録は1件1キー（run:<id>）。新しい順の id の並び（runIds）と、動いているものの並び（runActive、古い順）を別に持つ

  private getRun(id: string) {
    return this.kv.get<Run>(`run:${id}`);
  }
  /** 終わった run は上書きしない。中止と見回りがすれ違っても、先に終えたほうを残す。書けたら true */
  private async putRun(r: Run): Promise<boolean> {
    const cur = await this.getRun(r.id);
    if (cur && !isActive(cur)) return false;
    r.updatedAt = Date.now();
    await this.kv.put(`run:${r.id}`, r);
    return true;
  }
  private async activeRuns(): Promise<Run[]> {
    const ids = (await this.kv.get<string[]>("runActive")) ?? [];
    if (!ids.length) return [];
    const m = await this.kv.get<Run>(ids.map((id) => `run:${id}`));
    return ids.map((id) => m.get(`run:${id}`)).filter((r): r is Run => Boolean(r) && isActive(r!));
  }
  private async runSummary(now: number) {
    const active = await this.activeRuns();
    const hold = await this.kv.get<ClaudeHold>("claudeHold");
    return {
      queued: active.filter((r) => r.state === "queued").length,
      running: active.filter((r) => r.state !== "queued").length,
      holdUntil: hold && hold.until > now ? hold.until : null,
    };
  }

  /**
   * 1件の run を受け付ける。issue の依頼は GitHub で issue を確かめてから並べる。PR の依頼は、その PR を出したスレッドを探し、
   * 続きとして並べる。同じ Idempotency-Key なら同じ run を返す
   */
  async createRun(req: RunRequest, tokenId: string, idempotencyKey: string | null): Promise<CreateRunResult> {
    const scope = await this.scopeOfToken(tokenId);
    const refused = refuseRun(scope, { repo: req.repo, text: req.pr !== undefined ? req.text : null });
    if (refused) return { status: 403, error: refused };
    const idemKey = idempotencyKey ? `runIdem:${await hashToken(idempotencyKey)}` : null;
    const again = async (): Promise<CreateRunResult | null> => {
      const id = idemKey ? await this.kv.get<string>(idemKey) : undefined;
      const r = id ? await this.getRun(id) : undefined;
      if (!r) return null;
      const outside = refuseRun(scope, { repo: r.repo });
      return outside ? { status: 403, error: outside } : { status: 200, run: r };
    };
    const seen = await again();
    if (seen) return seen;
    const blocked = await this.refuseNewRun();
    if (blocked) return blocked;
    const owner = req.repo.split("/")[0];
    const t = tokenFor(await this.tokens(), req.repo);
    if (!t) return { status: 422, error: msg("github_token_missing", { owner }) };
    if (req.pr !== undefined) return this.createPrRun(req, await this.unseal(t), tokenId, scope, idemKey, again);
    const now = Date.now();
    let repo, issue;
    try {
      const token = await this.unseal(t);
      repo = await fetchRepoInfo(token, req.repo);
      const moved = refuseRun(scope, { repo: repo.name });
      if (moved) return { status: 403, error: moved };
      issue = await fetchIssue(token, repo.name, req.issue);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return { status: 404, error: msg("issue_not_found", { repo: req.repo, issue: req.issue }) };
      if (e instanceof GitHubError) return { status: 422, error: msg("about_repo", { repo: req.repo, reason: e.msg }) };
      throw e;
    }
    if (repo.archived) return { status: 409, error: msg("repo_archived", { repo: repo.name }) };
    if (issue.isPull) return { status: 422, error: msg("issue_is_pr", { issue: req.issue }) };
    if (issue.state === "closed") return { status: 409, error: msg("issue_closed", { issue: req.issue }) };
    // ここから先は保存だけで、外へ出ない。待っている間に届いた同じ要求は、ここで見つかる
    const twice = await again();
    if (twice) return twice;
    const active = await this.activeRuns();
    const dup = active.find((r) => (r.kind ?? "issue") === "issue" && r.repo.toLowerCase() === repo.name.toLowerCase() && r.issue === req.issue);
    if (dup) return { status: 409, run: dup, error: msg("run_exists", { repo: repo.name, issue: req.issue, run: dup.id }) };
    const id = newRunId(now);
    return this.enqueue(
      {
        id, repo: repo.name, issue: req.issue, title: issue.title.slice(0, 200), source: req.source, model: req.model, state: "queued",
        createdAt: now, updatedAt: now, branch: branchOf(req.issue, id), base: repo.defaultBranch, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId,
      },
      idemKey,
    );
  }

  /** 新しい run を受け付けない理由。受け付けるなら null */
  private async refuseNewRun(): Promise<CreateRunResult | null> {
    const now = Date.now();
    const l = await this.limits();
    if (l.disabled) return { status: 503, error: msg("disabled") };
    if (usedMs(await this.kv.get<Usage>("usage"), now) >= l.monthMs) return { status: 429, error: msg("month_limit", { hours: l.monthMs / 3_600_000 }) };
    if ((await this.session())?.phase === "stopping") return { status: 503, error: msg("container_stopping") };
    const hold = await this.kv.get<ClaudeHold>("claudeHold");
    if (hold && hold.until > now) return { status: 429, error: msg("claude_limit_hold", { until: new Date(hold.until).toISOString(), reason: hold.message }) };
    return null;
  }

  /** 並べて、止まっていればコンテナを起こす */
  private async enqueue(run: Run, idemKey: string | null): Promise<CreateRunResult> {
    const l = await this.limits();
    const active = await this.activeRuns();
    if (active.filter((r) => r.state === "queued").length >= l.queuedRuns) return { status: 429, error: msg("queue_full", { count: l.queuedRuns }) };
    if (idemKey) run.idempotencyKey = idemKey;
    await this.putRun(run);
    if (idemKey) await this.kv.put(idemKey, run.id);
    await this.kv.put("runActive", [...((await this.kv.get<string[]>("runActive")) ?? []), run.id]);
    const ids = [run.id, ...((await this.kv.get<string[]>("runIds")) ?? [])];
    await this.kv.put("runIds", ids.slice(0, KEEP_RUNS));
    for (const old of ids.slice(KEEP_RUNS)) await this.forgetRun(old);
    await this.note("run-queued", { run: run.id, repo: run.repo, issue: run.issue, ...(run.kind ? { kind: run.kind } : {}), ...(run.pr ? { pr: run.pr } : {}) });
    const s = await this.session();
    if (!s || s.phase === "stopped") {
      const started = await this.start(true);
      if (!started.ok) {
        await this.endRun(run, "failed", { kind: "stopped", message: started.error });
        return { status: 429, error: started.error };
      }
    } else if (s.phase === "running") await this.kv.setAlarm(Date.now());
    return { status: 202, run };
  }

  /**
   * PR への続き。その PR を出したスレッドを run の記録と控えから探し、見つかれば続きとして並べる。
   * 見つからなければ 404。new が true のときだけ、PR のブランチから新しいスレッドを起こす
   */
  private async createPrRun(
    req: Extract<RunRequest, { pr: number }>,
    token: string,
    tokenId: string,
    scope: TokenScope,
    idemKey: string | null,
    again: () => Promise<CreateRunResult | null>,
  ): Promise<CreateRunResult> {
    let pull: PullInfo;
    try {
      const repo = await fetchRepoInfo(token, req.repo);
      const moved = refuseRun(scope, { repo: repo.name });
      if (moved) return { status: 403, error: moved };
      if (repo.archived) return { status: 409, error: msg("repo_archived", { repo: repo.name }) };
      pull = await fetchPull(token, repo.name, req.pr);
      if (pull.headRepo && pull.headRepo.toLowerCase() !== repo.name.toLowerCase()) return { status: 422, error: msg("pr_from_fork", { pr: req.pr }) };
      if (req.text === null && !hasFeedback(await fetchFeedback(token, repo.name, req.pr, pull.headSha))) return { status: 409, error: msg("pr_nothing_to_fix", { pr: req.pr }) };
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return { status: 404, error: msg("pr_not_found", { repo: req.repo, pr: req.pr }) };
      if (e instanceof GitHubError) return { status: 422, error: msg("about_repo", { repo: req.repo, reason: e.msg }) };
      throw e;
    }
    const twice = await again();
    if (twice) return twice;
    const runs = await this.listRuns({ limit: KEEP_RUNS });
    const threadId = findByPr(runs, await this.sessionList(), req.repo, req.pr, pull.head);
    if (!threadId && !req.new) return { status: 404, error: msg("pr_session_not_found", { repo: req.repo, pr: req.pr }) };
    const now = Date.now();
    const id = newRunId(now);
    const parent = threadId ? runs.find((r) => r.threadId === threadId) : undefined;
    const session = threadId ? await this.kv.get<HistoryEntry>(`sess:${threadId}`) : undefined;
    return this.enqueue(
      {
        id, repo: req.repo, issue: parent?.issue ?? session?.issue ?? req.pr, title: pull.title.slice(0, 200), source: req.source, model: req.model ?? parent?.model ?? null,
        state: "queued", createdAt: now, updatedAt: now,
        // 続きは元のスレッドのブランチ。新しく起こすときは、PR のブランチから切った別の名前にして、PR のブランチへ push させる
        branch: threadId ? session?.branch ?? parent?.branch ?? pull.head : `yonabe/pr-${req.pr}-${id.slice(-6)}`,
        base: pull.base, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId,
        kind: threadId ? "follow-up" : "pr", pr: req.pr, text: req.text, prNumber: req.pr, prUrl: pull.url, ...(threadId ? {} : { head: pull.head }),
        ...(threadId ? { threadId } : {}), ...(parent ? { parent: parent.id } : {}),
      },
      idemKey,
    );
  }

  /** POST /api/runs/:id/messages。その run のスレッドに続きを並べる。text を省くと、その run の PR の指摘と落ちた CI を読んで頼む */
  async sendMessage(id: string, text: string | null, tokenId: string, idempotencyKey: string | null): Promise<CreateRunResult> {
    const scope = await this.scopeOfToken(tokenId);
    const noText = refuseText(scope, text);
    if (noText) return { status: 403, error: noText };
    const r = await this.getRun(id);
    if (!r) return { status: 404, error: msg("run_not_found") };
    const refused = refuseRun(scope, { repo: r.repo, text });
    if (refused) return { status: 403, error: refused };
    if (!r.threadId) return { status: 409, run: r, error: msg("run_no_thread") };
    // スレッドの今の PR を使う。続きで新しい PR を出していれば、最初の run の PR より新しい
    const sess = await this.kv.get<HistoryEntry>(`sess:${r.threadId}`);
    const prNumber = sess?.pr?.number ?? r.prNumber;
    if (text === null && !prNumber) return { status: 400, run: r, error: msg("run_no_pr") };
    if (prNumber) return this.createRun({ repo: r.repo, pr: prNumber, text, new: false, source: r.source, model: r.model }, tokenId, idempotencyKey);
    // PR の無いスレッド（PR を出さずに終わった run など）への続き
    const idemKey = idempotencyKey ? `runIdem:${await hashToken(idempotencyKey)}` : null;
    const seen = idemKey ? await this.kv.get<string>(idemKey) : undefined;
    const prev = seen ? await this.getRun(seen) : undefined;
    const prevOutside = prev && refuseRun(scope, { repo: prev.repo });
    if (prevOutside) return { status: 403, error: prevOutside };
    if (prev) return { status: 200, run: prev };
    const blocked = await this.refuseNewRun();
    if (blocked) return blocked;
    const now = Date.now();
    const nid = newRunId(now);
    return this.enqueue(
      {
        id: nid, repo: r.repo, issue: r.issue, title: r.title, source: r.source, model: r.model, state: "queued", createdAt: now, updatedAt: now,
        branch: r.branch, base: r.base, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId, kind: "follow-up", parent: r.parent ?? r.id, text, threadId: r.threadId,
      },
      idemKey,
    );
  }

  private async forgetRun(id: string) {
    const r = await this.getRun(id);
    if (r?.idempotencyKey) await this.kv.delete(r.idempotencyKey);
    await this.kv.delete(`run:${id}`);
  }

  /** API が読む1件。その API トークンの範囲の外なら 403 で、中身は返さない */
  async run(id: string, tokenId: string): Promise<{ status: 200; run: Run } | { status: 403 | 404; error: Text }> {
    const r = await this.getRun(id);
    if (!r) return { status: 404, error: msg("run_not_found") };
    const refused = refuseRun(await this.scopeOfToken(tokenId), { repo: r.repo });
    return refused ? { status: 403, error: refused } : { status: 200, run: r };
  }

  /** 新しい順。repo、state、source で絞り、その API トークンの範囲の中だけを返す */
  async runs(q: { repo?: string; state?: RunState; source?: string; limit?: number; tokenId: string }) {
    return this.listRuns({ ...q, allow: (await this.scopeOfToken(q.tokenId)).allow });
  }
  private async listRuns(q: { repo?: string; state?: RunState; source?: string; limit?: number; allow?: string[] }) {
    const ids = (await this.kv.get<string[]>("runIds")) ?? [];
    const out: Run[] = [];
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    for (let i = 0; i < ids.length && out.length < limit; i += 100) {
      const keys = ids.slice(i, i + 100).map((id) => `run:${id}`);
      const m = await this.kv.get<Run>(keys);
      for (const k of keys) {
        const r = m.get(k);
        if (!r || (q.repo && r.repo.toLowerCase() !== q.repo.toLowerCase()) || (q.state && r.state !== q.state) || (q.source && r.source !== q.source)) continue;
        if (q.allow && !repoAllowed(q.allow, r.repo)) continue;
        out.push(r);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /** 途中で止める。動いていれば、そのスレッドの claude を止める。スレッドは画面に残る */
  async cancelRun(id: string, tokenId: string): Promise<{ ok: boolean; run?: Run; error?: Text; forbidden?: true }> {
    const r = await this.getRun(id);
    if (!r) return { ok: false, error: msg("run_not_found") };
    const refused = refuseRun(await this.scopeOfToken(tokenId), { repo: r.repo });
    if (refused) return { ok: false, error: refused, forbidden: true };
    if (!isActive(r)) return { ok: false, run: r, error: msg("run_ended", { state: r.state }) };
    if (r.threadId && (await this.session())?.phase === "running") {
      try {
        await container.stopThread(r.threadId);
      } catch (e) {
        await this.note("run-stop-failed", { run: id, error: message(e) });
      }
    }
    const fresh = (await this.getRun(id)) ?? r;
    await this.endRun(fresh, "cancelled", { kind: "stopped", message: msg("run_cancelled") });
    return { ok: true, run: (await this.getRun(id)) ?? fresh };
  }

  /**
   * run のスレッドに文を届ける。スレッドがまだ無ければ起こし（最初の依頼）、あれば続きとして送る。
   * 再開と PR への直しも、この関数を使う
   */
  async deliver(r: Run, text: string): Promise<void> {
    if (!r.threadId) {
      // 画面の openRepo と同じ container.openRepo を、同じ alarm の中で順に呼ぶ（runRepoJob の後）。2つが同時に clone しない
      const repo = await container.openRepo(r.repo);
      // run の model、画面で選んだ既定、DEFAULT_MODEL の順。実際に使ったモデルを run に残す（下の putRun で保存する）
      r.model = modelFor(r.model, await this.kv.get<string>("defaultModel"));
      const started = await container.startThread({
        path: repo.path,
        base: `origin/${r.kind === "pr" && r.head ? r.head : r.base}`,
        branch: r.branch,
        title: (r.kind === "pr" ? `PR #${r.pr} ${r.title}` : `#${r.issue} ${r.title}`).slice(0, 70) + ` (${r.id})`,
        model: r.model,
        message: text,
        key: `${r.id}-0`,
      });
      // 先に保存する。この後で切れても、同じ run のスレッドをもう1つ作らない
      r.threadId = started.threadId;
      await this.putRun(r);
      await container.writeRunFile(runFileName(started.threadId), runFileBody(r));
      await this.linkSession(r);
      return;
    }
    await container.sendTurn(r.threadId, text, `${r.id}-${r.turns + r.retries}`);
  }

  private async endRun(r: Run, state: RunState, error?: RunError) {
    const now = Date.now();
    Object.assign(r, { state, endedAt: now }, error ? { error } : {});
    delete r.waitUntil;
    const wrote = await this.putRun(r);
    await this.kv.put("runActive", ((await this.kv.get<string[]>("runActive")) ?? []).filter((x) => x !== r.id));
    if (!wrote) return;
    await this.linkSession(r).catch((e) => console.error(`history: ${message(e)}`));
    // 歯止めのファイルは消さない。終わった後に人や API がそのスレッドで続きを頼んでも、run のスレッドとして扱うため
    await this.note(`run-${state}`, { run: r.id, ...(error ? { kind: error.kind } : {}), ...(r.prNumber ? { pr: r.prNumber } : {}) });
  }

  /** コンテナが止まるときに、動いている run を残さない */
  private async failActiveRuns(reason: StopReason) {
    const why: Record<StopReason, Code> = {
      idle: "stopped_idle",
      "max-session": "stopped_session_limit",
      "month-limit": "stopped_month_limit",
      disabled: "stopped_disabled",
      user: "stopped_by_user",
      "key-changed": "stopped_key_changed",
      lost: "stopped_lost",
      "boot-failed": "stopped_boot_failed",
    };
    for (const r of await this.activeRuns()) {
      const e: RunError = { kind: "stopped", message: { code: why[reason] } };
      await this.endRun(r, "failed", e);
      // 人が止めたものと時間の歯止めは書かない。起動の失敗と途中で止まったものは、頼んだ人が気づけるよう issue に書く
      if ((reason === "boot-failed" || reason === "lost") && (r.kind ?? "issue") === "issue") await this.commentFailure(r, e);
    }
  }

  /** この alarm で run を1件始めたか。next() が読んで戻す */
  private startedRun = false;

  private async canStartRun() {
    const hold = await this.kv.get<ClaudeHold>("claudeHold");
    if (hold && hold.until > Date.now()) return false;
    // やり直しの間隔を待っている run と、同じスレッドの前の run を待っている続きは数えない。数えると alarm がすぐの再予約を続ける
    return pickNext(await this.activeRuns(), Date.now(), (await this.limits()).parallelRuns) !== null;
  }

  private async mcpToken(): Promise<string> {
    const box = await this.kv.get<string>("mcpToken");
    if (box) return open(box, this.env.AGENT_CLOUD_SECRET, "t3-mcp");
    const token = await container.issueMcpToken();
    await this.kv.put("mcpToken", await seal(token, this.env.AGENT_CLOUD_SECRET, "t3-mcp"));
    return token;
  }

  /** alarm ごとに1回。run があれば true（コンテナを止めない）。失敗は run ごとに捕まえ、外へ投げない */
  private async runTick(): Promise<boolean> {
    let any = false;
    try {
      const now = Date.now();
      for (const r of await this.activeRuns()) {
        any = true;
        if (r.state === "starting" && now - r.updatedAt > 10 * 60_000) await this.resumeStart(r);
        else if (r.state === "running") {
          try {
            await this.pollRun(r);
          } catch (e) {
            if (e instanceof container.McpAuthError) await this.kv.delete("mcpToken");
            await this.note("run-poll-failed", { run: r.id, error: message(e) });
            // スレッドが読めないままでも、1件の上限の時間で終える
            if (r.startedAt !== undefined && now - r.startedAt >= (await this.limits()).runMs) {
              if (r.threadId) await container.stopThread(r.threadId).catch(() => {});
              await this.endRun(r, "failed", { kind: "timeout", message: msg("run_timeout_unreadable", { reason: textOf(e) }) });
            }
          }
        }
      }
      // 1回の alarm で始めるのは1件だけ。repo を開くのに数分かかることがあるため
      if (await this.canStartRun()) {
        const next = pickNext(await this.activeRuns(), Date.now(), (await this.limits()).parallelRuns);
        if (next) {
          await this.startRun(next);
          this.startedRun = true;
        }
      }
    } catch (e) {
      await this.note("run-tick-failed", { error: message(e) });
    }
    return any;
  }

  /** 起動の途中で alarm が切れた（デプロイなど）run。スレッドができていれば続け、無ければ1回だけ並べ直す */
  private async resumeStart(r: Run) {
    // 続きは送る前からスレッドがあるので、送ったか（sentRunCount）で見分ける
    if (r.kind === "follow-up" ? r.sentRunCount !== undefined : r.threadId) {
      Object.assign(r, { state: "running", turns: Math.max(r.turns, 1), sentRunCount: r.sentRunCount ?? 1 });
      return void (await this.putRun(r));
    }
    if ((r.startTries ?? 0) >= 2) {
      const e: RunError = { kind: "internal", message: msg("run_start_interrupted") };
      await this.endRun(r, "failed", e);
      if ((r.kind ?? "issue") === "issue") await this.commentFailure(r, e);
      return;
    }
    Object.assign(r, { state: "queued", startTries: (r.startTries ?? 0) + 1, waitUntil: Date.now() + 60_000 });
    await this.putRun(r);
  }

  private async startRun(r: Run) {
    if (r.kind === "follow-up" || r.kind === "pr") return this.startFollowUp(r);
    const now = Date.now();
    Object.assign(r, { state: "starting", startedAt: r.startedAt ?? now });
    await this.putRun(r);
    try {
      const t = tokenFor(await this.tokens(), r.repo);
      if (!t) throw new GitHubError(msg("github_token_missing", { owner: r.repo.split("/")[0] }));
      const issue = await fetchIssue(await this.unseal(t), r.repo, r.issue);
      if (issue.state === "closed") throw new GitHubError(msg("run_issue_closed", { issue: r.issue }));
      // 前の起動が途中で切れていたら、そのスレッドを使う（同じ run のスレッドを2つ作らない）
      if (!r.threadId) {
        const found = (await container.mcpTool(await this.mcpToken(), "t3_thread_list", { allProjects: true, titleContains: r.id, limit: 5 }).catch(() => null)) as {
          threads?: { threadId: string }[];
        } | null;
        if (found?.threads?.[0]) {
          r.threadId = found.threads[0].threadId;
          await container.writeRunFile(runFileName(r.threadId), runFileBody(r));
        }
      }
      if (!r.threadId) await this.deliver(r, buildPrompt(r, issue));
      const latest = await this.getRun(r.id);
      if (latest?.state === "cancelled") {
        // 起こしている間に中止された
        if (r.threadId) await container.stopThread(r.threadId).catch(() => {});
        await this.kv.put(`run:${r.id}`, { ...latest, threadId: r.threadId });
        return;
      }
      Object.assign(r, { state: "running", turns: 1, sentRunCount: 1 });
      await this.putRun(r);
      await this.note("run-started", { run: r.id, ms: Date.now() - now });
    } catch (e) {
      const tries = (r.startTries ?? 0) + 1;
      // スレッドまでできていたら、歯止めのファイルが無いまま動かさない
      if (r.threadId) await container.stopThread(r.threadId).catch(() => {});
      if (e instanceof GitHubError) return this.endRun(r, "failed", { kind: "github", message: e.msg });
      // 切れたものだけを1回やり直す。t3 がはっきり断ったもの（モデルの無いプロジェクトなど）は、やり直しても同じなので止める
      const f = startFailure(message(e), Date.now());
      if (f.retry && tries < 2 && !r.threadId) {
        Object.assign(r, { state: "queued", startTries: tries, waitUntil: Date.now() + 60_000 });
        await this.putRun(r);
        await this.note("run-start-retry", { run: r.id, error: message(e) });
        return;
      }
      await this.endRun(r, "failed", f.error);
      // ラベルや API で頼んだ人が気づけるよう、issue に1回書く
      await this.commentFailure(r, f.error);
    }
  }

  private async commentFailure(r: Run, e: RunError) {
    const t = tokenFor(await this.tokens(), r.repo);
    const body = e.kind === "needs-env" ? needsEnvComment(r, r.envNeeded ?? []) : failureComment(r, e);
    if (t) await commentIssue(await this.unseal(t), r.repo, r.issue, body).catch((err) => this.note("run-comment-failed", { run: r.id, error: message(err) }));
  }

  /** API の run の既定のモデル。画面で選ぶ。null なら DEFAULT_MODEL。変えても動いているコンテナとスレッドはそのままで、次に起こすスレッドから使う */
  async defaultModel(): Promise<string | null> {
    return (await this.kv.get<string>("defaultModel")) ?? null;
  }
  async setDefaultModel(model: string | null): Promise<Result> {
    if (model !== null && !isModel(model)) return { ok: false, error: msg("model_invalid") };
    if (model === null) await this.kv.delete("defaultModel");
    else await this.kv.put("defaultModel", model);
    await this.note("default-model", { model });
    // 動いていれば、その場で t3 にも入れる。止まっていれば次の起動で入れる
    if ((await this.session())?.phase === "running") await this.applyT3Defaults();
    return { ok: true };
  }

  /** コンテナの設定。画面の値、設定ファイルの値、範囲、大きさと費用の目安の材料 */
  async settings() {
    const o = await this.overrides();
    const type = isInstanceType(this.env.INSTANCE_TYPE) ? this.env.INSTANCE_TYPE : "standard-1";
    return {
      values: effectiveLimits(this.env, o),
      file: fileLimits(this.env),
      saved: Object.keys(o),
      range: LIMIT_RANGE,
      instanceType: type,
      spec: INSTANCE_SPECS[type],
      rates: costRates(type),
      disabled: this.env.AGENT_CLOUD_DISABLED === "1",
    };
  }
  /**
   * 画面の値を丸ごと置き換える。設定ファイルと同じ値は保存しない（後で設定ファイルを変えたときに、そちらが効くように）。
   * 保存では止めず、alarm も予約しない。下げた値は、次の見回り（1分ごと）と次の run から効く。
   * stops は、動いているコンテナが次の見回りで止まるときの理由。使った時間（usage）には触らない
   */
  async setLimits(input: unknown): Promise<{ ok: true; stops: StopReason | null } | { ok: false; error: Text }> {
    const c = checkOverrides(input);
    if (!c.ok) return c;
    const file = fileLimits(this.env);
    const value: Overrides = Object.fromEntries(Object.entries(c.value).filter(([k, v]) => v !== file[k as keyof typeof file]));
    if (Object.keys(value).length) await this.kv.put("limitOverrides", value);
    else await this.kv.delete("limitOverrides");
    await this.note("limits-changed", { value });
    const s = await this.session();
    const now = Date.now();
    const stops =
      s?.phase === "running"
        ? stopReason({ now, startedAt: s.startedAt, lastTurnAt: s.lastTurnAt, used: usedMs(await this.kv.get<Usage>("usage"), now), limits: await this.limits(), apiOnly: s.apiOnly === true })
        : null;
    return { ok: true, stops };
  }

  /**
   * t3 のサーバーの設定の既定のモデルを、画面で選んだ既定（無ければ DEFAULT_MODEL）にする。
   * 書くのは、欄が空のときと、前に Yonabe が入れた値のままのときだけ。書いた値を t3Model に覚え、次に書き換えてよいかの目印にする。
   * Codex と Antigravity は、欄が無いときだけ止める（docs/09）
   */
  private async applyT3Defaults() {
    const model = modelFor(null, await this.kv.get<string>("defaultModel"));
    try {
      const prev = (await this.kv.get<string>("t3Model")) ?? null;
      const r = await container.applyT3Defaults(model, prev);
      if (r.written) await this.kv.put("t3Model", model);
      else if (r.current !== prev) await this.kv.delete("t3Model");
      if (r.written || r.current !== model) await this.note("t3-model", { model, written: r.written, current: r.current });
      if (r.disabled?.length) await this.note("t3-providers-off", { providers: r.disabled });
    } catch (e) {
      await this.note("t3-model-failed", { error: message(e) });
    }
  }

  /**
   * 続きの run を始める。text が無ければ、この時点の PR のまだ対応していない指摘と落ちた CI を読んで頼む。
   * follow-up は元のスレッドに送り、pr は PR のブランチから新しいスレッドを起こす
   */
  private async startFollowUp(r: Run) {
    const now = Date.now();
    Object.assign(r, { state: "starting", startedAt: r.startedAt ?? now });
    await this.putRun(r);
    try {
      const t = tokenFor(await this.tokens(), r.repo);
      if (!t) throw new GitHubError(msg("github_token_missing", { owner: r.repo.split("/")[0] }));
      const token = await this.unseal(t);
      const pull = r.pr ? await fetchPull(token, r.repo, r.pr) : null;
      let text: string;
      if (r.text) text = textPrompt(pull, r.branch, r.text);
      else {
        if (!pull) throw new GitHubError(msg("run_pr_missing"));
        const f = await fetchFeedback(token, r.repo, pull.number, pull.headSha);
        if (!hasFeedback(f)) return this.endRun(r, "failed", { kind: "github", message: msg("pr_nothing_to_fix", { pr: pull.number }) });
        text = feedbackPrompt(pull, r.branch, f);
      }
      let sentRunCount = 1;
      if (r.kind === "pr") {
        if (pull?.state === "open" && r.head)
          text += pushToHead(pull.number, r.branch, r.head);
        await this.deliver(r, text);
      } else {
        // 画面から始めたスレッドでも、信用できない文を流すので run のスレッドとして扱う。/tmp は退避しないので毎回書く
        await container.writeRunFile(runFileName(r.threadId!), runFileBody(r));
        const view = await container.readThread(await this.mcpToken(), r.threadId!);
        await container.sendTurn(r.threadId!, text, `${r.id}-0`);
        sentRunCount = view.runCount + 1;
      }
      const latest = await this.getRun(r.id);
      if (latest?.state === "cancelled") {
        if (r.threadId) await container.stopThread(r.threadId).catch(() => {});
        await this.kv.put(`run:${r.id}`, { ...latest, threadId: r.threadId });
        return;
      }
      Object.assign(r, { state: "running", turns: 1, sentRunCount });
      await this.putRun(r);
      await this.note("run-started", { run: r.id, kind: r.kind, ms: Date.now() - now });
    } catch (e) {
      if (e instanceof container.McpAuthError) await this.kv.delete("mcpToken");
      if (r.kind === "pr" && r.threadId) await container.stopThread(r.threadId).catch(() => {});
      if (e instanceof GitHubError) return this.endRun(r, "failed", { kind: "github", message: e.msg });
      const tries = (r.startTries ?? 0) + 1;
      if (tries < 2 && (r.kind === "follow-up" || !r.threadId)) {
        Object.assign(r, { state: "queued", startTries: tries, waitUntil: Date.now() + 60_000 });
        await this.putRun(r);
        await this.note("run-start-retry", { run: r.id, error: message(e) });
        return;
      }
      await this.endRun(r, "failed", { kind: "internal", message: msg("run_follow_up_failed", { reason: textOf(e) }) });
    }
  }

  private async pollRun(r: Run) {
    if (!r.threadId) return;
    const view = await container.readThread(await this.mcpToken(), r.threadId);
    // ターンの終わりを見たら、催促や終わりを決める前に、足りない変数の知らせを拾う（1分ごとの見回りを待たない）
    if ((view.status === "completed" || view.status === "idle") && view.runCount >= (r.sentRunCount ?? 0)) {
      await this.ingestEnvReports(await container.takeEnvReports().catch(() => []));
      const fresh = await this.getRun(r.id);
      if (fresh?.envNeeded) r.envNeeded = fresh.envNeeded;
    }
    if (!r.worktreePath && view.worktreePath) r.worktreePath = view.worktreePath;
    if (!r.threadPath && view.link) {
      try {
        r.threadPath = new URL(view.link).pathname;
      } catch {}
    }
    const now = Date.now();
    const l = await this.limits();
    let step = nextStep(r, view, now, l);
    if (step.do === "check-pr") {
      const t = tokenFor(await this.tokens(), r.repo);
      const token = t ? await this.unseal(t) : null;
      const pr = token ? await findPull(token, r.repo, r.branch) : null;
      if (pr && token) {
        const body = withCloses(pr.body, r.issue);
        if (body) await updatePullBody(token, r.repo, pr.number, body).catch((e) => this.note("run-pr-body-failed", { run: r.id, error: message(e) }));
        Object.assign(r, { prNumber: pr.number, prUrl: pr.url });
        return this.endRun(r, "done");
      }
      step = nextStep(r, view, now, l, true);
    }
    if (step.do === "done") return this.endRun(r, "done");
    if (step.do === "wait") {
      if (step.background !== undefined) r.background = step.background;
      return void (await this.putRun(r));
    }
    if (step.do === "send") {
      // やり直しは間隔を置いてから送る
      if (step.kind === "retry" && r.waitUntil === undefined) {
        r.waitUntil = now + retryDelay(r.retries);
        return void (await this.putRun(r));
      }
      await this.deliver(r, step.text);
      delete r.waitUntil;
      if (step.kind === "answer") Object.assign(r, { answered: r.answered + 1, turns: r.turns + 1, sentRunCount: view.runCount });
      else if (step.kind === "nudge") Object.assign(r, { nudged: r.nudged + 1, turns: r.turns + 1, sentRunCount: view.runCount + 1 });
      else Object.assign(r, { retries: r.retries + 1, sentRunCount: view.runCount + 1 });
      await this.note("run-sent", { run: r.id, kind: step.kind });
      return void (await this.putRun(r));
    }
    if (step.do !== "fail") return void (await this.putRun(r));
    if (step.stop) await container.stopThread(r.threadId).catch(() => {});
    await this.endRun(r, "failed", step.error);
    if (step.error.kind === "limit") {
      const until = step.error.resetAt && step.error.resetAt > now ? step.error.resetAt : now + 3_600_000;
      await this.kv.put("claudeHold", { until, message: step.error.message } satisfies ClaudeHold);
      // 同じ鍵で続けても同じ上限に当たるので、待っている run も同じ理由で終える
      for (const q of (await this.activeRuns()).filter((x) => x.state === "queued")) await this.endRun(q, "failed", { ...step.error, message: msg("claude_limit_previous", { reason: step.error.message }) });
    }
    // 人が t3 の画面で止めたもの（stopped）のほかは、issue に1回書く。利用上限と認証の失敗も、頼んだ人が気づけるように書く
    if (((r.kind ?? "issue") === "issue" || r.expectPr) && step.error.kind !== "stopped") await this.commentFailure(r, step.error);
  }

  // ---- 履歴
  //
  // 1件は t3 のスレッド。会話の中身は t3 が持ち、ここには一覧の控えだけを sess:<threadId> の1件1キーで置く。
  // 動いている間は1分ごとの見回りで t3 から写し、止まっている間は PR の状態だけを GitHub で確かめ直す

  private async sessionList(): Promise<HistoryEntry[]> {
    return [...(await this.kv.list<HistoryEntry>({ prefix: "sess:" })).values()];
  }
  private putSession(s: HistoryEntry) {
    return this.kv.put(`sess:${s.threadId}`, s);
  }

  /** run のスレッドを控えに結びつける。スレッドを起こした直後と、run が終わったときに呼ぶ */
  private async linkSession(r: Run) {
    if (!r.threadId) return;
    const prev = await this.kv.get<HistoryEntry>(`sess:${r.threadId}`);
    const now = Date.now();
    // 控えの run は、スレッドを起こした run（issue か pr）。続きの run では変えない
    const origin = r.kind !== "follow-up";
    const next: HistoryEntry = {
      threadId: r.threadId,
      title: prev?.title || `#${r.issue} ${r.title}`.slice(0, 200),
      repo: prev?.repo ?? r.repo,
      branch: prev?.branch ?? r.branch,
      worktreePath: prev?.worktreePath ?? r.worktreePath ?? null,
      threadPath: prev?.threadPath ?? r.threadPath ?? null,
      status: prev?.status ?? "running",
      createdAt: prev?.createdAt ?? now,
      updatedAt: Math.max(prev?.updatedAt ?? 0, r.updatedAt),
      pr: r.prNumber && r.prUrl && (!prev?.pr || prev.pr.number <= r.prNumber) ? { number: r.prNumber, url: r.prUrl, state: prev?.pr?.number === r.prNumber ? prev.pr.state : "open" } : prev?.pr ?? null,
      runId: prev?.runId ?? (origin ? r.id : null),
      issue: prev?.issue ?? ((r.kind ?? "issue") === "issue" ? r.issue : null),
      source: prev?.runId ? prev.source : origin ? "api" : prev?.source ?? "ui",
      error: r.state === "failed" ? r.error?.message ?? null : r.state === "done" ? null : prev?.error ?? null,
      ...(prev?.worktreeRemoved ? { worktreeRemoved: true } : {}),
      ...(prev?.prCheckedAt ? { prCheckedAt: prev.prCheckedAt } : {}),
    };
    if (changed(prev, next)) await this.putSession(next);
  }

  /** t3 のスレッドの一覧を控えに写す。変わったものだけ書く。失敗しても投げない */
  private async syncSessions() {
    try {
      const token = await this.mcpToken();
      const list = (await container.mcpTool(token, "t3_thread_list", { allProjects: true, limit: 1000 })) as { threads?: T3Thread[]; nextCursor?: string | null };
      const projects = (await container.mcpTool(token, "t3_project_list", { limit: 500 })) as {
        projects?: { id: string; workspaceRoot?: string; repositoryIdentity?: { provider?: string; owner?: string; name?: string } | null }[];
      };
      const repos = new Map<string, string | null>();
      for (const p of projects.projects ?? []) {
        const id = p.repositoryIdentity;
        repos.set(p.id, id?.provider === "github" && id.owner && id.name ? `${id.owner}/${id.name}` : null);
      }
      const prev = new Map((await this.sessionList()).map((x) => [x.threadId, x]));
      const now = Date.now();
      const seen = new Set<string>();
      let reads = 0;
      // 初めて写すスレッドは、run の記録と結びつける（この仕組みより前に作った run のスレッドも、API のものとして出す）。
      // runs は新しい順なので、同じスレッドでは一番古い run（issue の run）が残る
      let byThread: Map<string, Run> | null = null;
      for (const t of list.threads ?? []) {
        if (!t?.threadId || t.parentThreadId) continue;
        seen.add(t.threadId);
        const p = prev.get(t.threadId);
        let next = sessionOf(t, (id) => repos.get(id) ?? null, p, now);
        // ブランチと worktree は一覧に無いので、新しいものと動いたものだけ読む
        if ((!p || p.updatedAt !== next.updatedAt || p.gone) && reads < SYNC_READS) {
          reads++;
          const one = (await container.mcpTool(token, "t3_thread_read", { threadId: t.threadId, limit: 1, runLimit: 1 }).catch(() => null)) as { thread?: T3Thread } | null;
          if (one?.thread) next = sessionOf({ ...t, ...one.thread }, (id) => repos.get(id) ?? null, p, now);
        }
        delete next.gone;
        if (!p) {
          byThread ??= new Map((await this.listRuns({ limit: KEEP_RUNS })).flatMap((r) => (r.threadId ? [[r.threadId, r] as const] : [])));
          const r = byThread.get(t.threadId);
          if (r) Object.assign(next, { runId: r.id, issue: (r.kind ?? "issue") === "issue" ? r.issue : null, source: "api", error: r.state === "failed" ? r.error?.message ?? null : null });
        }
        if (changed(p, next)) await this.putSession(next);
      }
      // 一覧を最後まで読めたときだけ、見えなくなったものに印を付ける。消さない
      if (!list.nextCursor) for (const p of prev.values()) if (!seen.has(p.threadId) && !p.gone) await this.putSession({ ...p, gone: true });
    } catch (e) {
      if (e instanceof container.McpAuthError) await this.kv.delete("mcpToken");
      await this.note("history-sync-failed", { error: message(e) });
    }
  }

  /** PR が終わったセッションの worktree を、1回の見回りで3つまで片付ける。消さなかった理由は控えに残し、次からは試さない */
  private async pruneWorktrees() {
    try {
      const busy = new Set((await this.activeRuns()).flatMap((r) => (r.threadId ? [r.threadId] : [])));
      const todo = (await this.sessionList()).filter((x) => prunable(x, busy) && !x.worktreeKept).slice(0, PRUNE_PER_TICK);
      for (const x of todo) {
        const r = await container.pruneWorktree(x.worktreePath!);
        await this.putSession(r.removed || r.reason === "missing" ? { ...x, worktreeRemoved: true } : { ...x, worktreeKept: r.reason ?? "unknown" });
        if (r.removed) await this.note("worktree-pruned", { thread: x.threadId, pr: x.pr?.number });
      }
    } catch (e) {
      await this.note("worktree-prune-failed", { error: message(e) });
    }
  }

  /** 開いている PR の状態を GitHub で確かめ直す。5分に1回、20件まで。コンテナは要らない */
  private async refreshPrs() {
    const now = Date.now();
    if (now - ((await this.kv.get<number>("prRefreshAt")) ?? 0) < PR_REFRESH_MS) return;
    await this.kv.put("prRefreshAt", now);
    const tokens = await this.tokens();
    const todo = (await this.sessionList())
      .filter((x) => x.pr?.state === "open" && x.repo && !x.gone)
      .sort((a, b) => (a.prCheckedAt ?? 0) - (b.prCheckedAt ?? 0))
      .slice(0, PR_REFRESH_MAX);
    await Promise.all(
      todo.map(async (x) => {
        const t = tokenFor(tokens, x.repo!);
        if (!t) return;
        try {
          const state = await fetchPullState(await this.unseal(t), x.repo!, x.pr!.number);
          await this.putSession({ ...x, pr: { ...x.pr!, state }, prCheckedAt: now });
        } catch (e) {
          await this.putSession({ ...x, prCheckedAt: now });
          console.error(`pr refresh: ${message(e)}`);
        }
      }),
    );
  }

  /** 画面の一覧。コンテナが止まっていても開く */
  async history(q: HistoryQuery) {
    const links = await this.allLinks();
    return this.viewSessions(q, PERSON_SCOPE, (list) => joinSessions(list, links));
  }
  private async viewSessions(q: HistoryQuery, scope: TokenScope, view = (list: HistoryEntry[]) => list) {
    await this.refreshPrs().catch((e) => console.error(`pr refresh: ${message(e)}`));
    return sessionsView(view(await this.sessionList()), q, scope);
  }

  /** MCP の list_sessions。その API トークンの範囲の中だけを返す。コンテナを起こさない */
  async listSessions({ tokenId, ...q }: HistoryQuery & { tokenId: string }) {
    return this.viewSessions(q, await this.scopeOfToken(tokenId));
  }

  /** MCP の get_session。範囲の外なら理由だけを返す。控えを読むだけで、コンテナを起こさない */
  async readSession(threadId: string, tokenId: string): Promise<{ ok: true; session: HistoryEntry } | { ok: false; error: Text }> {
    const x = await this.kv.get<HistoryEntry>(`sess:${threadId}`);
    if (!x) return { ok: false, error: msg("session_not_found") };
    const refused = refuseSession(await this.scopeOfToken(tokenId), x.repo);
    return refused ? { ok: false, error: refused } : { ok: true, session: x };
  }

  /** 1件を開く。止まっていれば起こす。動いていれば t3 の画面の道を返す */
  async openSession(threadId: string): Promise<{ ok: true; path: string | null; phase: Phase } | { ok: false; error: Text }> {
    const x = await this.kv.get<HistoryEntry>(`sess:${threadId}`);
    if (!x) return { ok: false, error: msg("session_not_found") };
    if (x.gone) return { ok: false, error: msg("session_gone") };
    const s = await this.session();
    if (s?.phase === "stopping") return { ok: false, error: msg("stopping") };
    if (s?.phase !== "running") {
      const started = await this.start(false);
      if (!started.ok) return started;
    } else if (s.apiOnly) await this.patch({ apiOnly: false });
    return { ok: true, path: x.threadPath, phase: (await this.session())?.phase ?? "starting" };
  }

  // ---- API トークン（値は作ったときに1回だけ返し、SHA-256 だけを保存する）

  async apiTokens() {
    return ((await this.kv.get<ApiToken[]>("apiTokens")) ?? []).map(({ hash: _h, allow, text, ...t }) => ({ ...t, ...scopeOf({ allow, text }) }));
  }
  private async scopeOfToken(tokenId: string): Promise<TokenScope> {
    if (tokenId === PERSON) return PERSON_SCOPE;
    const t = ((await this.kv.get<ApiToken[]>("apiTokens")) ?? []).find((x) => x.id === tokenId);
    return t ? scopeOf(t) : { allow: [], text: false, legacy: false };
  }
  async createApiToken(name: string, repo: string | null, allow: string[], text: boolean): Promise<{ ok: true; id: string; value: string } | { ok: false; status: 400 | 409; error: Text }> {
    if (repo && !repoAllowed(allow, repo)) return { ok: false, status: 400, error: msg("api_token_default_outside", { repo }) };
    const list = (await this.kv.get<ApiToken[]>("apiTokens")) ?? [];
    if (list.length >= 20) return { ok: false, status: 409, error: msg("api_token_limit") };
    const value = newApiToken();
    const id = `t_${crypto.randomUUID().slice(0, 8)}`;
    await this.kv.put("apiTokens", [...list, { id, name, repo, allow, text, hash: await hashToken(value), createdAt: Date.now(), lastUsedAt: null } satisfies ApiToken]);
    await this.note("api-token-created", { id, allow, text });
    return { ok: true, id, value };
  }
  async updateApiToken(id: string, allow: string[], text: boolean): Promise<{ ok: true } | { ok: false; status: 400 | 404; error: Text }> {
    const list = (await this.kv.get<ApiToken[]>("apiTokens")) ?? [];
    const t = list.find((x) => x.id === id);
    if (!t) return { ok: false, status: 404, error: msg("api_token_not_found") };
    if (t.repo && !repoAllowed(allow, t.repo)) return { ok: false, status: 400, error: msg("api_token_default_outside", { repo: t.repo }) };
    await this.kv.put("apiTokens", list.map((x) => (x.id === id ? { ...x, allow, text } : x)));
    await this.note("api-token-scoped", { id, allow, text });
    return { ok: true };
  }
  async deleteApiToken(id: string) {
    const list = (await this.kv.get<ApiToken[]>("apiTokens")) ?? [];
    await this.kv.put("apiTokens", list.filter((t) => t.id !== id));
    await this.note("api-token-deleted", { id });
    return { ok: list.some((t) => t.id === id) };
  }
  /** 通れば、そのトークンの id と既定の repo。最後に使った時刻は1分に1回だけ書く */
  async checkApiToken(value: string): Promise<{ id: string; repo: string | null } | null> {
    const list = (await this.kv.get<ApiToken[]>("apiTokens")) ?? [];
    const h = await hashToken(value);
    const t = list.find((x) => x.hash === h);
    if (!t) return null;
    if (!t.lastUsedAt || Date.now() - t.lastUsedAt > 60_000) await this.kv.put("apiTokens", list.map((x) => (x.id === t.id ? { ...x, lastUsedAt: Date.now() } : x)));
    return { id: t.id, repo: t.repo };
  }

  // ---- alarm

  async alarm() {
    const s = await this.session();
    try {
      if (s?.phase === "starting") await this.boot(s);
      else if (s?.phase === "running") await this.tick(s);
      else if (s?.phase === "stopping") await this.shutdown(s);
      // 止めた後の1回だけの見回り。すれ違いの中継が空のコンテナを起こしていたら消す。次の alarm は予約しない
      else if (await container.running()) {
        await container.destroy();
        await this.note("stray-container-destroyed");
      }
    } catch (e) {
      console.error(`workspace alarm (${s?.phase}): ${message(e)}`);
      await this.kv.put("lastError", textOf(e));
      if (s?.phase === "running") {
        // Sandbox の DO の入れ替わりなど、一時的な失敗で動いているターンを止めない。続けて3回なら止める
        if (s.tries < 2) {
          await this.patch({ tries: s.tries + 1 });
          await this.kv.setAlarm(Date.now() + 30_000);
        } else await this.beginStop("lost");
      } else if (s?.phase === "starting") await this.beginStop("boot-failed");
      // stopping は投げ直し、実行環境の再試行（間隔を伸ばして最大6回）に任せる。尽きたら stop() で1回ずつ動かせる
      else if (s?.phase === "stopping") throw e;
    }
  }

  private async boot(s: Session) {
    const mark = async (name: string) => {
      s.marks[name] = Date.now() - s.startedAt;
      await this.patch({ marks: { ...s.marks } });
    };
    // デプロイなどで途中で切れた起動は、1回だけ最初からやり直す
    if (s.tries >= 2) return this.failBoot(new AppError(msg("boot_interrupted")));
    await this.patch({ tries: s.tries + 1 });
    let keySavedAt: number | undefined;
    let githubRev: string | undefined;
    let mcpRev: string | undefined;
    let envRev: number | undefined;
    try {
      if (await container.running()) await container.destroy();
      await container.boot();
      await container.trustEgressCa();
      await mark("container");
      const savedAt = await this.restoreLatest();
      await mark("restored");
      // 歯止めが読む run のファイルは /tmp にだけあるので、人が t3 の画面から再開する前に書き直す
      await this.rewriteRunFiles();
      // トークンは /tmp にだけ置くので、起こすたびに渡し直す
      githubRev = await this.kv.get<string>("githubRev");
      await this.applyGitHub();
      mcpRev = await this.kv.get<string>("mcpRev");
      await this.applyMcp();
      // repo の環境変数も /tmp にだけ置く。書けなくても起動は止めない
      envRev = await this.kv.get<number>("envRev");
      await this.writeAllEnv();
      // t3 の画面の新しい会話にも同じ既定のモデルを効かせる。失敗しても起動は止めない
      await this.applyT3Defaults();
      const key = await this.kv.get<StoredKey>("apiKey");
      keySavedAt = key?.savedAt;
      const kind = key?.kind ?? "api-key";
      await container.startT3(key ? { kind, value: await open(key.box, this.env.AGENT_CLOUD_SECRET, CLAUDE_PURPOSE[kind]) } : null);
      await container.waitForT3();
      await mark("t3");
      await this.ensureBearer();
      await this.dropLostTargets(savedAt);
      await mark("ready");
    } catch (e) {
      return this.failBoot(e);
    }
    const now = Date.now();
    await this.patch({ phase: "running", lastTurnAt: now, savedAt: now, tries: 0 });
    await this.note("started", { marks: s.marks, restored: Boolean((await this.kv.get<Backup[]>("backups"))?.length) });
    // 起動の途中で鍵を変えたときは、古い鍵のまま動かさない
    if ((await this.kv.get<StoredKey>("apiKey"))?.savedAt !== keySavedAt) return this.beginStop("key-changed");
    if ((await this.kv.get<string>("githubRev")) !== githubRev) await this.githubChanged();
    if ((await this.kv.get<string>("mcpRev")) !== mcpRev) await this.applyMcp();
    if ((await this.kv.get<number>("envRev")) !== envRev) await this.writeAllEnv();
    // 候補の道具のファイル。repo が多いと数秒かかるので、起動は待たせない
    this.ctx.waitUntil(Promise.all([this.writeLinks(), this.writeClues()]));
    // 起動を待っていた run があれば、1分待たずに始める（起動ごとに1回だけ）
    this.startedRun = true;
    await this.next();
  }

  /**
   * 新しい退避から順に戻す。戻せなかったものには印を付け、次に古いものを試す。
   * 退避があるのに1つも戻せなければ投げる。空のまま起こすと、空の退避で古いものを押し出すため
   */
  private async restoreLatest(): Promise<number> {
    const list = (await this.kv.get<Backup[]>("backups")) ?? [];
    const usable = list.filter((b) => !b.broken);
    if (!usable.length) {
      if (list.length) throw new AppError(msg("backups_broken"));
      return 0;
    }
    const errors: Text[] = [];
    for (const b of usable) {
      try {
        const obj = await createStorage(this.env.STORAGE).get(b.object);
        if (!obj) throw new AppError(msg("backup_missing", { object: b.object }));
        await container.restore(obj.body, await open(b.keyBox, this.env.AGENT_CLOUD_SECRET, "backup-key"));
      } catch (e) {
        errors.push(textOf(e));
        await this.note("restore-failed", { object: b.object, error: message(e) });
        const now = (await this.kv.get<Backup[]>("backups")) ?? [];
        await this.kv.put("backups", now.map((x) => (x.object === b.object ? { ...x, broken: true } : x)));
        continue;
      }
      if (errors.length) {
        await this.kv.put("restoreFallback", { at: Date.now(), from: b.at, skipped: errors.length, error: errors[0] } satisfies RestoreFallback);
        await this.note("restore-fallback", { from: b.object, skipped: errors.length });
      }
      return b.at;
    }
    throw new AppError(msg("backup_restore_failed", { count: errors.length, reason: errors[0] }));
  }

  /** threadId のある run の分だけ、新しい run を優先して書く */
  private async rewriteRunFiles() {
    const files: Record<string, string> = {};
    const ids = (await this.kv.get<string[]>("runIds")) ?? [];
    for (let i = 0; i < ids.length; i += 100) {
      const m = await this.kv.get<Run>(ids.slice(i, i + 100).map((id) => `run:${id}`));
      for (const r of m.values()) if (r.threadId && !files[runFileName(r.threadId)]) files[runFileName(r.threadId)] = runFileBody(r);
    }
    if (Object.keys(files).length) await container.writeRunFiles(files);
  }

  /** 次の alarm。開く repo が待っているときだけすぐに、ほかは1分後。止める側が予約した後は触らない */
  private async next() {
    if ((await this.session())?.phase !== "running") return;
    // run を始めた alarm の後だけ、すぐ次を予約する。始められなかったときに即時の予約を繰り返さないため
    const started = this.startedRun;
    this.startedRun = false;
    const soon = pending(await this.kv.get<RepoJob>("repoJob")) || (started && (await this.canStartRun())) || (await this.activeLinks()).some(actionable);
    await this.kv.setAlarm(soon ? Date.now() : Date.now() + TICK_MS);
  }

  /** t3 の bearer は退避の中の DB に行があるので、戻した後も同じものが通る。通らないときだけ発行する */
  private async ensureBearer() {
    const b = await this.kv.get<Bearer>("bearer");
    if (b && Date.now() - b.issuedAt < BEARER_REUSE_MS && (await container.bearerWorks(await open(b.box, this.env.AGENT_CLOUD_SECRET, "t3-bearer")))) return;
    const token = await container.issueBearer();
    if (!(await container.bearerWorks(token))) throw new AppError(msg("t3_token_rejected"));
    await this.kv.put("bearer", { box: await seal(token, this.env.AGENT_CLOUD_SECRET, "t3-bearer"), issuedAt: Date.now() } satisfies Bearer);
  }

  private async failBoot(e: unknown) {
    await this.kv.put("lastError", msg("boot_failed", { reason: textOf(e) }));
    await this.note("boot-failed", { error: message(e) });
    // まだ何も変わっていないので保存せずに消す
    await this.patch({ phase: "stopping", reason: "boot-failed", tries: 0 });
    await this.finish("boot-failed");
  }

  private async tick(s: Session) {
    if (!(await container.running())) {
      await this.note("lost", { ranMs: Date.now() - s.startedAt });
      await this.kv.put("lastError", msg("container_lost"));
      return this.close("lost");
    }
    // 開いた直後は、ターンが無くても止める時刻を延ばす
    if (await this.runRepoJob()) s = { ...s, lastTurnAt: Date.now() };
    // No project の会話から頼まれた repo で始める
    if (await this.linkTick()) s = { ...s, lastTurnAt: Date.now() };
    if (Date.now() - (s.cluesAt ?? 0) > CLUES_MS) this.ctx.waitUntil(Promise.all([this.writeLinks(), this.writeClues()]));
    // run が動いている間は、ターンが動いているのと同じに扱う（質問の答えを待つ間や、やり直しの間隔の間も止めない）
    if (await this.runTick()) s = { ...s, lastTurnAt: Date.now() };
    // 履歴の控え。止まっても一覧が開くよう、動いている間に写す。失敗しても投げない
    await this.syncSessions();
    await this.pruneWorktrees();
    let turnActive = false;
    let codexAuthAt: number | null | undefined;
    try {
      const t = await container.turns(true);
      turnActive = t.active > 0;
      codexAuthAt = t.codexAuthAt;
      await this.ingestEnvReports(t.envNeed).catch((e) => this.note("env-ingest-failed", { error: message(e) }));
      // 画面のスクリプトが動いていないときは、ここで拾って次の alarm で始める
      await this.ingestStarts(t.projectStarts);
    } catch (e) {
      // 確かめられないときは延ばさない
      console.error(`turns: ${message(e)}`);
    }
    const now = Date.now();
    const lastTurnAt = turnActive ? now : s.lastTurnAt;
    // ターンが終わった直後、長いターンの途中、Codex のログインが書き換わった直後に、動かしたまま保存する
    let savedAt = s.savedAt;
    const deferred = defersSave(await this.activeLinks());
    if (checkpointDue({ deferred, wasActive: Boolean(s.turnActive), active: turnActive, now, savedAt: s.savedAt, seenCodexAuthAt: s.codexAuthAt, codexAuthAt })) {
      try {
        await this.saveTo(true);
      } catch (e) {
        console.error(`checkpoint: ${message(e)}`);
        await this.note("checkpoint-failed", { error: message(e) });
      }
      savedAt = now;
    }
    // 後に回した保存は、対象の会話のターンが終わった直後か、CHECKPOINT_MS が過ぎたときに行う。
    // Codex のログインの時刻は、保存を試した後か初めて見たときだけ覚える。後に回した間は前の値のままにし、後で保存させる。失敗しても覚え、毎分の保存を繰り返さない
    const seen = codexAuthAt === undefined || (deferred && s.codexAuthAt !== undefined) ? s.codexAuthAt : codexAuthAt;
    await this.patch({ turnActive: turnActive || (deferred && Boolean(s.turnActive)), lastTurnAt, savedAt, codexAuthAt: seen, tries: 0 });
    const why = stopReason({ now, startedAt: s.startedAt, lastTurnAt, used: usedMs(await this.kv.get<Usage>("usage"), now), limits: await this.limits(), apiOnly: (await this.session())?.apiOnly === true });
    if (why) return this.beginStop(why);
    await this.next();
  }

  private async beginStop(reason: StopReason) {
    await this.patch({ phase: "stopping", reason, tries: 0 });
    await this.kv.setAlarm(Date.now());
  }

  private async shutdown(s: Session) {
    const reason = s.reason ?? "user";
    if (reason !== "boot-failed" && (await container.running())) {
      // 止めると決めてから送られたターンがあれば、止めるのをやめる
      if (reason === "idle" && (await container.turns().catch(() => null))?.active) {
        await this.patch({ phase: "running", reason: undefined, turnActive: true, lastTurnAt: Date.now() });
        await this.kv.setAlarm(Date.now() + TICK_MS);
        return;
      }
      if (s.tries < 3) {
        try {
          // 止める前に、最後の状態を一覧の控えに写す
          if (s.tries === 0) await this.syncSessions();
          await container.stopT3();
          await this.saveTo(false);
        } catch (e) {
          await this.patch({ tries: s.tries + 1 });
          await this.kv.put("lastError", msg("save_failed", { tries: s.tries + 1, reason: textOf(e) }));
          await this.note("save-failed", { error: message(e), tries: s.tries + 1 });
          await this.kv.setAlarm(Date.now() + 15_000 * (s.tries + 1));
          return;
        }
      }
    }
    await this.finish(reason);
  }

  private async finish(reason: StopReason) {
    const tries = (await this.kv.get<number>("destroyTries")) ?? 0;
    try {
      await container.destroy();
    } catch (e) {
      await this.note("destroy-failed", { error: message(e), tries: tries + 1 });
      if (tries < 4) {
        await this.kv.put("destroyTries", tries + 1);
        // 次は保存を飛ばして消すだけにする
        await this.patch({ tries: 3 });
        await this.kv.setAlarm(Date.now() + 15_000 * (tries + 1));
        return;
      }
      // 5回失敗したら触るのをやめる。触らなければ inactivityTimeoutMs で Cloudflare が止める
      await this.kv.put("lastError", msg("destroy_failed", { reason: textOf(e) }));
    }
    await this.close(reason);
  }

  private async close(reason: StopReason) {
    const s = await this.session();
    if (!s) return;
    const now = Date.now();
    const ranMs = now - s.startedAt;
    await this.kv.put("usage", { month: monthOf(now), ms: usedMs(await this.kv.get<Usage>("usage"), now) + ranMs } satisfies Usage);
    await this.kv.delete("destroyTries");
    await this.patch({ phase: "stopped", reason, turnActive: false, tries: 0 });
    const job = await this.kv.get<RepoJob>("repoJob");
    if (job && pending(job)) await this.kv.put("repoJob", { ...job, state: "failed", at: now, error: msg("repo_open_stopped") });
    await this.failActiveRuns(reason);
    for (const l of await this.activeLinks()) await this.failLink(l.id, msg("link_stopped"));
    await this.note("stopped", { reason, ranMs });
    // 見回りを1回だけ予約する（alarm() の最後の枝。そこでは次を予約しない）
    await this.kv.setAlarm(now + 2 * TICK_MS);
  }

  private async saveTo(live: boolean) {
    const t0 = Date.now();
    const key = toB64(crypto.getRandomValues(new Uint8Array(32)));
    const saved = await container.save(live, key);
    const object = `workspaces/main/${new Date(t0).toISOString()}.bin`;
    const bucket = createStorage(this.env.STORAGE);
    const { readable, writable } = new FixedLengthStream(saved.size);
    const [put] = await Promise.all([bucket.put(object, readable), (await container.readSaved()).pipeTo(writable)]);
    if (put?.size !== saved.size) throw new AppError(msg("backup_size_mismatch", { got: put?.size ?? 0, want: saved.size }));
    const before = (await this.kv.get<Backup[]>("backups")) ?? [];
    const all: Backup[] = [{ object, keyBox: await seal(key, this.env.AGENT_CLOUD_SECRET, "backup-key"), size: saved.size, at: t0, live }, ...before];
    // 壊れた退避は数に入れずに消す。戻せる新しい3つを残す
    const keep = all.filter((b) => !b.broken).slice(0, KEEP_BACKUPS);
    await this.kv.put("backups", keep);
    for (const old of all.filter((b) => !keep.includes(b))) await bucket.delete(old.object);
    await this.note("saved", { live, size: saved.size, packMs: saved.ms, totalMs: Date.now() - t0 });
  }
}

export type WorkspaceStatus = Awaited<ReturnType<WorkspaceObject["status"]>>;
export const Workspace = defineDurableObject({ name: "workspace", class: WorkspaceObject });
export default Workspace;
/** 作業場所は1つだけ */
export const workspace = () => Workspace.get("main");
