// main 以外の台（同じ Workspace のクラスの、container:<id> という名前の Durable Object）と、台帳との呼び合い（#32、docs/10-containers.md）。
// 台帳から台へ（UnitApi）の中で台は台帳を呼ばず、台から台帳へ（LedgerApi）は台の alarm の中からだけ呼ぶ。呼び合いを輪にせず、互いに待たないため。
// 台のコンテナを触るのは台だけにする。台帳が値を置くときに、止めた台のコンテナを起こさないため。
// つなぎは対象の会話を起こすところだけを、画面から repo を開く仕事は clone を、台が進める（#63、#97）。
// 台は、台帳から仕事があると知らされたとき（unitLinkReady）だけ台帳に聞く。run だけの台の見回りに呼び出しを足さない。
// run は、その台に割り当てた分だけを台が進める（lib/run-driver.ts）。記録と判断は台帳が持ち、止まったときに失敗にするのも台帳である（#50）
// 履歴は、台が自分の t3 の一覧を台帳へ送り、台帳がその台の行として控える（#42）
import type { Container } from "./container";
import { open, seal } from "./crypto";
import { isUnitId, unitName, type UnitState } from "./fleet";
import { listThreads, readThreads, type T3Call, type T3List, type T3Thread } from "./history";
import { parseStarts, threadPathOf, type LinkDone, type LinkWork, type UnitThreadView } from "./links";
import { applyT3Defaults, Lifecycle, type Env, type Ledger, type LedgerKey, type Result, type Session, type Unit } from "./lifecycle";
import { readLimits, type Limits, type StopReason } from "./limits";
import { msg, textOf, type Text } from "./messages";
import { message } from "./redact";
import type { RepoDone, RepoWork } from "./repo-job";
import { remoteRunLedger, RunDriver, t3Unauthorized, type RunLedger } from "./run-driver";
import { isT3Providers } from "./t3-settings";

const MAIN = "main";
export const LEDGER_KEYS: readonly LedgerKey[] = ["apiKey", "githubRev", "mcpRev", "envRev", "claudeConfig", "t3Providers"];

/** 台帳が台に置かせる値。トークンは目印だけで、値は入らない（lib/egress.ts） */
export type Payload =
  | { what: "github"; github: Parameters<Container["applyGitHub"]>[0] }
  | { what: "mcp"; names: string[]; /** 設定の台に置く、設定のチャットの MCP（docs/11） */ settings?: true }
  | { what: "env"; repos: { repo: string; vars: Record<string, string> }[]; clear: boolean; strict: boolean };
export type Pushed = Payload["what"];

export type LedgerApi = {
  unitRead(id: string, key: LedgerKey): Promise<unknown>;
  unitPayload(id: string, what: Pushed): Promise<Payload>;
  unitBeat(id: string, session: string): Promise<{ stop: StopReason | null; limits: Limits; used: number }>;
  unitReady(id: string, session: string, environment: string | null): Promise<string | null>;
  unitClosed(id: string, session: string, ranMs: number, reason: StopReason): Promise<void>;
  unitNote(id: string, event: string, data?: Record<string, unknown>): Promise<void>;
  unitModel(): Promise<string>;
  unitSessions(id: string, session: string, batch: { list: T3List; details?: Record<string, T3Thread> }): Promise<{ read: string[] }>;
  unitRunFiles(id: string): Promise<Record<string, string>>;
  unitEnvReports(id: string, session: string, raw: unknown): Promise<void>;
  /** RunLedger の1つを、この台の run に対して呼ぶ */
  unitRun(id: string, session: string, op: string, args: unknown[]): Promise<unknown>;
  /** この台で起こす対象の会話（#63）か、画面から開く repo（#97）。まだ始められなければ null */
  unitLinkWork(id: string, session: string): Promise<LinkWork | RepoWork | null>;
  unitLinkDone(id: string, session: string, link: string, done: LinkDone): Promise<void>;
  unitRepoDone(id: string, session: string, done: RepoDone): Promise<void>;
};
export type UnitStart = { id: string; session: string; apiOnly: boolean; limits: Limits; used: number };
export type Applied = { ok: true; applied: boolean } | { ok: false; error: string; stopped: boolean };
export type UnitApi = {
  unitStart(a: UnitStart): Promise<Result>;
  unitStop(reason: StopReason): Promise<{ ok: boolean }>;
  unitCheck(): Promise<UnitState>;
  unitApply(p: Payload): Promise<Applied>;
  unitWake(): Promise<void>;
  unitStopThread(threadId: string): Promise<void>;
  /** 決まった命令の run の命令を止める（中止） */
  unitCleanTask(run: string): Promise<void>;
  unitAccess(): Promise<{ bearer: string } | null>;
  unitSuspect(): Promise<void>;
  unitOpen(): Promise<void>;
  unitView(): Promise<UnitView>;
  /** 起こす対象の会話か、開く repo があると知らせる。台は次の alarm で台帳に聞く（#63、#97） */
  unitLinkReady(): Promise<void>;
  /** 動いていて、会話がまだ1つも無いか（#97） */
  unitUnused(): Promise<boolean>;
  /** 対象の会話の最初の文と、戻しても残るもの。台が動いていなければ null */
  unitThreadView(threadId: string, base: string | null, branch: string): Promise<UnitThreadView | null>;
};
export type UnitView = { phase: Session["phase"]; error: Text | null };

/** 名前（ctx.id.name）は alarm の中で読めないことがある。名前は、読めたときに食い違いを断るのにだけ使い、役は container のキーで決める */
export type Role = { kind: "main" } | { kind: "unit"; id: string } | { kind: "fresh"; id: string } | { kind: "refuse"; name: string | undefined; key: string | undefined };
export function roleOf(name: string | undefined, key: string | undefined): Role {
  if (key !== undefined) return isUnitId(key) && (name === undefined || name === unitName(key)) ? { kind: "unit", id: key } : { kind: "refuse", name, key };
  if (name === undefined || name === MAIN) return { kind: "main" };
  const id = name.startsWith("container:") ? name.slice("container:".length) : "";
  return isUnitId(id) ? { kind: "fresh", id } : { kind: "refuse", name, key };
}

type Unsettled = { session: string; ranMs: number };
const LINK_PENDING = "linkPending";
const none = async () => {};

export class Box {
  readonly life: Lifecycle;
  private readonly runLedger: RunLedger;
  private readonly runs: RunDriver;
  private limits: Limits;
  private used = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    readonly id: string,
    private readonly container: Container,
    private readonly ledger: LedgerApi,
  ) {
    this.limits = readLimits(env);
    this.runLedger = remoteRunLedger(async (op, args) => ledger.unitRun(id, (await this.life.session())!.id, op, args));
    this.runs = new RunDriver({ container, token: () => this.t3Token(), dropToken: () => this.dropT3Token(), ledger: this.runLedger, note: (event, data) => this.note(event, data) });
    this.life = new Lifecycle(ctx, env, container, this.asLedger(), this.asUnit());
  }

  private note(event: string, data?: Record<string, unknown>) {
    return this.ledger.unitNote(this.id, event, data).catch((e) => console.error(`unit ${this.id} note ${event}: ${message(e)}`));
  }

  /** コンテナの中の置き場は種類ごとに1つなので、1つずつ順に置く */
  private put(p: Payload): Promise<void> {
    const run = this.queue.then(async () => {
      if (p.what === "github") await this.container.applyGitHub(p.github);
      else if (p.what === "mcp") await this.container.applyMcp(p.names, p.settings === true);
      else {
        if (p.clear) await this.container.clearRepoEnv();
        for (const r of p.repos) await this.container.putRepoEnv(r.repo, r.vars);
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }
  private async fetchAndPut(what: Pushed) {
    await this.put(await this.ledger.unitPayload(this.id, what));
  }

  private async t3Token(): Promise<string> {
    const box = await this.ctx.storage.get<string>("mcpToken");
    if (box) return open(box, this.env.AGENT_CLOUD_SECRET, "t3-mcp");
    const token = await this.container.issueMcpToken();
    await this.ctx.storage.put("mcpToken", await seal(token, this.env.AGENT_CLOUD_SECRET, "t3-mcp"));
    return token;
  }
  private dropT3Token() {
    return this.ctx.storage.delete("mcpToken");
  }
  private async t3(): Promise<T3Call> {
    const token = await this.t3Token();
    return (tool, args) => this.container.mcpTool(token, tool, args);
  }

  /** 一覧を読めないまま送ると、台帳がこの台の行を全部消えた扱いにする。投げると、止める前の見回りで保存の失敗に数えられる */
  private async syncSessions() {
    const s = await this.life.session();
    if (!s) return;
    try {
      let call = await this.t3();
      const list = await listThreads(call).catch(async (e) => {
        if (!t3Unauthorized(e)) throw e;
        await this.dropT3Token();
        call = await this.t3();
        return listThreads(call);
      });
      const { read } = await this.ledger.unitSessions(this.id, s.id, { list });
      if (!read.length) return;
      const details = await readThreads(call, read);
      await this.ledger.unitSessions(this.id, s.id, { list: { ...list, threads: list.threads.filter((t) => read.includes(t.threadId)) }, details });
    } catch (e) {
      await this.note("history-sync-failed", { error: message(e) });
    }
  }

  /** 会話の台（人が起こした台）にだけ、main の Codex と Antigravity の有効の値を渡す。run の台は Claude Code だけを使う（#63） */
  private async providers() {
    if ((await this.life.session())?.apiOnly !== false) return undefined;
    const v = await this.ledger.unitRead(this.id, "t3Providers").catch(() => undefined);
    return isT3Providers(v) ? v : undefined;
  }

  /**
   * 台帳に知らされたときだけ仕事を聞き、repo を開く。つなぎの仕事なら会話も起こす。
   * 知らせは台帳が結果を受けてから消す。画面から開くときは main が止まっていることがあり、知らせ直す見回りが無い
   */
  private async linkTick(): Promise<boolean> {
    if ((await this.ctx.storage.get<boolean>(LINK_PENDING)) !== true) return false;
    const s = await this.life.session();
    if (!s) return false;
    const w = await this.ledger.unitLinkWork(this.id, s.id);
    if (w && "open" in w) await this.ledger.unitRepoDone(this.id, s.id, await this.openRepo(w.open));
    else if (w) await this.startLinked(s.id, w);
    await this.ctx.storage.delete(LINK_PENDING);
    return w !== null;
  }
  private async openRepo(repo: string): Promise<RepoDone> {
    const t0 = Date.now();
    try {
      const { cloned, added } = await this.container.openRepo(repo);
      return { cloned, added, ms: Date.now() - t0 };
    } catch (e) {
      return { error: textOf(e) };
    }
  }
  private async startLinked(session: string, w: LinkWork) {
    let done: LinkDone;
    try {
      let threadId = w.retry ? await this.findLaunched(w) : null;
      if (!threadId) {
        const repo = await this.container.openRepo(w.repo);
        threadId = (await this.container.startThread({ path: repo.path, base: `origin/${w.base}`, branch: w.branch, title: w.title, model: w.model, message: w.message, key: w.link })).threadId;
      }
      const at = threadId;
      const path = await this.container.readHead(await this.t3Token(), at).then(threadPathOf, () => null);
      done = { threadId: at, path };
    } catch (e) {
      done = { error: message(e) };
    }
    await this.ledger.unitLinkDone(this.id, session, w.link, done);
  }
  /** 前の試みが途中で切れていたら、そのスレッドを使う。題は元の会話と同じなので、控えが決めたブランチの名前で見分ける */
  private async findLaunched(w: LinkWork): Promise<string | null> {
    const token = await this.t3Token();
    const found = (await this.container.mcpTool(token, "t3_thread_list", { allProjects: true, titleContains: w.title, limit: 30 })) as { threads?: { threadId: string }[] };
    for (const x of found.threads ?? []) if ((await this.container.readHead(token, x.threadId)).branch === w.branch) return x.threadId;
    return null;
  }

  private asLedger(): Ledger {
    return {
      note: (event, data) => this.note(event, data),
      limits: async () => this.limits,
      rewriteRunFiles: async () => {
        const files = await this.ledger.unitRunFiles(this.id);
        if (Object.keys(files).length) await this.container.writeRunFiles(files);
      },
      applyGitHub: () => this.fetchAndPut("github"),
      githubChanged: async () => {
        try {
          await this.fetchAndPut("github");
        } catch (e) {
          await this.note("github-apply-failed", { error: message(e) });
          await this.life.stop("key-changed");
        }
      },
      applyMcp: () => this.fetchAndPut("mcp").catch((e) => this.note("mcp-apply-failed", { error: message(e) })),
      writeAllEnv: () => this.fetchAndPut("env").catch((e) => this.note("env-write-failed", { error: message(e) })),
      ingestEnvReports: async (raw) => {
        if (Array.isArray(raw) && raw.length) await this.ledger.unitEnvReports(this.id, (await this.life.session())!.id, raw);
      },
      applyT3Defaults: async () => applyT3Defaults(this.ctx.storage, this.container, await this.ledger.unitModel(), (event, data) => this.note(event, data), await this.providers()),
      writeLinks: none,
      writeClues: none,
      // No project の会話から repo を始める頼みは、入口（main）でだけ受ける（#71）。古いイメージの台や、道具を通らずに置かれた頼みを黙って捨てない
      ingestStarts: async (raw) => {
        const starts = parseStarts(raw).map((s) => ({ repo: s.repo, thread: s.thread }));
        if (starts.length) await this.note("link-refused", { error: "not the entrance", starts });
      },
      linkTick: () => this.linkTick(),
      activeLinks: async () => [],
      failLink: none,
      dropLostTargets: none,
      runTick: async () => {
        const r = await this.runs.tick();
        if (r.started) this.life.startedRun = true;
        return r.holding;
      },
      canStartRun: async () => (await this.ctx.storage.get<boolean>(LINK_PENDING)) === true || (await this.runLedger.next()) !== null,
      failActiveRuns: none,
      syncSessions: () => this.syncSessions(),
      pruneWorktrees: none,
    };
  }

  private asUnit(): Unit {
    return {
      id: this.id,
      read: async <T>(key: LedgerKey) => (await this.ledger.unitRead(this.id, key)) as T | undefined,
      used: async () => this.used,
      beat: async (s) => {
        const r = await this.ledger.unitBeat(this.id, s.id);
        this.limits = r.limits;
        this.used = r.used;
        return r.stop;
      },
      ready: async (s, environment) => {
        const other = await this.ledger.unitReady(this.id, s.id, environment);
        if (!other) return null;
        await this.ctx.storage.put("lastError", msg("environment_conflict", { other }));
        return "env-conflict";
      },
      closed: async (s, ranMs, reason) => {
        try {
          await this.ledger.unitClosed(this.id, s.id, ranMs, reason);
          await this.ctx.storage.delete("unsettled");
        } catch (e) {
          console.error(`unit ${this.id} closed: ${message(e)}`);
          await this.ctx.storage.put("unsettled", { session: s.id, ranMs } satisfies Unsettled);
        }
      },
      // この段では main 以外の台に画面の中継が届かず、止めた後にすれ違いでコンテナが起きることが無い。
      // 止め終えた台に alarm を残すと、前の版のコードがその alarm で main のコンテナを扱うため、予約しない（docs/10）
      strayCheck: false,
    };
  }

  /** 前の起動が止まり終えていなければ断る。ok を返すと、台帳は起きない台の枠を取り続ける（#50） */
  async start(a: UnitStart): Promise<Result> {
    const s = await this.life.session();
    if (s && s.phase !== "stopped" && s.id !== a.session) {
      await this.check();
      return { ok: false, error: msg("container_stopping") };
    }
    this.limits = a.limits;
    this.used = a.used;
    return this.life.start(a.apiOnly, a.session);
  }

  stop(reason: StopReason) {
    return this.life.stop(reason);
  }

  async check(): Promise<UnitState> {
    const s: Session | undefined = await this.life.session();
    if (!s) return { phase: "none", session: null, unsettled: null };
    if (s.phase !== "stopped" && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
    const unsettled = await this.ctx.storage.get<Unsettled>("unsettled");
    return { phase: s.phase, session: s.id, unsettled: unsettled ? { ...unsettled, reason: s.reason } : null };
  }

  async wake() {
    if ((await this.life.session())?.phase === "running") await this.ctx.storage.setAlarm(Date.now());
  }
  /**
   * 中継が台のコンテナへ送る前に呼ぶ。中継が届く間はコンテナが inactivityTimeoutMs で止まらないので、
   * alarm が落ちていれば予約し直す（docs/10 の「落ちたとき」）。中継は毎秒のように来るので、見るのは30秒に1回まで
   */
  private aliveAt = 0;
  async access(): Promise<{ bearer: string } | null> {
    const a = await this.life.access();
    if (a && Date.now() - this.aliveAt >= 30_000) {
      this.aliveAt = Date.now();
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
    }
    return a;
  }
  suspect() {
    return this.life.suspect();
  }
  /** 人が開いた台は、main と同じ止めるまでの時間（limits.idleMs）で止める */
  async open() {
    const s = await this.life.session();
    if (s?.apiOnly && (s.phase === "starting" || s.phase === "running")) await this.life.patch({ apiOnly: false });
  }
  async view(): Promise<UnitView> {
    const [s, error] = await Promise.all([this.life.session(), this.ctx.storage.get<Text>("lastError")]);
    return { phase: s?.phase ?? "stopped", error: error ?? null };
  }

  async linkReady() {
    await this.ctx.storage.put(LINK_PENDING, true);
    if ((await this.life.session())?.phase === "running") await this.ctx.storage.setAlarm(Date.now());
  }
  async unused(): Promise<boolean> {
    if ((await this.life.session())?.phase !== "running" || !(await this.container.running())) return false;
    return !(await listThreads(await this.t3())).threads.length;
  }
  async threadView(threadId: string, base: string | null, branch: string): Promise<UnitThreadView | null> {
    if ((await this.life.session())?.phase !== "running" || !(await this.container.running())) return null;
    const token = await this.t3Token();
    const [first, head] = await Promise.all([this.container.firstMessage(token, threadId), this.container.readHead(token, threadId)]);
    const at = head.branch ?? branch;
    const left = !head.worktreePath ? { kept: false, changes: false } : base ? await this.container.worktreeLeft(head.worktreePath, at, base).catch(() => null) : null;
    return { first, turns: head.runCount ?? 0, branch: at, left };
  }

  /** 止めた台のコンテナを起こさないよう、動いているときだけ触る */
  async stopThread(threadId: string) {
    if ((await this.life.session())?.phase === "running" && (await this.container.running())) await this.container.stopThread(threadId);
  }
  async cleanTask(run: string) {
    if ((await this.life.session())?.phase === "running" && (await this.container.running())) await this.container.cleanTask(run);
  }

  /** 起動の途中の台には置かない。起動の終わりに rev を比べて置き直す（lib/lifecycle.ts の boot） */
  async apply(p: Payload): Promise<Applied> {
    if ((await this.life.session())?.phase !== "running") return { ok: true, applied: false };
    try {
      await this.put(p);
      return { ok: true, applied: true };
    } catch (e) {
      const stop = p.what === "github" || (p.what === "env" && p.strict);
      if (stop) await this.life.stop("key-changed");
      return { ok: false, error: message(e), stopped: stop };
    }
  }
}

export class UnitHost {
  private roleP: Promise<Role> | undefined;
  private boxRef: Box | undefined;
  constructor(
    private readonly kv: Pick<DurableObjectStorage, "get" | "put">,
    private readonly name: string | undefined,
    private readonly make: (id: string) => Box,
  ) {}

  role(): Promise<Role> {
    return (this.roleP ??= this.kv.get<string>("container").then((key) => roleOf(this.name, key)));
  }
  async ledgerOnly() {
    const role = await this.role();
    if (role.kind !== "main") throw new Error(`not the ledger: ${JSON.stringify(role)}`);
  }
  private box(id: string) {
    return (this.boxRef ??= this.make(id));
  }
  private async unit(): Promise<Box | null> {
    const role = await this.role();
    if (role.kind === "fresh") return null;
    if (role.kind !== "unit") throw new Error(`not a unit: ${JSON.stringify(role)}`);
    return this.box(role.id);
  }

  async alarm(main: () => Promise<void>) {
    const role = await this.role();
    if (role.kind === "main") return main();
    if (role.kind === "unit") return this.box(role.id).life.alarm();
    console.error(`alarm ignored: ${JSON.stringify(role)}`);
  }

  /** container は alarm より先に書く。alarm の中で名前が読めず、キーも無いと main とみなすため */
  async start(a: UnitStart): Promise<Result> {
    const role = await this.role();
    if (role.kind === "fresh" && role.id === a.id) {
      await this.kv.put("container", a.id);
      this.roleP = Promise.resolve({ kind: "unit", id: a.id });
    } else if (role.kind !== "unit" || role.id !== a.id) throw new Error(`not the unit ${a.id}: ${JSON.stringify(role)}`);
    return this.box(a.id).start(a);
  }
  async stop(reason: StopReason): Promise<{ ok: boolean }> {
    return (await this.unit())?.stop(reason) ?? { ok: false };
  }
  async check(): Promise<UnitState> {
    return (await this.unit())?.check() ?? { phase: "none", session: null, unsettled: null };
  }
  async apply(p: Payload): Promise<Applied> {
    return (await this.unit())?.apply(p) ?? { ok: true, applied: false };
  }
  async wake(): Promise<void> {
    await (await this.unit())?.wake();
  }
  async stopThread(threadId: string): Promise<void> {
    await (await this.unit())?.stopThread(threadId);
  }
  async cleanTask(run: string): Promise<void> {
    await (await this.unit())?.cleanTask(run);
  }
  async access(): Promise<{ bearer: string } | null> {
    return (await this.unit())?.access() ?? null;
  }
  async suspect(): Promise<void> {
    await (await this.unit())?.suspect();
  }
  async open(): Promise<void> {
    await (await this.unit())?.open();
  }
  async linkReady(): Promise<void> {
    await (await this.unit())?.linkReady();
  }
  async unused(): Promise<boolean> {
    return (await this.unit())?.unused() ?? false;
  }
  async threadView(threadId: string, base: string | null, branch: string): Promise<UnitThreadView | null> {
    return (await this.unit())?.threadView(threadId, base, branch) ?? null;
  }
  async view(): Promise<UnitView> {
    return (await this.unit())?.view() ?? { phase: "stopped", error: null };
  }
}
