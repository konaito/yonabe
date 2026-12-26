// 作業場所の持ち主。鍵、GitHub と外部の MCP、repo の環境変数、つなぎ、run、履歴の記録は全部ここに集める。
// コンテナを起こす・止める・保存する判断と、費用の歯止めは lib/lifecycle.ts、退避は lib/backup.ts にある
import { DurableObject } from "cloudflare:workers";
import { defineDurableObject } from "void/durable";
import type { Backup, RestoreFallback } from "../lib/backup";
import { Box, LEDGER_KEYS, UnitHost, type Payload, type Pushed, type UnitApi, type UnitStart } from "../lib/box";
import { CLAUDE_PURPOSE, type ClaudeAuth, type ClaudeKind, type StoredKey } from "../lib/claude-auth";
import { containerOf, MAIN_CONTAINER, McpAuthError, type TaskLaunch, type TaskSeen } from "../lib/container";
import { open, seal } from "../lib/crypto";
import {
  commentIssue,
  commitIdentity,
  fetchBranchHead,
  fetchFeedback,
  fetchFileAt,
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
import {
  changed,
  feedbackPrompt,
  findByPr,
  hasFeedback,
  idleSince,
  idleWorktrees,
  ingest,
  inMain,
  listThreads,
  ownerOf,
  prunable,
  pushToHead,
  readThreads,
  refuseOpen,
  sessionOf,
  sessionsView,
  stateOf,
  textPrompt,
  type HistoryQuery,
  type T3Call,
  type T3List,
  type T3Thread,
  type Session as HistoryEntry,
} from "../lib/history";
import { claudeLaunchEnv, githubPlaceholder, type EgressFrom, type EgressSecrets } from "../lib/egress";
import { EGRESS_CA } from "../lib/egress-intercept";
import { Fleet, unitName, usedBy, type Environments } from "../lib/fleet";
import { defaultOf, findToken, putToken, removeToken, tokenFor, type StoredToken } from "../lib/github-tokens";
import { tasksFileOrLegacy } from "../lib/legacy-names";
import { applyT3Defaults, Lifecycle, type Env, type LedgerKey, type Phase, type Result, type Session, type Unit } from "../lib/lifecycle";
import {
  checkOverrides,
  containerLimit,
  costRates,
  effectiveLimits,
  fileLimits,
  INSTANCE_SPECS,
  isInstanceType,
  LIMIT_RANGE,
  monthOf,
  readLimits,
  runContainerLimit,
  stopReason,
  usedMs,
  type Overrides,
  type StopReason,
  type Usage,
} from "../lib/limits";
import {
  earlierIn,
  handover,
  hiddenThreads,
  isLinkUnit,
  linkUnitId,
  isScratchThread,
  joinSessions,
  KEEP_LINKS,
  lastPosition,
  lostTargets,
  MAX_TRIES,
  modelOf,
  needsStop,
  newLink,
  newLinkId,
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
  UNIT_LAUNCH_LIMIT_MS,
  utterances,
  type ArchiveResult,
  type LinkDone,
  type LinkState,
  type LinkView,
  type LinkWork,
  type Start,
  type StoredLink,
} from "../lib/links";
import { McpRegistry } from "../lib/mcp-registry";
import type { McpCall } from "../lib/mcp-servers";
import { AppError, msg, textOf, type Code, type Text } from "../lib/messages";
import { message } from "../lib/redact";
import { pending, repoJobSeen, worn, type RepoDone, type RepoJob, type RepoWork } from "../lib/repo-job";
import { isEnvironmentId } from "../lib/routing";
import { routingOn, type RelayInfo } from "../lib/relay";
import { isRunOp, RunDriver, type RunAct, type RunFailure, type RunLedger, type SeenThread, type TaskAct } from "../lib/run-driver";
import {
  branchOf,
  buildPrompt,
  containerIdOf,
  failureComment,
  hashToken,
  holdUntil,
  isActive,
  isModel,
  modelFor,
  newApiToken,
  newRunId,
  nextStep,
  parseTasksFile,
  pickNext,
  placeOf,
  retryAfterSeconds,
  retryDelay,
  runFileBody,
  runFileName,
  startFailure,
  taskOutput,
  TASKS_FILE,
  usesClaude,
  withCloses,
  type ApiToken,
  type Asked,
  type Run,
  type RunError,
  type RunRequest,
  type RunState,
  type TaskOutput,
  type TaskRequest,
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
import { Changes, type ChangeView, type Proposal } from "../lib/settings-change";
import { isSettingsUnit, SETTINGS_UNIT, SettingsDesk, settingsPayload } from "../lib/settings-chat";
import { PERSON, PERSON_SCOPE, refuseRun, refuseSession, refuseText, repoAllowed, scopeOf, type TokenScope } from "../lib/token-scope";
import { unitContainer } from "../lib/units";

const container = containerOf(MAIN_CONTAINER);

type Chosen = { owner: string | null };
type LogEntry = { at: number; event: string; [k: string]: unknown };

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));
/** 戻した台が止まり終えたら main を起こす控え。止める指示が届かず台が動き続けたときに、後で思わぬときに main を起こさないよう、時間で捨てる */
type EntryAfter = { unit: string; at: number };
const ENTRY_AFTER_MS = 30 * 60_000;
/** run の記録を残す数。古いものから消す */
const KEEP_RUNS = 500;
/** 台の repo（#65）。台が無くなっても消さない。前の版はこのキーを読まない */
const unitRepoKey = (id: string) => `unitRepo:${id}`;
/** main が止まっている間に、run の台と順番待ちを見る間隔。待つのは QUEUE_MS まで、動くのは1件の上限に OVERDUE_MS を足した時間までなので、止まらない alarm にはならない */
const WATCH_MS = 5 * 60_000;
const QUEUE_MS = 24 * 3_600_000;
const OVERDUE_MS = 10 * 60_000;
/** 控えの PR の状態を GitHub で確かめ直す間隔と、1回に確かめる数 */
const PR_REFRESH_MS = 5 * 60_000;
const PR_REFRESH_MAX = 20;
/** 1回の見回りで読み直すスレッドと、片付ける worktree の数 */
const SYNC_READS = 30;
const PRUNE_PER_TICK = 3;
type ClaudeHold = { until: number; message: Text };
const STOPPED: Record<StopReason, Code> = {
  idle: "stopped_idle",
  "max-session": "stopped_session_limit",
  "month-limit": "stopped_month_limit",
  disabled: "stopped_disabled",
  user: "stopped_by_user",
  "key-changed": "stopped_key_changed",
  lost: "stopped_lost",
  "boot-failed": "stopped_boot_failed",
  "env-conflict": "stopped_env_conflict",
};
const isIssueRun = (r: Run) => (r.kind ?? "issue") === "issue";
/** 決まった命令の run が、命令の時間の上限を過ぎても終わりを読めないときに待つ分。台本が止めた後の見回り1回分 */
const TASK_GRACE_MS = 2 * 60_000;
const outputKey = (id: string) => `runOut:${id}`;
/** ACTION_TASK は1つの環境変数で渡す。Linux は1つの環境変数を128KiB未満に限る（手元の Docker で 131072 バイトの exec が argument list too long で落ちた） */
const TASK_LAUNCH_BYTES = 120 * 1024;
export type CreateRunResult = { status: 200 | 202 | 400 | 403 | 404 | 409 | 422 | 429 | 503; run?: Run; error?: Text; retryAfter?: number };

class WorkspaceObject extends DurableObject<Env> {
  private readonly life = new Lifecycle(this.ctx, this.env, container, {
    note: (event, data) => this.note(event, data),
    limits: () => this.limits(),
    rewriteRunFiles: () => this.rewriteRunFiles(),
    applyGitHub: () => this.applyGitHub(),
    githubChanged: () => this.githubChanged(),
    applyMcp: () => this.applyMcp(),
    writeAllEnv: () => this.writeAllEnv(),
    ingestEnvReports: (raw) => this.ingestEnvReports(raw),
    applyT3Defaults: () => this.applyT3Defaults(),
    writeLinks: () => this.writeLinks(),
    writeClues: () => this.writeClues(),
    ingestStarts: (raw) => this.ingestStarts(raw),
    linkTick: () => this.linkTick(),
    activeLinks: () => this.activeLinks(),
    failLink: (id, error) => this.failLink(id, error),
    dropLostTargets: (savedAt) => this.dropLostTargets(savedAt),
    runTick: () => this.runTick(),
    canStartRun: async () => (await this.nextRun(MAIN_CONTAINER)) !== null,
    failActiveRuns: (reason) => this.failRunsAt(MAIN_CONTAINER, reason),
    syncSessions: () => this.syncSessions(),
    pruneWorktrees: () => this.pruneWorktrees(),
  }, this.mainUnit());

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
    return this.life.session();
  }
  private patch(p: Partial<Session>) {
    return this.life.patch(p);
  }
  private async note(event: string, data: Record<string, unknown> = {}) {
    const log = (await this.kv.get<LogEntry[]>("log")) ?? [];
    await this.kv.put("log", [{ at: Date.now(), event, ...data }, ...log].slice(0, 60));
    console.log(JSON.stringify({ workspace: event, ...data }));
  }

  // ---- 台帳と台（lib/box.ts、lib/fleet.ts、docs/10-containers.md）。main 以外の台を起こすのは、API の run（dispatchRuns）と人（openUnit）だけである

  private readonly host = new UnitHost(this.ctx.storage, this.ctx.id?.name, (id) => new Box(this.ctx, this.env, id, unitContainer(id), Workspace.get(MAIN_CONTAINER)));
  private ledgerOnly() {
    return this.host.ledgerOnly();
  }
  private unit(id: string): UnitApi {
    return Workspace.get(unitName(id));
  }
  private readonly fleet = new Fleet({
    kv: this.ctx.storage,
    limits: () => this.limits(),
    main: () => this.session(),
    max: containerLimit(this.env),
    unit: (id) => this.unit(id),
    note: (event, data) => this.note(event, data),
    stopped: (id, reason) => this.unitStopped(id, reason),
    waitUntil: (p) => this.ctx.waitUntil(p),
  });

  private mainUnit(): Unit {
    return {
      id: MAIN_CONTAINER,
      read: (key) => this.kv.get(key),
      used: async (now) => usedBy({ now, usage: await this.kv.get<Usage>("usage"), main: undefined, units: await this.fleet.units() }),
      beat: async () => {
        this.ctx.waitUntil(this.watchUnits());
        return null;
      },
      ready: async (_s, environment) => {
        const other = await this.fleet.environment(MAIN_CONTAINER, environment);
        if (!other) return null;
        await this.kv.put("lastError", msg("environment_conflict", { other }));
        return "env-conflict";
      },
      closed: async () => {},
      strayCheck: true,
    };
  }

  /** main 以外の台を起こす。画面と API からは呼ばない。run の台は dispatchRuns が起こす */
  async startUnit(id: string): Promise<Result> {
    await this.ledgerOnly();
    return this.fleet.start(id);
  }
  async stopUnit(id: string, reason: StopReason = "user"): Promise<boolean> {
    await this.ledgerOnly();
    return this.fleet.stop(id, reason);
  }

  // 台から台帳へ（LedgerApi）。台の alarm の中からだけ呼ばれる

  async unitRead(id: string, key: LedgerKey) {
    await this.ledgerOnly();
    if (!LEDGER_KEYS.includes(key)) throw new Error(`not a ledger key: ${key}`);
    await this.fleet.known(id);
    if (isSettingsUnit(id) && (key === "claudeConfig" || key === "t3Providers")) return undefined;
    return this.kv.get(key);
  }
  async unitPayload(id: string, what: Pushed): Promise<Payload> {
    await this.ledgerOnly();
    await this.fleet.known(id);
    if (isSettingsUnit(id)) return settingsPayload(what);
    if (what === "github") return this.githubPayload();
    if (what === "mcp") return { what, names: await this.mcp.names() };
    const repos: { repo: string; vars: Record<string, string> }[] = [];
    for (const e of await this.allEnvs()) if (Object.keys(e.vars).length) repos.push({ repo: e.repo, vars: await this.plainEnv(e) });
    return { what: "env", repos, clear: true, strict: false };
  }
  /** 動いている台に置き直す。設定の台の中身は起動のときに決まり、台帳の値を変えても変わらない（docs/11） */
  private toUnits(payload: () => Promise<Payload>) {
    let shared: Promise<Payload> | undefined;
    return this.fleet.push(async (id) => (isSettingsUnit(id) ? null : (shared ??= payload())));
  }
  async unitBeat(id: string, session: string) {
    await this.ledgerOnly();
    return this.fleet.beat(id, session);
  }
  async unitReady(id: string, session: string, environment: string | null) {
    await this.ledgerOnly();
    return this.fleet.ready(id, session, environment);
  }
  async unitClosed(id: string, session: string, ranMs: number, reason: StopReason) {
    await this.ledgerOnly();
    await this.fleet.closed(id, session, ranMs, reason);
    this.ctx.waitUntil(this.startEntryAfter(id).then(() => this.dispatchRuns()));
  }
  async unitNote(id: string, event: string, data: Record<string, unknown> = {}) {
    await this.ledgerOnly();
    await this.note(event, { container: id, ...data });
  }
  async unitModel() {
    await this.ledgerOnly();
    return modelFor(null, await this.kv.get<string>("defaultModel"));
  }
  async unitSessions(id: string, session: string, batch: { list: T3List; details?: Record<string, T3Thread> }) {
    await this.ledgerOnly();
    await this.fleet.known(id, session);
    return { read: await this.ingestSessions(id, batch.list, batch.details) };
  }
  async unitRunFiles(id: string) {
    await this.ledgerOnly();
    await this.fleet.known(id);
    return this.runFiles(id);
  }
  async unitEnvReports(id: string, session: string, raw: unknown) {
    await this.ledgerOnly();
    await this.fleet.known(id, session);
    await this.ingestEnvReports(raw, id);
  }
  async unitRun(id: string, session: string, op: string, args: unknown[]): Promise<unknown> {
    await this.ledgerOnly();
    await this.fleet.known(id, session);
    if (!isRunOp(op)) throw new Error(`not a run operation: ${op}`);
    return (this.runLedger(id)[op] as (...a: unknown[]) => Promise<unknown>)(...args);
  }
  async unitLinkWork(id: string, session: string): Promise<LinkWork | RepoWork | null> {
    await this.ledgerOnly();
    await this.fleet.known(id, session);
    return (await this.repoWork(id)) ?? this.linkWork(id);
  }
  async unitLinkDone(id: string, session: string, link: string, done: LinkDone): Promise<void> {
    await this.ledgerOnly();
    await this.fleet.known(id, session);
    await this.linkDone(id, link, done);
  }

  // 台帳から台へ（UnitApi）。台の保存と台のコンテナだけを触り、台帳を呼ばない

  unitStart(a: UnitStart) {
    return this.host.start(a);
  }
  unitStop(reason: StopReason) {
    return this.host.stop(reason);
  }
  unitCheck() {
    return this.host.check();
  }
  unitApply(p: Payload) {
    return this.host.apply(p);
  }
  unitWake() {
    return this.host.wake();
  }
  unitStopThread(threadId: string) {
    return this.host.stopThread(threadId);
  }
  unitCleanTask(run: string) {
    return this.host.cleanTask(run);
  }
  /** 中継から（Worker から直に）呼ぶ。台が動いていなければ null */
  unitAccess() {
    return this.host.access();
  }
  unitSuspect() {
    return this.host.suspect();
  }
  unitOpen() {
    return this.host.open();
  }
  unitView() {
    return this.host.view();
  }
  unitLinkReady() {
    return this.host.linkReady();
  }
  unitUnused() {
    return this.host.unused();
  }
  unitThreadView(threadId: string, base: string | null, branch: string) {
    return this.host.threadView(threadId, base, branch);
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
      this.repoJob(),
      this.kv.get<RestoreFallback>("restoreFallback"),
      this.kv.get<number>("envRev"),
    ]);
    const main = defaultOf(tokens, chosen);
    const l = await this.limits();
    const up = s && s.phase !== "stopped";
    const units = await this.fleet.units();
    this.fleet.check(units, now);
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
      repo: repo ? { name: repo.name, state: repo.state, at: repo.at, error: repo.error ?? null, environment: repo.state === "ready" && repo.container ? await this.environmentOf(repo.container) : null } : null,
      backup: backups?.[0] ? { at: backups[0].at, size: backups[0].size, live: backups[0].live } : null,
      restoreFallback: fallback ?? null,
      usage: { month: monthOf(now), usedMs: usedBy({ now, usage, main: s, units }), limitMs: l.monthMs },
      limits: { sessionMs: l.sessionMs, idleMs: l.idleMs, disabled: l.disabled },
      log: log ?? [],
      runs: await this.runSummary(now),
      runContainers: Object.keys(units).length,
      envRev: envRev ?? 0,
    };
  }

  /** 中継に要るものだけ。動いていなければ null */
  async access() {
    await this.ledgerOnly();
    return this.life.access();
  }

  /** 中継1回ごとに呼ぶ。振り分けを通さない導入では、boxes を読まない */
  async relayInfo(): Promise<RelayInfo> {
    await this.ledgerOnly();
    const [main, stored] = await Promise.all([this.life.access(), this.kv.get<Environments>("environments")]);
    const environments = stored ?? {};
    if (!routingOn(environments)) return { main, environments, up: [] };
    const starting = !main && (await this.session())?.phase === "starting";
    return { main, environments, up: Object.keys(await this.fleet.units()), ...(starting ? { starting } : {}) };
  }

  /**
   * 人が main 以外の台を開く。止まった台の画面の「起こす」、履歴の「開く」、画面の「リポジトリを開く」（#97）、No project の会話から始める repo の会話（#63）、
   * 画面の「設定のチャットを開く」（#8）が呼ぶ。
   * 数え方は main と同じ。上限に当たれば起こさず理由を返す
   */
  private async openUnit(id: string): Promise<Result> {
    const r = await this.fleet.start(id, false);
    if (r.ok) await this.unit(id).unitOpen();
    return r;
  }
  private async unitOfEnvironment(env: string): Promise<string | null> {
    const envs = (await this.kv.get<Environments>("environments")) ?? {};
    return Object.hasOwn(envs, env) ? envs[env] : null;
  }
  /** 止まった台の画面の「起こす」 */
  async startEnvironment(env: string): Promise<Result> {
    await this.ledgerOnly();
    const id = await this.unitOfEnvironment(env);
    if (!id) return { ok: false, error: msg("environment_not_found") };
    return id === MAIN_CONTAINER ? this.start(false) : this.openUnit(id);
  }
  /** 止まった台の画面が、起きるのを待つ間に読む */
  async environmentView(env: string): Promise<{ phase: Phase; error: Text | null } | null> {
    await this.ledgerOnly();
    const id = await this.unitOfEnvironment(env);
    if (!id) return null;
    if (id !== MAIN_CONTAINER) return this.unit(id).unitView();
    const [s, lastError] = await Promise.all([this.session(), this.kv.get<Text>("lastError")]);
    return { phase: s?.phase ?? "stopped", error: lastError ?? null };
  }

  /** apiOnly は API の run が起こすとき */
  async start(apiOnly = false): Promise<Result> {
    await this.ledgerOnly();
    await this.fleet.check(await this.fleet.units(), Date.now());
    return this.fleet.serial(async () => {
      const a = await this.fleet.admission(MAIN_CONTAINER);
      return a.ok ? this.life.start(apiOnly) : { ok: false as const, error: a.error };
    });
  }

  /** 順番待ちの run も終える。残すと、止めた直後に次の台が起きるため */
  async stop(reason: StopReason = "user") {
    await this.ledgerOnly();
    await this.inTurn(async () => {
      for (const r of await this.activeRuns()) if (r.container && r.state === "queued") await this.endRun(r, "failed", { kind: "stopped", message: { code: STOPPED[reason] } });
    });
    const r = await this.life.stop(reason);
    let stoppedUnit = false;
    for (const id of Object.keys(await this.fleet.units())) if (await this.fleet.stop(id, reason)) stoppedUnit = true;
    return r.ok || !stoppedUnit ? r : { ok: true as const };
  }

  alarm() {
    return this.host.alarm(async () => {
      await this.life.alarm();
      await this.watchRuns();
    });
  }

  /** 認証の情報は動いている t3 の環境変数に残るので、変えたら止める。新しいものは次の起動から使う */
  async setKey(a: ClaudeAuth) {
    await this.kv.put("apiKey", { kind: a.kind, box: await seal(a.value, this.env.AGENT_CLOUD_SECRET, CLAUDE_PURPOSE[a.kind]), savedAt: Date.now() } satisfies StoredKey);
    await this.releaseClaudeHold();
    await this.note("key-saved", { kind: a.kind });
    await this.stop("key-changed");
  }
  async deleteKey() {
    await this.kv.delete("apiKey");
    await this.releaseClaudeHold();
    await this.note("key-deleted");
    await this.stop("key-changed");
  }
  private async releaseClaudeHold() {
    await this.kv.put("claudeChangedAt", Date.now());
    await this.kv.delete("claudeHold");
  }

  // ---- GitHub

  private async tokens() {
    return (await this.kv.get<StoredToken[]>("githubTokens")) ?? [];
  }
  private unseal(t: StoredToken) {
    return open(t.box, this.env.AGENT_CLOUD_SECRET, "github-token");
  }

  /**
   * コンテナからの GitHub と Anthropic への要求に付ける値。Worker の中継（lib/egress.ts）だけが呼ぶ。コンテナには渡さない。
   * main と id の読めない要求には全部のトークンを返す。main 以外の台には、その台の repo に使う1本と範囲を返す（#65）
   */
  async egressSecrets(from: EgressFrom): Promise<EgressSecrets> {
    const list = await this.tokens();
    const key = await this.kv.get<StoredKey>("apiKey");
    const kind = key?.kind ?? "api-key";
    const claude = key ? { kind, value: await open(key.box, this.env.AGENT_CLOUD_SECRET, CLAUDE_PURPOSE[kind]) } : null;
    if (from.container === null || from.container === MAIN_CONTAINER)
      return { claude, github: await Promise.all(list.map(async (t) => ({ owner: t.owner, token: await this.unseal(t) }))) };
    const repo = await this.unitRepo(from.container);
    const t = repo ? tokenFor(list, repo) : undefined;
    return { claude, github: t ? [{ owner: t.owner, token: await this.unseal(t) }] : [], scope: { repo } };
  }

  /**
   * 台の repo。台帳が台の id を決めたときに書いたものだけを使い、台が送る履歴の行からは決めない（台が書ける値なので）。
   * この版より前にできた run の台は、最初の run から1回だけ決めて書く
   */
  private async unitRepo(id: string): Promise<string | null> {
    const k = unitRepoKey(id);
    const known = await this.kv.get<{ repo: string }>(k);
    if (known) return known.repo;
    const first = id.startsWith("run-") ? await this.getRun(`r_${id.slice(4)}`) : undefined;
    if (!first || first.container !== id) return null;
    await this.kv.put(k, { repo: first.repo });
    return first.repo;
  }
  /** 新しい台の id を決めたときに1回だけ書く。#63 の会話の台も、つなぎを作るときにここを呼ぶ */
  private async bindUnitRepo(id: string, repo: string) {
    if (isSettingsUnit(id)) throw new Error("the settings container never opens a repository");
    const k = unitRepoKey(id);
    if (!(await this.kv.get(k))) await this.kv.put(k, { repo });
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
    await this.toUnits(() => this.githubPayload());
    if ((await this.session())?.phase !== "running") return;
    this.ctx.waitUntil(this.writeClues());
    try {
      await this.applyGitHub();
    } catch (e) {
      console.error(`github: ${message(e)}`);
      await this.life.stop("key-changed");
    }
  }
  /** コンテナの中の置き場は1つなので、入れ替えは1つずつ順に行う。待っている間に変わった分は、後のものがまとめて置く */
  private githubQueue: Promise<unknown> = Promise.resolve();
  private applyGitHub(): Promise<void> {
    const run = this.githubQueue.then(async () => {
      const p = await this.githubPayload();
      if (p.what === "github") await container.applyGitHub(p.github);
    });
    this.githubQueue = run.catch(() => {});
    return run;
  }
  /** main と全部の台に置く GitHub の値 */
  private async githubPayload(): Promise<Payload> {
    const list = await this.tokens();
    const main = defaultOf(list, await this.kv.get<Chosen>("githubDefault"));
    // コンテナには値でなく目印を置く。Worker の中継が目印を本物に替える
    const tokens = list.map((t) => ({ owner: t.owner, token: githubPlaceholder(t.owner), ...commitIdentity(t.user) }));
    return { what: "github", github: { default: main?.owner ?? null, tokens } };
  }

  // ---- 外部の MCP。登録と記録は lib/mcp-registry.ts、中継は lib/mcp-gateway.ts

  private readonly mcp = new McpRegistry(
    this.ctx.storage,
    this.env.AGENT_CLOUD_SECRET,
    async () => (await this.activeRuns()).filter((r) => r.state !== "queued").map((r) => ({ id: r.id, container: placeOf(r) })),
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
  mcpOpen(name: string, tool: string | null, from: EgressFrom) {
    return this.mcp.mcpOpen(name, tool, from);
  }
  mcpRenew(name: string, rev: string) {
    return this.mcp.mcpRenew(name, rev);
  }
  mcpDone(call: string, outcome: McpCall["outcome"], bytes: number) {
    return this.mcp.mcpDone(call, outcome, bytes);
  }
  private async mcpChanged() {
    await this.kv.put("mcpRev", crypto.randomUUID());
    await this.toUnits(async () => ({ what: "mcp", names: await this.mcp.names() }));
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

  // ---- 設定のチャット（lib/settings-chat.ts、docs/11-settings-chat.md）

  /** 待っている案の期限は、読むときに時刻と比べる。alarm は予約しない */
  private readonly changes = new Changes(
    { get: async () => (await this.kv.get<Proposal[]>("settingsChanges")) ?? [], put: (list) => this.kv.put("settingsChanges", list) },
    {
      limits: async () => {
        const overrides = await this.overrides();
        return { values: effectiveLimits(this.env, overrides), file: fileLimits(this.env), overrides };
      },
      model: () => this.defaultModel(),
      server: async (name) => (await this.mcp.view()).servers.find((s) => s.name === name) ?? null,
      setLimits: (o) => this.setLimits(o),
      setModel: (model) => this.setDefaultModel(model),
      updateMcp: (name, p) => this.updateMcp(name, p),
    },
    (event, data) => this.note(event, data),
  );
  private readonly desk = new SettingsDesk(
    {
      limits: async () => {
        const o = await this.overrides();
        return { values: effectiveLimits(this.env, o), file: fileLimits(this.env), saved: Object.keys(o), range: LIMIT_RANGE, disabled: this.env.AGENT_CLOUD_DISABLED === "1" };
      },
      containers: containerLimit(this.env),
      model: () => this.defaultModel(),
      servers: async () => (await this.mcp.view()).servers,
      credentials: async () => {
        const [key, tokens, chosen] = await Promise.all([this.kv.get<StoredKey>("apiKey"), this.tokens(), this.kv.get<Chosen>("githubDefault")]);
        const main = defaultOf(tokens, chosen);
        return {
          claude: key ? { kind: key.kind ?? "api-key", savedAt: key.savedAt } : null,
          github: tokens.map((t) => ({ owner: t.owner, kind: t.kind, savedAt: t.savedAt, isDefault: t === main })),
        };
      },
      status: () => this.status(),
    },
    this.changes,
  );

  /** コンテナの外向きの通信を受ける入口（lib/settings-mcp.ts）だけが呼ぶ */
  async settingsTool(from: EgressFrom, tool: string, args: unknown) {
    await this.ledgerOnly();
    return this.desk.call(from, tool, args);
  }
  /** 画面（/action/changes/<id> と /action）だけが呼ぶ。設定を変えるのは decideSettingsChange だけで、コンテナからの口は無い */
  async settingsChangeForm(id: string): Promise<{ view: ChangeView; nonce: string } | null> {
    await this.ledgerOnly();
    return this.changes.form(id);
  }
  async settingsChanges(): Promise<ChangeView[]> {
    await this.ledgerOnly();
    return this.changes.pending();
  }
  async decideSettingsChange(id: string, approve: boolean, nonce: unknown): Promise<ChangeView | "refused" | null> {
    await this.ledgerOnly();
    return this.changes.decide(id, approve, nonce);
  }
  /** 画面の「設定のチャットを開く」。設定の台を起こすだけで、会話は起こさない */
  async openSettingsChat(): Promise<Result> {
    await this.ledgerOnly();
    const r = await this.openUnit(SETTINGS_UNIT);
    if (r.ok || typeof r.error === "string" || r.error.code !== "container_limit") return r;
    const { max, running } = await this.slots();
    return { ok: false, error: msg("settings_chat_container_limit", { max, running }) };
  }
  /** 画面が、設定の台が起きるのを待つ間に読む */
  async settingsChatView(): Promise<{ phase: Phase; error: Text | null; environment: string | null }> {
    await this.ledgerOnly();
    return { ...(await this.unit(SETTINGS_UNIT).unitView()), environment: await this.environmentOf(SETTINGS_UNIT) };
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

  // ---- 画面の「リポジトリを開く」（lib/repo-job.ts、docs/08 の「画面から開く」）

  /** 1つずつ順に受ける。GitHub を待つ間にもう一度押されても、台を2つ起こさないため */
  private repoTurn: Promise<unknown> = Promise.resolve();
  private inRepoTurn<T>(f: () => Promise<T>): Promise<T> {
    const run = this.repoTurn.then(f);
    this.repoTurn = run.catch(() => {});
    return run;
  }
  private async repoJob(): Promise<RepoJob | undefined> {
    const [job, units, main] = await Promise.all([this.kv.get<RepoJob>("repoJob"), this.fleet.units(), this.session()]);
    return repoJobSeen(job, (id) => (id === undefined ? main !== undefined && main.phase !== "stopped" : id in units), Date.now());
  }

  /**
   * 専用の台を起こし、その台で repo を開く。main は起こさない。受け付けるとすぐ返り、進み具合は status の repo に出る。
   * 開いている途中と、開いた台でまだ会話を始めていない間は、同じ repo で何度呼んでも台は増えない
   */
  openRepo(name: string): Promise<Result> {
    return this.inRepoTurn(async () => {
      const job = await this.repoJob();
      if (pending(job)) return job.name.toLowerCase() === name.toLowerCase() ? { ok: true } : { ok: false, error: msg("repo_busy", { repo: job.name }) };
      const t = tokenFor(await this.tokens(), name);
      const owner = name.split("/")[0];
      if (!t) return { ok: false, error: msg("github_token_missing", { owner }) };
      let repo: Repo;
      try {
        repo = await fetchRepo(await this.unseal(t), name);
      } catch (e) {
        return { ok: false, error: msg("about_repo", { repo: name, reason: textOf(e) }) };
      }
      return this.openRepoUnit(repo.name, (await this.unusedUnit(job, repo.name)) ?? linkUnitId(newLinkId(Date.now())));
    });
  }
  private async unusedUnit(job: RepoJob | undefined, repo: string): Promise<string | null> {
    if (job?.state !== "ready" || !job.container || job.name !== repo || !(job.container in (await this.fleet.units()))) return null;
    return (await this.unit(job.container).unitUnused().catch(() => false)) ? job.container : null;
  }
  private async openRepoUnit(name: string, container: string): Promise<Result> {
    await this.bindUnitRepo(container, name);
    await this.kv.put("repoJob", { name, state: "queued", at: Date.now(), tries: 0, container } satisfies RepoJob);
    let r: Result;
    try {
      r = await this.openUnit(container);
      if (r.ok) await this.unit(container).unitLinkReady();
    } catch (e) {
      await this.note("repo-failed", { repo: name, container, error: message(e) });
      r = { ok: false, error: msg("container_unreachable") };
    }
    if (r.ok) return r;
    await this.kv.delete("repoJob");
    if (container in (await this.fleet.units())) await this.fleet.stop(container, "user");
    else await this.kv.delete(unitRepoKey(container));
    return { ok: false, error: await this.repoRefusal(r.error) };
  }
  /** 起こせなかった理由に、空け方を添える */
  private async repoRefusal(error: Text): Promise<Text> {
    if (typeof error === "string") return error;
    if (error.code === "container_limit") return msg("repo_container_limit", await this.slots());
    return error.code === "month_limit" ? msg("repo_month_limit", { hours: (await this.limits()).monthMs / 3_600_000 }) : error;
  }
  /** main で開いていた版が、開いている途中で残した仕事（#97） */
  private moveRepoJob(): Promise<void> {
    return this.inRepoTurn(async () => {
      const job = await this.kv.get<RepoJob>("repoJob");
      if (!pending(job) || job.container) return;
      const r = await this.openRepoUnit(job.name, linkUnitId(newLinkId(Date.now())));
      if (!r.ok) await this.kv.put("repoJob", { name: job.name, state: "failed", at: Date.now(), tries: job.tries, error: r.error } satisfies RepoJob);
    });
  }

  private async unitRepoJob(unit: string): Promise<RepoJob | undefined> {
    const job = await this.kv.get<RepoJob>("repoJob");
    return pending(job) && job.container === unit ? job : undefined;
  }
  private async repoWork(unit: string): Promise<RepoWork | null> {
    const job = await this.unitRepoJob(unit);
    if (!job) return null;
    if (worn(job)) {
      await this.failRepo(job, msg("repo_open_interrupted"));
      return null;
    }
    await this.kv.put("repoJob", { ...job, state: "opening", at: Date.now(), tries: job.tries + 1 } satisfies RepoJob);
    return { open: job.name };
  }
  private async failRepo(job: RepoJob, error: Text, stop = true) {
    await this.kv.put("repoJob", { ...job, state: "failed", at: Date.now(), error } satisfies RepoJob);
    await this.note("repo-failed", { repo: job.name, container: job.container, error: typeof error === "string" ? error : error.code });
    if (stop && job.container) this.ctx.waitUntil(this.fleet.stop(job.container, "user"));
  }
  /** environmentId を読めていない台は、画面から行けない。投げて、台の次の見回りでやり直させる */
  async unitRepoDone(id: string, session: string, done: RepoDone): Promise<void> {
    await this.ledgerOnly();
    await this.fleet.known(id, session);
    const job = await this.unitRepoJob(id);
    if (!job) return;
    if ("error" in done) return this.failRepo(job, done.error);
    if (!(await this.environmentOf(id))) throw new Error(`the environment of ${id} is not known yet`);
    await this.kv.put("repoJob", { ...job, state: "ready", at: Date.now() } satisfies RepoJob);
    await this.note("repo-opened", { repo: job.name, container: id, ...done });
  }
  private async environmentOf(id: string): Promise<string | null> {
    const envs = (await this.kv.get<Environments>("environments")) ?? {};
    return Object.keys(envs).find((env) => envs[env] === id && isEnvironmentId(env)) ?? null;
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
  /** 台に置くつなぎは、台も止める。台が止まったことでやめるとき（stop が false）は止めない */
  private async failLink(id: string, error: Text, stop = true) {
    const l = await this.patchLink(id, { state: "failed", step: "done", error }, "starting");
    if (!l) return;
    await this.note("link-failed", { link: id, error: typeof error === "string" ? error : error.code });
    if (stop && l.container && l.container in (await this.fleet.units())) this.ctx.waitUntil(this.fleet.stop(l.container, "user"));
  }
  /** 台の起動が1つ終わった。run を失敗にし、その台で始めている途中のつなぎと、開いている途中の repo をやめる */
  private async unitStopped(id: string, reason: StopReason) {
    await this.failRunsAt(id, reason);
    for (const l of await this.activeLinks()) if (l.container === id) await this.failLink(l.id, msg("link_stopped"), false);
    const job = await this.unitRepoJob(id);
    if (job) await this.failRepo(job, msg("repo_open_stopped"), false);
  }

  /** t3 の MCP を読む。トークンが断られたら、作り直して1回だけやり直す */
  private async withMcp<T>(read: (token: string) => Promise<T>): Promise<T> {
    try {
      return await read(await this.mcpToken());
    } catch (e) {
      if (!(e instanceof McpAuthError)) throw e;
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
    await this.note("link-starting", { link: l.id, repo: l.repo, container: l.container });
    await this.patch({ apiOnly: false });
    await this.openLinkUnit(l.id, l.repo, l.container);
    await this.kv.setAlarm(Date.now());
  }
  /** 頼みを拾った時点で台を起こし始める。元の会話のターンが終わるのを待つ間に、台の起動を進めておく。枠が無くても main には回さない */
  private async openLinkUnit(id: string, repo: string, unit: string) {
    await this.bindUnitRepo(unit, repo);
    const r = await this.openUnit(unit);
    if (r.ok) return;
    const full = typeof r.error !== "string" && r.error.code === "container_limit";
    await this.failLink(id, full ? msg("link_container_limit", await this.slots()) : r.error, false);
  }
  private async slots() {
    const ids = Object.keys(await this.fleet.units());
    const chats = ids.filter((id) => isLinkUnit(id) || isSettingsUnit(id)).length;
    const phase = (await this.session())?.phase;
    const main = phase && phase !== "stopped" ? 1 : 0;
    return { max: containerLimit(this.env), running: main + ids.length, main, runs: ids.length - chats, chats };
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
    await this.moveRepoJob();
    const active = await this.activeLinks();
    for (const l of active) {
      try {
        await this.advanceLink(l.id);
      } catch (e) {
        await this.note("link-step-failed", { link: l.id, error: message(e) });
        const cur = await this.getLink(l.id);
        if (cur?.step === "open" || (cur?.step === "wait" && overdue(cur, Date.now()))) await this.failLink(l.id, textOf(e));
      }
    }
    return active.length > 0;
  }

  private async advanceLink(id: string) {
    let l = (await this.getLink(id)) ?? null;
    if (l?.state !== "starting") return;
    if (!l.container) l = await this.moveLink(l);
    if (!l?.container) return;
    if (l.step === "open") {
      if (l.opens >= MAX_TRIES) return this.failLink(id, msg("repo_open_interrupted"));
      l = await this.patchLink(id, { opens: l.opens + 1 }, "starting");
      if (!l) return;
      const t = tokenFor(await this.tokens(), l.repo);
      if (!t) return this.failLink(id, msg("github_token_missing", { owner: l.repo.split("/")[0] }));
      const took = { infoMs: Date.now(), waitMs: 0 };
      const info = await fetchRepoInfo(await this.unseal(t), l.repo);
      took.infoMs = Date.now() - took.infoMs;
      this.took.set(id, took);
      l = await this.patchLink(id, { repo: info.name, base: info.defaultBranch, step: "wait" }, "starting");
    }
    if (l?.step === "wait") {
      const t0 = Date.now();
      if (!(await this.sourceEnded(l))) return;
      const took = this.took.get(id);
      if (took) took.waitMs = Date.now() - t0;
      l = await this.patchLink(id, { step: "launch" }, "starting");
    }
    if (l?.step !== "launch" || !l.container) return;
    if (l.launches >= MAX_TRIES) return this.failLink(id, msg("link_start_interrupted"));
    await this.callUnit(l, l.container);
  }

  /** 全部を main で動かしていた版が、始めている途中で残したつなぎ（#96）。main でスレッドを起こしかけていれば、2つ起こさないようやめる */
  private async moveLink(l: StoredLink): Promise<StoredLink | null> {
    if (l.launches > 0) {
      await this.failLink(l.id, msg("link_update_interrupted"));
      return null;
    }
    const container = linkUnitId(l.id);
    if (!(await this.patchLink(l.id, { container }, "starting"))) return null;
    await this.openLinkUnit(l.id, l.repo, container);
    const moved = await this.getLink(l.id);
    return moved?.state === "starting" ? moved : null;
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

  /** link-ready の記録に添える内訳 */
  private took = new Map<string, { infoMs: number; waitMs: number }>();

  /**
   * 台に、会話を起こす仕事があると知らせる。1分ごとの見回りのたびに知らせ直すので、届かなかった知らせは次で埋まる。
   * 台が起きないまま時間が過ぎたらやめる。台の起動が失敗したときは、台が止まった知らせ（unitStopped）が先にやめている
   */
  private async callUnit(l: StoredLink, unit: string) {
    if (!(unit in (await this.fleet.units()))) return this.failLink(l.id, msg("link_stopped"), false);
    if (Date.now() - l.createdAt > UNIT_LAUNCH_LIMIT_MS) return this.failLink(l.id, msg("link_unit_slow"));
    await this.unit(unit).unitLinkReady();
  }

  /**
   * 台が自分の alarm で聞く。元の会話のターンがまた動いていれば待つ段に戻し、終わっていれば main の t3 から前のやり取りを読んで、
   * 台で起こす仕事を返す。台からは main の t3 を読めないので、読むのはここで、渡す文に入れる
   */
  private async linkWork(unit: string): Promise<LinkWork | null> {
    const l = (await this.activeLinks()).find((x) => x.container === unit && x.step === "launch");
    if (!l?.base) return null;
    if (l.launches >= MAX_TRIES) {
      await this.failLink(l.id, msg("link_start_interrupted"));
      return null;
    }
    const next = await this.patchLink(l.id, { launches: l.launches + 1 }, "starting");
    if (!next) return null;
    let read: Awaited<ReturnType<typeof container.readMessages>>;
    try {
      if ((await this.session())?.phase !== "running" || !(await container.running())) throw new AppError(msg("not_running"));
      const v = sourceVerdict(await this.withMcp((t) => container.readHead(t, l.source.threadId)));
      if (v === "running") {
        await this.patchLink(l.id, { step: "wait", launches: l.launches }, "starting");
        return null;
      }
      if (v === "stopped") {
        await this.failLink(l.id, msg("link_source_stopped"));
        return null;
      }
      read = await this.withMcp((t) => container.readMessages(t, l.source.threadId));
    } catch (e) {
      await this.note("link-source-unreadable", { link: l.id, error: message(e) });
      if (next.launches >= MAX_TRIES || !(await container.running().catch(() => false))) await this.failLink(l.id, msg("link_source_unreadable"));
      return null;
    }
    const upTo = lastPosition(read.items);
    const ready = await this.patchLink(l.id, { upTo }, "starting");
    if (!ready) return null;
    const past = pastSessions(await this.sessionList(), l.repo, [l.source.threadId]);
    return {
      link: l.id,
      repo: l.repo,
      base: l.base,
      branch: l.branch,
      title: read.thread.title?.trim() || l.repo,
      model: modelFor(modelOf(read.thread), await this.kv.get<string>("defaultModel")),
      message: handover(ready, utterances(read.items, upTo), past),
      retry: l.launches > 0,
    };
  }
  private async linkDone(unit: string, id: string, done: LinkDone) {
    const l = await this.getLink(id);
    if (!l || l.container !== unit) return;
    if ("error" in done) {
      await this.note("link-step-failed", { link: id, container: unit, error: done.error });
      const f = startFailure(done.error, Date.now());
      if (!f.retry || l.launches >= MAX_TRIES) await this.failLink(id, f.error.message);
      return;
    }
    const env = Object.entries((await this.kv.get<Environments>("environments")) ?? {}).find(([, c]) => c === unit)?.[0];
    const path = done.path ?? (env ? l.source.path.replace(/[^/]+\/[^/]+$/, `${env}/${encodeURIComponent(done.threadId)}`) : null);
    if (!path) {
      await this.failLink(id, msg("environment_not_found"));
      return;
    }
    await this.kv.put(`linkBy:${done.threadId}`, [id]);
    const ready = await this.patchLink(id, { target: { threadId: done.threadId, path }, state: "ready", step: "done", readyAt: Date.now() }, "starting");
    if (!ready) return;
    await this.note("link-ready", { link: id, repo: l.repo, container: unit, ...this.took.get(id), ms: Date.now() - l.createdAt });
    this.took.delete(id);
    this.ctx.waitUntil(this.writeLinks());
  }

  /** GET /action/api/links?thread= の中身 */
  async linkOf(thread: string): Promise<LinkView<StoredLink>> {
    await this.pollStarts();
    const id = ((await this.kv.get<string[]>(`linkBy:${thread}`)) ?? [])[0];
    const link = id ? await this.getLink(id) : undefined;
    if (!link) return { link: null, role: null };
    if (link.source.threadId === thread) {
      const target = link.target?.threadId;
      const [source, sess, session] = await Promise.all([this.kv.get<HistoryEntry>(`sess:${thread}`), target ? this.kv.get<HistoryEntry>(`sess:${target}`) : undefined, this.session()]);
      const startedAt = !link.container ? (session?.startedAt ?? 0) : link.state === "ready" ? ((await this.fleet.units())[link.container]?.startedAt ?? Infinity) : 0;
      return sourceView(link, source, sess, startedAt);
    }
    if (link.container) return this.unitTargetView(link, link.container, thread);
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
  /** 台にある対象の会話の画面。前のやり取りは、台に渡した最初の文から出す。main が止まっていても出せる */
  private async unitTargetView(link: StoredLink, unit: string, thread: string): Promise<LinkView<StoredLink>> {
    if (!(unit in (await this.fleet.units()))) return { link, role: "target", after: null };
    try {
      const [v, sess] = await Promise.all([this.unit(unit).unitThreadView(thread, link.base, link.branch), this.kv.get<HistoryEntry>(`sess:${thread}`)]);
      if (!v) return { link, role: "target", after: null };
      const left = v.left ?? { kept: true, changes: false };
      const pr = sess?.pr ? { number: sess.pr.number, url: sess.pr.url } : null;
      return { link, role: "target", previous: v.first ? earlierIn(v.first) : [], after: { turns: v.turns, branch: left.kept || pr ? v.branch : null, pr, changes: left.changes } };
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
   * 元の会話に戻す。本人の「戻す」（POST /action/api/links/revert と /action/links/<id>）だけが呼ぶ。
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
    const running = this.retiring.get(id) ?? (l.container ? this.retireUnit(l, l.container) : this.retireTarget(id)).finally(() => this.retiring.delete(id));
    this.retiring.set(id, running);
    await running;
    return { ok: true, path: l.source.path };
  }
  private retiring = new Map<string, Promise<void>>();
  /**
   * 台に置いた対象の会話は、台ごと保存して止める。アーカイブしないので、履歴から開けば続きができる。
   * 戻る先の main が止まっていれば起こす。枠が無ければ、台が止まり終えたとき（unitClosed）に起こす
   */
  private async retireUnit(l: StoredLink, unit: string) {
    const up = unit in (await this.fleet.units());
    const s = await this.session();
    const mainDown = !s || s.phase === "stopped";
    if (mainDown && up) await this.kv.put("entryAfter", { unit, at: Date.now() } satisfies EntryAfter);
    if (up) await this.fleet.stop(unit, "user");
    if (!mainDown) return;
    const r = await this.start(false);
    if (r.ok) {
      await this.kv.delete("entryAfter");
      return;
    }
    if (up && typeof r.error !== "string" && r.error.code === "container_limit") return;
    await this.kv.delete("entryAfter");
    await this.note("entry-start-failed", { link: l.id, error: typeof r.error === "string" ? r.error : r.error.code });
  }
  private async startEntryAfter(unit: string) {
    const after = await this.kv.get<EntryAfter>("entryAfter");
    if (after?.unit !== unit) return;
    await this.kv.delete("entryAfter");
    if (Date.now() - after.at > ENTRY_AFTER_MS) return;
    const r = await this.start(false);
    if (!r.ok) await this.note("entry-start-failed", { container: unit, error: typeof r.error === "string" ? r.error : r.error.code });
  }
  private async retireTarget(id: string) {
    const l = await this.getLink(id);
    if (!l?.target || l.archive?.ok) return void (await this.writeLinks());
    const threadId = l.target.threadId;
    let archive: ArchiveResult;
    try {
      await this.stopTarget(threadId);
      const access = await this.access();
      if (!access) throw new AppError(msg("not_running"));
      await container.archiveThread(access.bearer, threadId, `action:revert:${id}`);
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
  /** 変更があるもの、push していないもの、無視されたファイルがあるもの、PR が開いているものは残す（pruneWorktrees と同じ） */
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
    await this.toUnits(async () => ({ what: "env", repos: [{ repo: after.repo, vars: plain }], clear: false, strict: false }));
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
    const plain = await this.plainEnv(after);
    await this.toUnits(async () => ({ what: "env", repos: [{ repo: after.repo, vars: plain }], clear: false, strict: true }));
    if (!(await this.writeEnv(after.repo, plain))) await this.life.stop("key-changed");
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
   * コンテナの中の Claude が action-env need で知らせた名前を、画面の「足りない変数」に足す。動いている run のスレッドなら、
   * repo はその run の記録から決め、run にも名前を残す（nextStep が needs-env で終える）。GitHub のトークンの無い owner の repo は捨てる
   */
  private async ingestEnvReports(raw: unknown, at: string = MAIN_CONTAINER) {
    const reports = parseReports(raw);
    if (!reports.length) return;
    const tokens = await this.tokens();
    const active = (await this.activeRuns()).filter((r) => placeOf(r) === at);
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
    if (await this.refuseNewRun(!r.container)) return false;
    const now = Date.now();
    const id = newRunId(now);
    const res = await this.enqueue(
      {
        id, repo: r.repo, issue: r.issue, title: r.title, source: r.source, model: r.model, state: "queued", createdAt: now, updatedAt: now,
        branch: r.branch, base: r.base, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId: r.tokenId, kind: "follow-up", parent: r.parent ?? r.id,
        text: envReadyText(r.envNeeded ?? []), threadId: r.threadId, expectPr: (r.kind ?? "issue") === "issue" || r.expectPr === true, container: r.container,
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

  /** 中継が届かなかったとき */
  suspect() {
    return this.life.suspect();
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
    if (req.task !== undefined) return this.createTaskRun(req, tokenId, scope, idemKey, again);
    const blocked = await this.refuseNewRun(false);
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
    if (dup) return { status: 409, run: dup, error: msg("run_exists", { target: msg("run_target_issue", { repo: repo.name, issue: req.issue }), run: dup.id }) };
    const id = newRunId(now);
    return this.enqueue(
      {
        id, repo: repo.name, issue: req.issue, title: issue.title.slice(0, 200), source: req.source, model: req.model, state: "queued",
        createdAt: now, updatedAt: now, branch: branchOf(req.issue, id), base: repo.defaultBranch, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId,
        container: containerIdOf(id),
      },
      idemKey,
    );
  }

  /**
   * 決まった命令の run。既定のブランチの先頭の commit を読み、その commit の .action/tasks.json を検査してから並べる。
   * Claude の利用上限で断るのは、claude が true の task だけである
   */
  private async createTaskRun(req: TaskRequest, tokenId: string, scope: TokenScope, idemKey: string | null, again: () => Promise<CreateRunResult | null>): Promise<CreateRunResult> {
    const blocked = await this.refuseNewRun(false, false);
    if (blocked) return blocked;
    const t = tokenFor(await this.tokens(), req.repo);
    if (!t) return { status: 422, error: msg("github_token_missing", { owner: req.repo.split("/")[0] }) };
    let repo, commit, text, file;
    try {
      const token = await this.unseal(t);
      repo = await fetchRepoInfo(token, req.repo);
      const moved = refuseRun(scope, { repo: repo.name });
      if (moved) return { status: 403, error: moved };
      if (repo.archived) return { status: 409, error: msg("repo_archived", { repo: repo.name }) };
      const name = repo.name;
      const head = await fetchBranchHead(token, name, repo.defaultBranch);
      commit = head;
      ({ file, text } = await tasksFileOrLegacy(TASKS_FILE, (path) => fetchFileAt(token, name, path, head)));
    } catch (e) {
      if (e instanceof GitHubError) return { status: 422, error: msg("about_repo", { repo: req.repo, reason: e.msg }) };
      throw e;
    }
    const invalid = (reason: string): CreateRunResult => ({ status: 400, error: msg("task_invalid", { repo: repo.name, file, branch: repo.defaultBranch, reason }) });
    if (text === null) return invalid("the file does not exist");
    const parsed = parseTasksFile(text, Math.floor((await this.limits()).runMs / 60_000));
    if ("error" in parsed) return invalid(parsed.error);
    const spec = parsed.tasks[req.task];
    if (!spec) return { status: 400, error: msg("task_not_found", { repo: repo.name, file, task: req.task }) };
    if (spec.claude) {
      const held = await this.claudeHeld();
      if (held) return held;
    }
    // ここから先は保存だけで、外へ出ない。待っている間に届いた同じ要求は、ここで見つかる
    const twice = await again();
    if (twice) return twice;
    const dup = (await this.activeRuns()).find((r) => r.kind === "task" && r.repo.toLowerCase() === repo.name.toLowerCase() && r.task === req.task);
    if (dup) return { status: 409, run: dup, error: msg("run_exists", { target: msg("run_target_task", { repo: dup.repo, task: req.task }), run: dup.id }) };
    const now = Date.now();
    const id = newRunId(now);
    return this.enqueue(
      {
        id, repo: repo.name, issue: 0, title: req.task, source: req.source, model: null, state: "queued", createdAt: now, updatedAt: now, branch: "", base: repo.defaultBranch,
        turns: 0, answered: 0, nudged: 0, retries: 0, tokenId, kind: "task", task: req.task, commit, spec, container: containerIdOf(id),
      },
      idemKey,
    );
  }

  /** そのスレッドを持つ台。run の記録を先に見て、無ければ履歴の行を見る。main なら undefined */
  private async placeOfThread(threadId: string, runs: Run[]): Promise<string | undefined> {
    const run = runs.find((r) => r.threadId === threadId);
    if (run) return run.container;
    const row = await this.kv.get<HistoryEntry>(`sess:${threadId}`);
    return row && ownerOf(row) !== MAIN_CONTAINER && !isSettingsUnit(row.container) ? row.container : undefined;
  }

  /**
   * 新しい run を受け付けない理由。受け付けるなら null。止めている途中の main は、main で動かす run だけを断る。
   * claude が false なら Claude の利用上限を見ない（Claude を使わない決まった命令の run）
   */
  private async refuseNewRun(onMain: boolean, claude = true): Promise<CreateRunResult | null> {
    const now = Date.now();
    const l = await this.limits();
    if (l.disabled) return { status: 503, error: msg("disabled") };
    if (usedMs(await this.kv.get<Usage>("usage"), now) >= l.monthMs) return { status: 429, error: msg("month_limit", { hours: l.monthMs / 3_600_000 }) };
    if (onMain && (await this.session())?.phase === "stopping") return { status: 503, error: msg("container_stopping") };
    return claude ? this.claudeHeld() : null;
  }
  private async claudeHeld(): Promise<CreateRunResult | null> {
    const now = Date.now();
    const hold = await this.kv.get<ClaudeHold>("claudeHold");
    if (hold && hold.until > now) return { status: 429, error: msg("claude_limit_hold", { until: new Date(hold.until).toISOString(), reason: hold.message }), retryAfter: retryAfterSeconds(hold.until, now) };
    return null;
  }
  /** Claude の利用上限で待っている間か。待っている間は、Claude を使う run を始めない */
  private async holding(now = Date.now()) {
    const hold = await this.kv.get<ClaudeHold>("claudeHold");
    return Boolean(hold && hold.until > now);
  }

  /** 並べて、動かす台が止まっていれば起こす。台の枠が空いていなければ、並べたまま待つ（docs/10） */
  private async enqueue(run: Run, idemKey: string | null): Promise<CreateRunResult> {
    const l = await this.limits();
    const active = await this.activeRuns();
    if (active.filter((r) => r.state === "queued").length >= l.queuedRuns) return { status: 429, error: msg("queue_full", { count: l.queuedRuns }) };
    if (idemKey) run.idempotencyKey = idemKey;
    if (isSettingsUnit(run.container)) throw new Error("runs never go to the settings container");
    if (run.container === containerIdOf(run.id)) await this.bindUnitRepo(run.container, run.repo);
    await this.putRun(run);
    if (idemKey) await this.kv.put(idemKey, run.id);
    await this.kv.put("runActive", [...((await this.kv.get<string[]>("runActive")) ?? []), run.id]);
    const ids = [run.id, ...((await this.kv.get<string[]>("runIds")) ?? [])];
    await this.kv.put("runIds", ids.slice(0, KEEP_RUNS));
    for (const old of ids.slice(KEEP_RUNS)) await this.forgetRun(old);
    await this.note("run-queued", { run: run.id, repo: run.repo, issue: run.issue, ...(run.kind ? { kind: run.kind } : {}), ...(run.pr ? { pr: run.pr } : {}) });
    if (run.container) {
      // 先に見張りを予約する。台を起こす途中でデプロイなどで切れても、待ったまま残さない
      await this.armWatch();
      await this.dispatchRuns();
      if (run.container in (await this.fleet.units())) await this.fleet.wake(run.container);
      const placed = (await this.getRun(run.id)) ?? run;
      if (placed.state !== "failed" || !placed.error) return { status: 202, run: placed };
      await this.releaseIdempotencyKey(placed);
      return { status: 429, error: placed.error.message };
    }
    const s = await this.session();
    if (!s || s.phase === "stopped") {
      const started = await this.start(true);
      if (!started.ok) {
        await this.endRun(run, "failed", { kind: "stopped", message: started.error });
        await this.releaseIdempotencyKey(run);
        return { status: 429, error: started.error };
      }
    } else if (s.phase === "running") await this.kv.setAlarm(Date.now());
    return { status: 202, run };
  }

  /**
   * 429 で断った run の Idempotency-Key を外す。同じ鍵で送り直す呼び手に、前の失敗を200で返さず、受け付け直すため。
   * 記録の鍵も外す。残すと、後で forgetRun が同じ鍵の新しい run の対応を消す。終わった run は putRun が書かないので直接置く
   */
  private async releaseIdempotencyKey(r: Run) {
    if (!r.idempotencyKey) return;
    if ((await this.kv.get<string>(r.idempotencyKey)) === r.id) await this.kv.delete(r.idempotencyKey);
    const stored = await this.getRun(r.id);
    if (stored) {
      delete stored.idempotencyKey;
      await this.kv.put(`run:${r.id}`, stored);
    }
    delete r.idempotencyKey;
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
    // 履歴の行は台が送る。設定の台の行から run の置き場を決めると、run が設定の道具に届く（docs/11）
    const threadId = findByPr(runs, (await this.sessionList()).filter((x) => !isSettingsUnit(x.container)), req.repo, req.pr, pull.head);
    if (!threadId && !req.new) return { status: 404, error: msg("pr_session_not_found", { repo: req.repo, pr: req.pr }) };
    const now = Date.now();
    const id = newRunId(now);
    const parent = threadId ? runs.find((r) => r.threadId === threadId) : undefined;
    const container = threadId ? await this.placeOfThread(threadId, runs) : containerIdOf(id);
    const blocked = !container ? await this.refuseNewRun(true) : null;
    if (blocked) return blocked;
    const session = threadId ? await this.kv.get<HistoryEntry>(`sess:${threadId}`) : undefined;
    return this.enqueue(
      {
        id, repo: req.repo, issue: parent?.issue ?? session?.issue ?? req.pr, title: pull.title.slice(0, 200), source: req.source, model: req.model ?? parent?.model ?? null,
        state: "queued", createdAt: now, updatedAt: now,
        // 続きは元のスレッドのブランチ。新しく起こすときは、PR のブランチから切った別の名前にして、PR のブランチへ push させる
        branch: threadId ? session?.branch ?? parent?.branch ?? pull.head : `action/pr-${req.pr}-${id.slice(-6)}`,
        base: pull.base, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId,
        kind: threadId ? "follow-up" : "pr", pr: req.pr, text: req.text, prNumber: req.pr, prUrl: pull.url, ...(threadId ? {} : { head: pull.head }),
        ...(threadId ? { threadId } : {}), ...(parent ? { parent: parent.id } : {}), container,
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
    const blocked = await this.refuseNewRun(!r.container);
    if (blocked) return blocked;
    const now = Date.now();
    const nid = newRunId(now);
    return this.enqueue(
      {
        id: nid, repo: r.repo, issue: r.issue, title: r.title, source: r.source, model: r.model, state: "queued", createdAt: now, updatedAt: now,
        branch: r.branch, base: r.base, turns: 0, answered: 0, nudged: 0, retries: 0, tokenId, kind: "follow-up", parent: r.parent ?? r.id, text, threadId: r.threadId,
        container: r.container,
      },
      idemKey,
    );
  }

  private async forgetRun(id: string) {
    const r = await this.getRun(id);
    if (r?.idempotencyKey) await this.kv.delete(r.idempotencyKey);
    if (r?.kind === "task") await this.kv.delete(outputKey(id));
    await this.kv.delete(`run:${id}`);
  }

  /** 続きが届いたスレッドの、前の run に残した質問を消す。終わった run は putRun が書かないので直接置く */
  private async dropQuestions(threadId: string) {
    const ids = (await this.kv.get<string[]>("runIds")) ?? [];
    for (let i = 0; i < ids.length; i += 100) {
      const m = await this.kv.get<Run>(ids.slice(i, i + 100).map((id) => `run:${id}`));
      for (const { questions, ...r } of m.values()) if (questions && r.threadId === threadId) await this.kv.put(`run:${r.id}`, r);
    }
  }

  /** その台の、threadId のある run の分だけ。新しい run を優先する */
  private async runFiles(at: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    const ids = (await this.kv.get<string[]>("runIds")) ?? [];
    for (let i = 0; i < ids.length; i += 100) {
      const m = await this.kv.get<Run>(ids.slice(i, i + 100).map((id) => `run:${id}`));
      for (const r of m.values()) if (r.threadId && placeOf(r) === at && !files[runFileName(r.threadId)]) files[runFileName(r.threadId)] = runFileBody(r);
    }
    return files;
  }
  private async rewriteRunFiles() {
    const files = await this.runFiles(MAIN_CONTAINER);
    if (Object.keys(files).length) await container.writeRunFiles(files);
  }

  /** API が読む1件。その API トークンの範囲の外なら 403 で、中身は返さない */
  async run(id: string, tokenId: string): Promise<{ status: 200; run: Run } | { status: 403 | 404; error: Text }> {
    const r = await this.getRun(id);
    if (!r) return { status: 404, error: msg("run_not_found") };
    const refused = refuseRun(await this.scopeOfToken(tokenId), { repo: r.repo });
    return refused ? { status: 403, error: refused } : { status: 200, run: r };
  }
  /** 決まった命令の run の出力の末尾。run の記録と別の鍵に置き、GET /api/runs/:id だけが読む。終わる前と、ほかの種類の run は null */
  async runOutput(id: string, tokenId: string): Promise<TaskOutput | null> {
    const r = await this.run(id, tokenId);
    return r.status === 200 && r.run.kind === "task" ? ((await this.kv.get<TaskOutput>(outputKey(id))) ?? null) : null;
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
    if (r.kind === "task" && r.state !== "queued" && (r.container || (await this.session())?.phase === "running")) {
      try {
        if (r.container) await this.fleet.cleanTask(r.container, r.id);
        else await container.cleanTask(r.id);
      } catch (e) {
        await this.note("run-stop-failed", { run: id, error: message(e) });
      }
    }
    if (r.threadId && (r.container || (await this.session())?.phase === "running")) {
      try {
        if (r.container) await this.fleet.stopThread(r.container, r.threadId);
        else await container.stopThread(r.threadId);
      } catch (e) {
        await this.note("run-stop-failed", { run: id, error: message(e) });
      }
    }
    const fresh = (await this.getRun(id)) ?? r;
    await this.endRun(fresh, "cancelled", { kind: "stopped", message: msg("run_cancelled") });
    return { ok: true, run: (await this.getRun(id)) ?? fresh };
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
    this.ctx.waitUntil(this.dispatchRuns());
  }

  /** 台が止まるときに、その台で動いている run を残さない。main 以外の台に並んでいる続きは、台を起こし直して送るので残す */
  private async failRunsAt(at: string, reason: StopReason) {
    for (const r of await this.activeRuns()) {
      if (placeOf(r) !== at || (r.container && r.state === "queued")) continue;
      const e: RunError = { kind: "stopped", message: { code: STOPPED[reason] } };
      await this.endRun(r, "failed", e);
      // 人が止めたものと時間の歯止めは書かない。起動の失敗と途中で止まったものは、頼んだ人が気づけるよう issue に書く
      if ((reason === "boot-failed" || reason === "lost") && isIssueRun(r)) await this.commentFailure(r, e);
    }
  }

  // ---- run の台（docs/10 の「run の台」）
  //
  // 台帳は、枠を数えて台を起こし、run を starting にする。その先は台が自分の alarm で進める（lib/run-driver.ts）。
  // 台を起こすのは dispatchRuns の1か所だけにし、人が止めるときの片付けと合わせて、1つずつ順に流す

  private turn: Promise<unknown> = Promise.resolve();
  private inTurn(f: () => Promise<void>): Promise<void> {
    const run = this.turn.then(f);
    this.turn = run.catch(() => {});
    return run;
  }
  private dispatchRuns(): Promise<void> {
    return this.inTurn(async () => {
      try {
        if (!(await this.activeRuns()).some((r) => r.container)) return;
        await this.settleUnitRuns();
        await this.startUnits();
      } catch (e) {
        await this.note("run-dispatch-failed", { error: message(e) });
      }
    });
  }

  /** 動いているはずなのに台が無い run と、時間を過ぎた run を片付ける。残すと、その issue の新しい run を断り続ける */
  private async settleUnitRuns() {
    const units = await this.fleet.units();
    const now = Date.now();
    const overdue = (await this.limits()).runMs + OVERDUE_MS;
    for (const r of await this.activeRuns()) {
      if (!r.container) continue;
      let e: RunError | null = null;
      if (r.state === "queued") {
        if (now - r.createdAt >= QUEUE_MS) e = { kind: "timeout", message: msg("run_queue_timeout", { hours: QUEUE_MS / 3_600_000 }) };
      } else if (!(r.container in units)) {
        // 起こす頼みが台に届かなかったもの。まだ何も始めていないので、1回だけ並べ直す
        if (r.startedAt === undefined && (r.startTries ?? 0) < 1) {
          Object.assign(r, { state: "queued", startTries: 1 });
          await this.putRun(r);
        } else e = { kind: "stopped", message: msg("stopped_lost") };
      } else if (now - (r.startedAt ?? r.updatedAt) >= overdue) e = { kind: "timeout", message: msg("run_timeout", { minutes: Math.round((now - (r.startedAt ?? r.updatedAt)) / 60_000) }) };
      if (!e) continue;
      await this.endRun(r, "failed", e);
      if (isIssueRun(r)) await this.commentFailure(r, e);
    }
  }

  /** 枠が空いていれば、待っている run の台を起こす。動いている台の続きは、その台が自分の見回りで始める */
  private async startUnits() {
    const held = await this.holding();
    const max = runContainerLimit(this.env);
    const stopping = new Set<string>();
    for (let left = (await this.activeRuns()).length; left > 0; left--) {
      const units = await this.fleet.units();
      if (Object.keys(units).length >= max) return;
      const r = pickNext(
        await this.activeRuns(),
        Date.now(),
        (await this.limits()).parallelRuns,
        (x) => x.container !== undefined && !(x.container in units) && !stopping.has(x.container) && !(held && usesClaude(x)),
      );
      if (!r?.container) return;
      r.state = "starting";
      if (!(await this.putRun(r))) continue;
      const started = await this.fleet.start(r.container, true);
      const code = started.ok || typeof started.error === "string" ? null : started.error.code;
      // 届いたか分からないときは枠が残る。台帳が台を確かめた後に、settleUnitRuns が決める
      if (started.ok || code === "container_unreachable") continue;
      const now = await this.getRun(r.id);
      if (!now || !isActive(now)) continue;
      if (code === "container_limit" || code === "container_stopping") {
        now.state = "queued";
        await this.putRun(now);
        if (code === "container_limit") return;
        // 止まり終えると unitClosed がもう一度ここを呼ぶ
        stopping.add(r.container);
        continue;
      }
      await this.endRun(now, "failed", { kind: "stopped", message: started.error });
    }
  }

  private async watchUnits() {
    await this.fleet.check(await this.fleet.units(), Date.now());
    await this.dispatchRuns();
  }
  /** alarm の終わりに1回。main が動いている間は、1分ごとの見回りの beat が同じことをする */
  private async watchRuns() {
    if (!(await this.watching())) return;
    try {
      await this.watchUnits();
    } finally {
      await this.armWatch();
    }
  }
  private async watching() {
    const s = await this.session();
    return (!s || s.phase === "stopped") && (await this.activeRuns()).some((r) => r.container);
  }
  private async armWatch() {
    if (!(await this.watching())) return;
    const at = await this.kv.getAlarm();
    if (at === null || at > Date.now() + WATCH_MS) await this.kv.setAlarm(Date.now() + WATCH_MS);
  }

  private async mcpToken(): Promise<string> {
    const box = await this.kv.get<string>("mcpToken");
    if (box) return open(box, this.env.AGENT_CLOUD_SECRET, "t3-mcp");
    const token = await container.issueMcpToken();
    await this.kv.put("mcpToken", await seal(token, this.env.AGENT_CLOUD_SECRET, "t3-mcp"));
    return token;
  }

  // ---- run を進める側（lib/run-driver.ts）に渡す口
  //
  // main は自分の alarm の中で直に呼び、run の台は unitRun を通して呼ぶ。at は呼んだ台の id で、その台の run だけを扱う

  private readonly driver = new RunDriver({
    container,
    token: () => this.mcpToken(),
    dropToken: () => this.kv.delete("mcpToken"),
    ledger: this.runLedger(MAIN_CONTAINER),
    note: (event, data) => this.note(event, data),
  });
  private async runTick(): Promise<boolean> {
    const r = await this.driver.tick();
    if (r.started) this.life.startedRun = true;
    return r.holding;
  }
  private runLedger(at: string): RunLedger {
    const own = async (id: string) => {
      const r = await this.getRun(id);
      return r && isActive(r) && placeOf(r) === at ? r : null;
    };
    return {
      look: () => this.lookRuns(at),
      next: () => this.nextRun(at),
      begin: async (id) => {
        const r = await own(id);
        return r && this.beginRun(r);
      },
      thread: async (id, threadId, model) => {
        const r = await this.getRun(id);
        if (!r || placeOf(r) !== at) return;
        Object.assign(r, { threadId }, model ? { model } : {});
        // 起こしている間に中止された run にも、スレッドを残す
        if (!(await this.putRun(r))) await this.kv.put(`run:${id}`, r);
        await this.linkSession(r);
      },
      started: async (id, sentRunCount, ms) => {
        const r = await own(id);
        const sent = r ?? (await this.getRun(id));
        if (sent?.kind === "follow-up" && sent.threadId && placeOf(sent) === at) await this.dropQuestions(sent.threadId);
        if (!r) return false;
        Object.assign(r, { state: "running", turns: 1, sentRunCount });
        await this.putRun(r);
        await this.note("run-started", { run: r.id, ...(r.kind ? { kind: r.kind } : {}), ...(r.container ? { container: r.container } : {}), ms });
        return true;
      },
      failed: async (id, e) => {
        const r = await own(id);
        if (r) await this.startFailed(r, e);
        return !(await own(id));
      },
      seen: async (id, view, envReports) => {
        if (envReports) await this.ingestEnvReports(envReports, at);
        const r = await own(id);
        return r ? this.seenRun(r, view) : { do: "none" };
      },
      unread: async (id, e) => {
        const r = await own(id);
        return r ? this.unreadRun(r, e) : { do: "none" };
      },
      did: async (id, act, runCount) => {
        const r = await own(id);
        if (r) await this.didRun(r, act, runCount);
      },
      taskSeen: async (id, seen) => {
        const r = await own(id);
        return r?.kind === "task" ? this.taskSeenRun(r, seen) : { do: "none" };
      },
    };
  }

  private async lookRuns(at: string): Promise<{ holding: boolean; running: Run[] }> {
    const now = Date.now();
    const running: Run[] = [];
    let holding = false;
    for (const r of await this.activeRuns()) {
      if (placeOf(r) !== at) continue;
      // main は、順番待ちの run があれば止めない。run の台は、やり直しの間隔を待つ間だけ止めない。ほかの続きは、止まった後でも台帳が起こし直す
      if (!r.container || r.state !== "queued" || (r.waitUntil ?? 0) > now) holding = true;
      if (r.state === "starting" && r.startedAt !== undefined && now - r.updatedAt > 10 * 60_000) await this.resumeStart(r);
      else if (r.state === "running") running.push(r);
    }
    return { holding, running };
  }

  /** やり直しの間隔を待っている run と、同じスレッドの前の run を待っている続きは返さない。返すと alarm がすぐの再予約を続ける */
  private async nextRun(at: string): Promise<Run | null> {
    const held = await this.holding();
    const ready = (r: Run) => !(held && usesClaude(r));
    const active = await this.activeRuns();
    const placed = active.find((r) => r.container === at && r.state === "starting" && r.startedAt === undefined);
    if (placed) return ready(placed) ? placed : null;
    return pickNext(active, Date.now(), (await this.limits()).parallelRuns, (r) => placeOf(r) === at && ready(r));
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

  private async beginRun(r: Run): Promise<{ run: Run; text: string; model: string; task?: TaskLaunch } | null> {
    Object.assign(r, { state: "starting", startedAt: r.startedAt ?? Date.now() });
    await this.putRun(r);
    if (r.kind === "task") return this.beginTask(r);
    try {
      const t = tokenFor(await this.tokens(), r.repo);
      if (!t) throw new GitHubError(msg("github_token_missing", { owner: r.repo.split("/")[0] }));
      const token = await this.unseal(t);
      const text = r.kind === "follow-up" || r.kind === "pr" ? await this.followUpText(r, token) : await this.issueText(r, token);
      // run の model、画面で選んだ既定、DEFAULT_MODEL の順。実際に使ったモデルは、スレッドを起こした後に run に残す
      return { run: r, text, model: modelFor(r.model, await this.kv.get<string>("defaultModel")) };
    } catch (e) {
      if (e instanceof GitHubError) await this.endRun(r, "failed", { kind: "github", message: e.msg });
      else await this.startFailed(r, { log: message(e), shown: textOf(e) });
      return null;
    }
  }
  private async issueText(r: Run, token: string): Promise<string> {
    const issue = await fetchIssue(token, r.repo, r.issue);
    if (issue.state === "closed") throw new GitHubError(msg("run_issue_closed", { issue: r.issue }));
    return buildPrompt(r, issue);
  }
  /** text が無ければ、この時点の PR のまだ対応していない指摘と落ちた CI を読んで頼む */
  private async followUpText(r: Run, token: string): Promise<string> {
    const pull = r.pr ? await fetchPull(token, r.repo, r.pr) : null;
    let text: string;
    if (r.text) text = textPrompt(pull, r.branch, r.text);
    else {
      if (!pull) throw new GitHubError(msg("run_pr_missing"));
      const f = await fetchFeedback(token, r.repo, pull.number, pull.headSha);
      if (!hasFeedback(f)) throw new GitHubError(msg("pr_nothing_to_fix", { pr: pull.number }));
      text = feedbackPrompt(pull, r.branch, f);
    }
    return r.kind === "pr" && pull?.state === "open" && r.head ? text + pushToHead(pull.number, r.branch, r.head) : text;
  }

  /**
   * 決まった命令の run を始める前に、tasks.json の env の名前が repo の環境変数にそろっているかを見る。足りなければ走らせずに needs-env で終える。
   * 足りない名前は画面の「足りない変数」に出す。スレッドが無いので、値を保存しても続きの run は並ばない（呼び手が次の回を頼む）
   */
  private async beginTask(r: Run): Promise<{ run: Run; text: string; model: string; task: TaskLaunch } | null> {
    const spec = r.spec!;
    const e = await this.loadEnv(r.repo);
    const missing = spec.env.filter((n) => !e.vars[n]);
    if (missing.length) {
      r.envNeeded = missing;
      if (await this.envRoom(e)) await this.storeEnv(addNeed(e, missing, null, Date.now()));
      await this.note("env-needed", { repo: e.repo, names: missing, run: r.id });
      await this.endRun(r, "failed", { kind: "needs-env", message: msg("task_needs_env", { names: missing.join(", ") }) });
      return null;
    }
    const env = await this.taskValues(r, e);
    const redact = Object.keys(env);
    if (spec.claude) {
      const key = await this.kv.get<StoredKey>("apiKey");
      Object.assign(env, claudeLaunchEnv(key ? { kind: key.kind ?? "api-key" } : null), { NODE_EXTRA_CA_CERTS: EGRESS_CA });
    }
    const task = { argv: spec.command, cwd: spec.cwd, timeoutSec: spec.timeoutMinutes * 60, env, redact };
    if (new TextEncoder().encode(JSON.stringify(task)).length + 1024 > TASK_LAUNCH_BYTES) {
      await this.endRun(r, "failed", { kind: "internal", message: msg("task_too_large", { kib: TASK_LAUNCH_BYTES / 1024 }) });
      return null;
    }
    return { run: r, text: "", model: "", task };
  }
  /** tasks.json の env の名前の、repo の環境変数の値（平文） */
  private async taskValues(r: Run, e?: RepoEnv): Promise<Record<string, string>> {
    const env = e ?? (await this.loadEnv(r.repo));
    const out: Record<string, string> = {};
    for (const n of r.spec?.env ?? []) if (env.vars[n]) out[n] = await open(env.vars[n].box, this.env.AGENT_CLOUD_SECRET, "repo-env");
    return out;
  }

  /**
   * 決まった命令の run の見回り。終わっていれば終了コードで done か failed にし、出力の末尾を伏せて別の鍵に置く。
   * 台本が止めるはずの時間を過ぎても終わりを読めなければ、止めて timeout にする
   */
  private async taskSeenRun(r: Run, seen: TaskSeen): Promise<TaskAct> {
    const minutes = r.spec?.timeoutMinutes ?? Math.round((await this.limits()).runMs / 60_000);
    if (seen.state === "missing") {
      await this.endRun(r, "failed", { kind: "stopped", message: msg("task_lost") });
      return { do: "none" };
    }
    if (seen.state === "running") {
      // 台本の時計は命令を起こしたときから数える。run の startedAt は repo を開く前と、始めるやり直しの前から数える
      const since = seen.startedAt ?? r.startedAt;
      if (since === undefined || Date.now() - since < minutes * 60_000 + TASK_GRACE_MS) return { do: "none" };
      await this.finishTask(r, seen, "failed", { kind: "timeout", message: msg("task_timeout", { minutes }) }, null);
      return { do: "clean" };
    }
    if (seen.lost) await this.finishTask(r, seen, "failed", { kind: "stopped", message: msg("task_lost") }, null);
    else if (seen.spawnError !== null) {
      const reason = taskOutput({ tail: seen.spawnError.slice(0, 300), bytes: 0 }, Object.values(await this.taskValues(r))).tail;
      await this.finishTask(r, seen, "failed", { kind: "internal", message: msg("task_spawn_failed", { reason }) }, null);
    } else if (seen.timedOut) await this.finishTask(r, seen, "failed", { kind: "timeout", message: msg("task_timeout", { minutes }) }, seen.exitCode);
    else if (seen.exitCode === 0) await this.finishTask(r, seen, "done", undefined, 0);
    else await this.finishTask(r, seen, "failed", { kind: "exit", message: msg("task_exit", { code: seen.exitCode ?? "?" }) }, seen.exitCode);
    return { do: "clean" };
  }
  private async finishTask(r: Run, seen: TaskSeen, state: RunState, error: RunError | undefined, exitCode: number | null) {
    await this.kv.put(outputKey(r.id), taskOutput(seen, Object.values(await this.taskValues(r))));
    r.exitCode = exitCode;
    await this.endRun(r, state, error);
  }

  private async startFailed(r: Run, e: RunFailure) {
    const tries = (r.startTries ?? 0) + 1;
    const again = async () => {
      Object.assign(r, { state: "queued", startTries: tries, waitUntil: Date.now() + 60_000 });
      await this.putRun(r);
      await this.note("run-start-retry", { run: r.id, error: e.log });
    };
    // 決まった命令の run は、切れたものだけを1回やり直す。台本は同じ run を2回走らせない。issue には書かない
    if (r.kind === "task") {
      if (startFailure(e.log, Date.now()).retry && tries < 2) return again();
      return this.endRun(r, "failed", { kind: "internal", message: msg("run_start_failed", { reason: e.shown }) });
    }
    if (r.kind === "follow-up" || r.kind === "pr") {
      if (tries < 2 && (r.kind === "follow-up" || !r.threadId)) return again();
      return this.endRun(r, "failed", { kind: "internal", message: msg("run_follow_up_failed", { reason: e.shown }) });
    }
    // 切れたものだけを1回やり直す。t3 がはっきり断ったもの（モデルの無いプロジェクトなど）は、やり直しても同じなので止める
    const f = startFailure(e.log, Date.now());
    if (f.retry && tries < 2 && !r.threadId) return again();
    await this.endRun(r, "failed", f.error);
    // ラベルや API で頼んだ人が気づけるよう、issue に1回書く
    await this.commentFailure(r, f.error);
  }

  /** 決まった命令の run は issue を持たないので書かない */
  private async commentFailure(r: Run, e: RunError) {
    if (r.kind === "task") return;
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

  /** main の t3 の既定のモデルを、画面で選んだ既定（無ければ DEFAULT_MODEL）にする */
  private async applyT3Defaults() {
    await applyT3Defaults(this.kv, container, modelFor(null, await this.kv.get<string>("defaultModel")), (event, data) => this.note(event, data));
  }

  private async seenRun(r: Run, view: SeenThread): Promise<RunAct> {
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
        step = { do: "done" };
      } else step = nextStep(r, view, now, l, true);
    }
    if (step.do === "done") {
      await this.endRun(r, "done");
      return { do: "none" };
    }
    if (step.do === "fail" && !step.stop) {
      await this.failRun(r, step.error, step.questions);
      return { do: "none" };
    }
    if (step.do === "wait" && step.background !== undefined) r.background = step.background;
    // やり直しは間隔を置いてから送る
    const pause = step.do === "send" && step.kind === "retry" && r.waitUntil === undefined;
    if (pause) r.waitUntil = now + retryDelay(r.retries);
    await this.putRun(r);
    if (step.do === "fail") return { do: "stop", error: step.error, ...(step.questions ? { questions: step.questions } : {}) };
    return step.do === "send" && !pause ? { ...step, key: `${r.id}-${r.turns + r.retries}` } : { do: "none" };
  }

  /** スレッドが読めないままでも、1件の上限の時間で終える */
  private async unreadRun(r: Run, e: RunFailure): Promise<RunAct> {
    await this.note("run-poll-failed", { run: r.id, error: e.log });
    if (r.startedAt === undefined || Date.now() - r.startedAt < (await this.limits()).runMs) return { do: "none" };
    return { do: "stop", error: { kind: "timeout", message: msg("run_timeout_unreadable", { reason: e.shown }) }, quiet: true };
  }

  private async didRun(r: Run, act: RunAct, runCount: number) {
    if (act.do === "stop") return act.quiet ? this.endRun(r, "failed", act.error) : this.failRun(r, act.error, act.questions);
    if (act.do !== "send") return;
    delete r.waitUntil;
    if (act.kind === "answer") Object.assign(r, { answered: r.answered + 1, turns: r.turns + 1, sentRunCount: runCount });
    else if (act.kind === "nudge") Object.assign(r, { nudged: r.nudged + 1, turns: r.turns + 1, sentRunCount: runCount + 1 });
    else Object.assign(r, { retries: r.retries + 1, sentRunCount: runCount + 1 });
    await this.note("run-sent", { run: r.id, kind: act.kind });
    await this.putRun(r);
  }

  private async failRun(r: Run, error: RunError, questions?: Asked[]) {
    const now = Date.now();
    if (questions) r.questions = questions;
    await this.endRun(r, "failed", error);
    const changedAt = (await this.kv.get<number>("claudeChangedAt")) ?? 0;
    if (error.kind === "limit" && (r.startedAt ?? r.createdAt) >= changedAt) {
      await this.kv.put("claudeHold", { until: holdUntil(error.resetAt, now), message: error.message } satisfies ClaudeHold);
      // 同じ鍵で続けても同じ上限に当たるので、まだ頼みを送っていない run も同じ理由で終える。Claude を使わない決まった命令の run は残す
      const waiting = (x: Run) => usesClaude(x) && (x.state === "queued" || (x.state === "starting" && x.startedAt === undefined));
      for (const q of (await this.activeRuns()).filter(waiting)) await this.endRun(q, "failed", { ...error, message: msg("claude_limit_previous", { reason: error.message }) });
    }
    // 人が t3 の画面で止めたもの（stopped）のほかは、issue に1回書く。利用上限と認証の失敗も、頼んだ人が気づけるように書く
    if ((isIssueRun(r) || r.expectPr) && error.kind !== "stopped") await this.commentFailure(r, error);
  }

  // ---- 履歴
  //
  // 1件は t3 のスレッド。会話の中身は t3 が持ち（写しは R2）、ここには一覧の控えだけを sess:<threadId> の1件1キーで置く。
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
    // 止まった台の一覧は、次に起きるまで届かない。動いているままの表示を残さない。台が動いていれば、次の見回りが t3 の状態に直す
    const cut = r.container !== undefined && (r.state === "failed" || r.state === "cancelled") && (!prev || stateOf({ ...prev, pr: null, error: null }) === "running");
    const next: HistoryEntry = {
      threadId: r.threadId,
      title: prev?.title || `#${r.issue} ${r.title}`.slice(0, 200),
      repo: prev?.repo ?? r.repo,
      branch: prev?.branch ?? r.branch,
      worktreePath: prev?.worktreePath ?? r.worktreePath ?? null,
      threadPath: prev?.threadPath ?? r.threadPath ?? null,
      status: cut ? "failed" : prev?.status ?? "running",
      createdAt: prev?.createdAt ?? now,
      updatedAt: Math.max(prev?.updatedAt ?? 0, r.updatedAt),
      pr: r.prNumber && r.prUrl && (!prev?.pr || prev.pr.number <= r.prNumber) ? { number: r.prNumber, url: r.prUrl, state: prev?.pr?.number === r.prNumber ? prev.pr.state : "open" } : prev?.pr ?? null,
      runId: prev?.runId ?? (origin ? r.id : null),
      issue: prev?.issue ?? ((r.kind ?? "issue") === "issue" ? r.issue : null),
      source: prev?.runId ? prev.source : origin ? "api" : prev?.source ?? "ui",
      error: r.state === "failed" ? r.error?.message ?? null : r.state === "done" ? null : prev?.error ?? null,
      ...(prev?.worktreeRemoved ? { worktreeRemoved: true } : {}),
      ...(prev?.prCheckedAt ? { prCheckedAt: prev.prCheckedAt } : {}),
      ...((prev ? prev.container : r.container) ? { container: prev ? prev.container : r.container } : {}),
    };
    if (changed(prev, next)) await this.putSession(next);
  }

  /** 前の見回りで t3 の一覧を控えに写せたか。写せていなければ、動いていない worktree を片付けない */
  private listed = false;
  /** t3 のスレッドの一覧を控えに写す。変わったものだけ書く。失敗しても投げない */
  private async syncSessions() {
    this.listed = false;
    try {
      const token = await this.mcpToken();
      const call: T3Call = (tool, args) => container.mcpTool(token, tool, args);
      const list = await listThreads(call);
      const read = await this.ingestSessions(MAIN_CONTAINER, list);
      if (read.length) await this.ingestSessions(MAIN_CONTAINER, { ...list, threads: list.threads.filter((t) => read.includes(t.threadId)) }, await readThreads(call, read));
      this.listed = true;
    } catch (e) {
      if (e instanceof McpAuthError) await this.kv.delete("mcpToken");
      await this.note("history-sync-failed", { error: message(e) });
    }
  }

  /** 1台の一覧を控えに写す。読んだ結果を写すときは、その会話の行だけを読む */
  private async ingestSessions(id: string, given: T3List, details?: Record<string, T3Thread>): Promise<string[]> {
    const list = details ? { ...given, threads: given.threads.slice(0, SYNC_READS) } : given;
    const rows = details ? [...(await this.kv.get<HistoryEntry>(list.threads.map((t) => `sess:${t.threadId}`))).values()] : await this.sessionList();
    const prev = new Map(rows.map((x) => [x.threadId, x]));
    // runs は新しい順なので、同じスレッドでは一番古い run（issue の run）が残る
    const byThread = list.threads.some((t) => !prev.has(t.threadId)) ? new Map((await this.listRuns({ limit: KEEP_RUNS })).flatMap((r) => (r.threadId ? [[r.threadId, r] as const] : []))) : new Map<string, Run>();
    const r = ingest({ list: { ...list, container: id }, details, prev, now: Date.now(), max: SYNC_READS, runOf: (t) => byThread.get(t) });
    for (const s of r.put) await this.putSession(s);
    return r.read;
  }

  /** PR が終わった会話と、長く動いていない会話の worktree を、1回の見回りで合わせて3つまで片付ける。消さなかった理由は控えに残し、毎回は試さない */
  private async pruneWorktrees() {
    try {
      const busy = new Set((await this.activeRuns()).flatMap((r) => (r.threadId ? [r.threadId] : [])));
      const list = await this.sessionList();
      const todo = list.filter((x) => prunable(x, busy)).slice(0, PRUNE_PER_TICK);
      for (const x of todo) {
        const r = await container.pruneWorktree(x.worktreePath!);
        await this.putSession(r.removed || r.reason === "missing" ? { ...x, worktreeRemoved: true } : { ...x, worktreeKept: r.reason ?? "unknown", worktreeIdle: { at: Date.now(), reason: r.reason ?? "unknown" } });
        if (r.removed) await this.note("worktree-pruned", { thread: x.threadId, pr: x.pr?.number });
      }
      if (!this.listed) return;
      const tried = new Set(todo.map((x) => x.worktreePath));
      const idle = idleWorktrees(list, busy, Date.now()).filter((x) => !tried.has(x.worktreePath)).slice(0, PRUNE_PER_TICK - todo.length);
      for (const x of idle) await this.pruneIdle(x, list.filter((y) => y.worktreePath === x.worktreePath && inMain(y) && !y.gone), busy);
    } catch (e) {
      await this.note("worktree-prune-failed", { error: message(e) });
    }
  }

  /** 失敗しても、次に試すのは IDLE_WORKTREE_MS の後にする。失敗し続ける1件が、毎回の見回りの枠を使わないようにするため */
  private async pruneIdle(x: HistoryEntry, users: HistoryEntry[], busy: Set<string>) {
    const r = await this.tryPruneIdle(x, users, busy).catch((e) => ({ removed: false, reason: message(e) }));
    if (!r) return;
    await this.putSession(r.removed || r.reason === "missing" ? { ...x, worktreeRemoved: true } : { ...x, worktreeIdle: { at: Date.now(), reason: r.reason ?? "unknown" } });
    if (r.removed) await this.note("worktree-pruned", { thread: x.threadId, idleDays: Math.floor((Date.now() - idleSince(x)) / 86_400_000) });
  }
  /** 控えは古いことがある（まだ詳しく読んでいない会話など）ので、消す直前に、同じ worktree を使う会話を t3 で読み直す。動いていたら null */
  private async tryPruneIdle(x: HistoryEntry, users: HistoryEntry[], busy: Set<string>): Promise<{ removed: boolean; reason?: string } | null> {
    const seen: HistoryEntry[] = [];
    for (const y of users) {
      const head = await this.withMcp((t) => container.readHead(t, y.threadId));
      if (Array.isArray(head.pendingBackgroundTasks) && head.pendingBackgroundTasks.length) return null;
      seen.push(sessionOf({ ...head, threadId: y.threadId }, () => null, y, Date.now()));
    }
    if (!idleWorktrees(seen, busy, Date.now()).some((y) => y.threadId === x.threadId && y.worktreePath === x.worktreePath)) return null;
    return container.pruneWorktree(x.worktreePath!);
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
  async openSession(threadId: string): Promise<{ ok: true; path: string | null; phase: Phase; unit?: true } | { ok: false; error: Text }> {
    const x = await this.kv.get<HistoryEntry>(`sess:${threadId}`);
    if (!x) return { ok: false, error: msg("session_not_found") };
    const refused = refuseOpen(x);
    if (refused) return { ok: false, error: refused };
    if (x.container && x.container !== MAIN_CONTAINER) {
      const opened = await this.openUnit(x.container);
      if (!opened.ok) return opened;
      return { ok: true, path: x.threadPath, phase: (await this.unit(x.container).unitView()).phase, unit: true };
    }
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
}

export type WorkspaceStatus = Awaited<ReturnType<WorkspaceObject["status"]>>;
export const Workspace = defineDurableObject({ name: "workspace", class: WorkspaceObject });
export default Workspace;
/** 作業場所は1つだけ */
export const workspace = () => Workspace.get("main");
/** main 以外の台。Worker からは、中継（lib/relay.ts）だけが呼ぶ */
export const unitWorkspace = (id: string): UnitApi => Workspace.get(unitName(id));
