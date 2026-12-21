// コンテナ1台の起動、見回り、停止。起こす・止める・保存する判断と、使用時間の記録は全部ここに集める。
//
//   stopped → starting → running → stopping → stopped
//
// 費用の歯止め（数は lib/limits.ts と lib/settings.ts）
//   - 同時に動かす台の数と今月の時間は、起こす前に台帳が数える（lib/fleet.ts の admit）。台を起こすのは台帳だけ
//   - 今月の時間が上限なら start() が断る。動いている途中で届いたら止める
//   - alarm は running の間だけ1分ごとに続く。ターンが動いているか、前の見回りの後にターンが動いた記録があると確かめられたときだけ
//     期限が延びる。確かめられなければ延びないので、最後に確かめたターンから IDLE_MINUTES で止まる。どの場合も MAX_SESSION_HOURS で止まる
//   - 失敗のやり直しは、保存が3回、停止が5回まで
//   - 止める指示は、起動の途中でも止めている途中でも受け、忘れない（#48、docs/10-containers.md の「止める指示」）
//   - API の run（lib/runs.ts）が動いている間は、ターンが動いているのと同じに扱う。run だけが起こしたコンテナは、
//     run が全部終わってターンも無ければ3分で止める。run のための alarm は足さず、同じ1分ごとの alarm で進める
import { Backups, type Backup } from "./backup";
import { checkpointDue } from "./checkpoint";
import { applyClaudeConfig, saveClaudeConfig, type ClaudeConfig } from "./claude-config";
import { CLAUDE_PURPOSE, type StoredKey } from "./claude-auth";
import type { Container, MAIN_CONTAINER } from "./container";
import { open, seal } from "./crypto";
import { monthOf, stopReason, turnSeenAt, usedMs, type Limits, type StopReason, type Usage } from "./limits";
import { actionable, CLUES_MS, defersSave, type StoredLink } from "./links";
import type { T3Providers } from "./t3-settings";
import { copyMoved, type CopyState } from "./transcript";
import { AppError, msg, textOf, type Text } from "./messages";
import { message } from "./redact";

export type Env = { AGENT_CLOUD_SECRET: string; STORAGE: R2Bucket } & Record<string, unknown>;
export type Phase = "stopped" | "starting" | "running" | "stopping";
export type Session = {
  id: string;
  phase: Phase;
  startedAt: number;
  /** 最後にターンが動いた時刻。見回りで動いているのを見た時刻か、t3 の記録の一番新しいターンの時刻（#72）。始めは起動し終えた時刻 */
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
  /** この起動で台帳に控えた T3 Code の environmentId。読めなかった起動は見回りで読み直す（#44） */
  environment?: string;
  /** 古いイメージの main で、保存のたびに記録しないため */
  claudeConfigFailed?: boolean;
};
/** repo を開く仕事。alarm が順に進める。一度に1つだけ */
export type RepoJob = { name: string; state: "queued" | "opening" | "ready" | "failed"; at: number; tries: number; path?: string; error?: Text };
/** 断るときは、言語を決めない文（lib/messages.ts の Msg）を返す。文にするのは routes */
export type Result = { ok: true } | { ok: false; error: Text };
type Bearer = { box: string; issuedAt: number };

/** 起動、見回り、停止が、導入全体で1つだけ持つもの（durable-objects/workspace.ts）に頼むこと */
export type Ledger = {
  note(event: string, data?: Record<string, unknown>): Promise<void>;
  limits(): Promise<Limits>;
  rewriteRunFiles(): Promise<void>;
  applyGitHub(): Promise<void>;
  githubChanged(): Promise<void>;
  applyMcp(): Promise<void>;
  writeAllEnv(): Promise<void>;
  ingestEnvReports(raw: unknown): Promise<void>;
  applyT3Defaults(): Promise<void>;
  writeLinks(): Promise<void>;
  writeClues(): Promise<void>;
  ingestStarts(raw: unknown): Promise<void>;
  linkTick(): Promise<boolean>;
  activeLinks(): Promise<StoredLink[]>;
  failLink(id: string, error: Text): Promise<void>;
  dropLostTargets(savedAt: number): Promise<void>;
  runRepoJob(): Promise<boolean>;
  runTick(): Promise<boolean>;
  canStartRun(): Promise<boolean>;
  failActiveRuns(reason: StopReason): Promise<void>;
  syncSessions(): Promise<void>;
  pruneWorktrees(): Promise<void>;
};

/** 台が起動のときに読む台帳のキー */
export type LedgerKey = "apiKey" | "githubRev" | "mcpRev" | "envRev" | "claudeConfig" | "t3Providers";
/** 台ごとに違うこと。渡さずに作ると、main の1台だけの動きになる（test/lifecycle.test.ts） */
export type Unit = {
  id: string;
  read<T>(key: LedgerKey): Promise<T | undefined>;
  /** 今月の使った時間。この台の今の起動の分は含めない */
  used(now: number): Promise<number>;
  /** 見回りの始めに台帳へ知らせる。台帳が止めさせるときは理由を返す。台帳に届かなければ投げる */
  beat(s: Session): Promise<StopReason | null>;
  /** t3 が起きた。environmentId を台帳に控える。別の台と重なれば、止める理由を返す */
  ready(s: Session, environment: string | null): Promise<StopReason | null>;
  /** stopped を書いた後。使った時間と理由を台帳に知らせる。投げない */
  closed(s: Session, ranMs: number, reason: StopReason): Promise<void>;
  /** 止めた後に1回だけ、すれ違いの中継が起こしたコンテナを消す見回りを予約するか */
  strayCheck: boolean;
};

/**
 * t3 のサーバーの設定の既定のモデルを model にする。書くのは、欄が空のときと、前に Yonabe が入れた値のままのときだけ。
 * 書いた値をその台の t3Model に覚え、次に書き換えてよいかの目印にする。Codex と Antigravity は、欄が無いときだけ止める（docs/09）。失敗しても投げない
 */
/** providers は会話の台にだけ渡す main の有効の値（#63）。欄が無いときだけ使う */
export async function applyT3Defaults(kv: Pick<DurableObjectStorage, "get" | "put" | "delete">, container: Pick<Container, "applyT3Defaults">, model: string, note: Ledger["note"], providers?: T3Providers) {
  try {
    const prev = (await kv.get<string>("t3Model")) ?? null;
    const r = await container.applyT3Defaults(model, prev, providers);
    if (r.written) await kv.put("t3Model", model);
    else if (r.current !== prev) await kv.delete("t3Model");
    if (r.written || r.current !== model) await note("t3-model", { model, written: r.written, current: r.current });
    if (r.disabled?.length) await note("t3-providers-off", { providers: r.disabled });
    if (r.enabled?.length) await note("t3-providers-on", { providers: r.enabled });
  } catch (e) {
    await note("t3-model-failed", { error: message(e) });
  }
}

const TICK_MS = 60_000;
const MAIN: typeof MAIN_CONTAINER = "main";
const BEARER_REUSE_MS = 20 * 24 * 3_600_000;
const SAVE_TRIES = 3;
/** 会話の中身を写す件数と時間の上限。止める直前は、次の見回りが無いので多く写す */
const COPY = { tick: { max: 5, ms: 20_000 }, stop: { max: 20, ms: 45_000 } };
export const pending = (j: RepoJob | undefined) => j?.state === "queued" || j?.state === "opening";

export class Lifecycle {
  private readonly backups: Backups;
  /** この alarm で run を1件始めたか。next() が読んで戻す */
  startedRun = false;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly container: Container,
    private readonly ledger: Ledger,
    private readonly unit?: Unit,
  ) {
    this.backups = new Backups(ctx.storage, env, unit?.id ?? MAIN, container, (event, data) => ledger.note(event, data));
  }

  private get kv() {
    return this.ctx.storage;
  }
  private get isMain() {
    return (this.unit?.id ?? MAIN) === MAIN;
  }
  session() {
    return this.kv.get<Session>("session");
  }
  async patch(p: Partial<Session>) {
    const s = await this.session();
    if (s) await this.kv.put("session", { ...s, ...p });
  }
  private note(event: string, data?: Record<string, unknown>) {
    return this.ledger.note(event, data);
  }
  private limits() {
    return this.ledger.limits();
  }
  private read<T>(key: LedgerKey) {
    return this.unit ? this.unit.read<T>(key) : this.kv.get<T>(key);
  }
  private async used(now: number) {
    return this.unit ? this.unit.used(now) : usedMs(await this.kv.get<Usage>("usage"), now);
  }

  /** 中継に要るものだけ。動いていなければ null（中継はコンテナを起こさない） */
  async access(): Promise<{ bearer: string } | null> {
    const [s, b] = await Promise.all([this.session(), this.kv.get<Bearer>("bearer")]);
    if (s?.phase !== "running" || !b) return null;
    return { bearer: await open(b.box, this.env.AGENT_CLOUD_SECRET, "t3-bearer") };
  }

  /** apiOnly は API の run が起こすとき。人が起動したら（動いている途中でも）false に戻す */
  async start(apiOnly = false, sessionId?: string): Promise<Result> {
    const s = await this.session();
    if (s && s.phase !== "stopped") {
      if (!apiOnly && s.apiOnly) await this.patch({ apiOnly: false });
      return { ok: true };
    }
    const now = Date.now();
    const l = await this.limits();
    if (l.disabled) return { ok: false, error: msg("disabled") };
    if ((await this.used(now)) >= l.monthMs) return { ok: false, error: msg("month_limit", { hours: l.monthMs / 3_600_000 }) };
    const next: Session = { id: sessionId ?? crypto.randomUUID(), phase: "starting", startedAt: now, lastTurnAt: now, turnActive: false, savedAt: now, marks: {}, tries: 0, apiOnly };
    await this.kv.put("session", next);
    await this.kv.delete("lastError");
    await this.kv.setAlarm(now);
    return { ok: true };
  }

  async stop(reason: StopReason = "user") {
    const s = await this.session();
    if (!s || s.phase === "stopped") return { ok: false as const, error: msg("not_running") };
    await this.beginStop(reason);
    return { ok: true as const };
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

  // ---- alarm

  async alarm() {
    const s = await this.session();
    try {
      if (s?.phase === "starting") await this.boot(s);
      else if (s?.phase === "running") await this.tick(s);
      else if (s?.phase === "stopping") await this.shutdown(s);
      // 止めた後の1回だけの見回り。すれ違いの中継が空のコンテナを起こしていたら消す。次の alarm は予約しない。
      // session の無い Durable Object（start を受ける前に alarm だけが来た台）は何にも触らない
      else if (s?.phase === "stopped" && (this.unit?.strayCheck ?? true) && (await this.container.running())) {
        await this.container.destroy();
        await this.note("stray-container-destroyed");
      }
    } catch (e) {
      console.error(`workspace alarm (${s?.phase}): ${message(e)}`);
      await this.kv.put("lastError", textOf(e));
      if (s?.phase === "running") {
        // 見回りの途中に止める指示が来ていた。下の30秒後の予約で、その指示を遅らせない
        if ((await this.session())?.phase === "stopping") return this.beginStop("lost");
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
    const booting = async () => (await this.session())?.phase === "starting";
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
    let conflict: StopReason | null = null;
    try {
      if (await this.container.running()) await this.container.destroy();
      await this.container.boot();
      await this.container.trustEgressCa();
      await mark("container");
      if (!(await booting())) return;
      const savedAt = await this.backups.restoreLatest();
      await mark("restored");
      if (!(await booting())) return;
      if (this.unit && !this.isMain && (await applyClaudeConfig(await this.unit.read<ClaudeConfig>("claudeConfig"), this.env, this.container, (event, data) => this.note(event, data)))) await mark("claude");
      // 歯止めが読む run のファイルは /tmp にだけあるので、人が t3 の画面から再開する前に書き直す
      await this.ledger.rewriteRunFiles();
      // トークンは /tmp にだけ置くので、起こすたびに渡し直す
      githubRev = await this.read<string>("githubRev");
      await this.ledger.applyGitHub();
      mcpRev = await this.read<string>("mcpRev");
      await this.ledger.applyMcp();
      // repo の環境変数も /tmp にだけ置く。書けなくても起動は止めない
      envRev = await this.read<number>("envRev");
      await this.ledger.writeAllEnv();
      // t3 の画面の新しい会話にも同じ既定のモデルを効かせる。失敗しても起動は止めない
      await this.ledger.applyT3Defaults();
      const key = await this.read<StoredKey>("apiKey");
      keySavedAt = key?.savedAt;
      const kind = key?.kind ?? "api-key";
      if (!(await booting())) return;
      await this.container.startT3(key ? { kind, value: await open(key.box, this.env.AGENT_CLOUD_SECRET, CLAUDE_PURPOSE[kind]) } : null, this.isMain);
      await this.container.waitForT3();
      await mark("t3");
      await this.ensureBearer();
      conflict = await this.reportEnvironment(s, true);
      await this.ledger.dropLostTargets(savedAt);
      await mark("ready");
    } catch (e) {
      return this.failBoot(e);
    }
    // t3 が起きると、Codex などがログインを書き換えうる。止める指示が来ていても、保存してから止める
    if (!(await booting())) return this.patch({ tries: 0 });
    const now = Date.now();
    await this.patch({ phase: "running", lastTurnAt: now, savedAt: now, tries: 0 });
    await this.note("started", { marks: s.marks, restored: Boolean((await this.kv.get<Backup[]>("backups"))?.length) });
    if (conflict) return this.beginStop(conflict);
    // 起動の途中で鍵を変えたときは、古い鍵のまま動かさない
    if ((await this.read<StoredKey>("apiKey"))?.savedAt !== keySavedAt) return this.beginStop("key-changed");
    if ((await this.read<string>("githubRev")) !== githubRev) await this.ledger.githubChanged();
    if ((await this.read<string>("mcpRev")) !== mcpRev) await this.ledger.applyMcp();
    if ((await this.read<number>("envRev")) !== envRev) await this.ledger.writeAllEnv();
    // 候補の道具のファイル。repo が多いと数秒かかるので、起動は待たせない
    this.ctx.waitUntil(Promise.all([this.ledger.writeLinks(), this.ledger.writeClues()]));
    // 起動を待っていた run があれば、1分待たずに始める（起動ごとに1回だけ）
    this.startedRun = true;
    await this.next();
  }

  /** 次の alarm。開く repo が待っているときだけすぐに、ほかは1分後。止める側が予約した後は触らない */
  private async next() {
    if ((await this.session())?.phase !== "running") return;
    // run を始めた alarm の後だけ、すぐ次を予約する。始められなかったときに即時の予約を繰り返さないため
    const started = this.startedRun;
    this.startedRun = false;
    const soon = pending(await this.kv.get<RepoJob>("repoJob")) || (started && (await this.ledger.canStartRun())) || (await this.ledger.activeLinks()).some((l) => actionable(l, this.unit?.id ?? MAIN));
    await this.kv.setAlarm(soon ? Date.now() : Date.now() + TICK_MS);
  }

  /**
   * 3780番への通信は失敗することがある（#2）。起動のときは必ず読み、見回りでは控えていないときだけ読む。
   * 台帳の記録（log）は60件までなので、読めなかったことを台帳に知らせるのは起動のときの1回だけにする
   */
  private async reportEnvironment(s: Session, booting: boolean): Promise<StopReason | null> {
    if (!this.unit || (!booting && s.environment)) return null;
    const environment = await this.container.environmentId().catch(() => null);
    if (!environment && !booting) return null;
    const conflict = await this.unit.ready(s, environment);
    // 重なった台の id は控えない。控えると、止める直前に本物の台の会話の写しを上書きする
    if (environment && !conflict) await this.patch({ environment });
    else if (s.environment) await this.patch({ environment: undefined });
    return conflict;
  }

  /** t3 の bearer は退避の中の DB に行があるので、戻した後も同じものが通る。通らないときだけ発行する */
  private async ensureBearer() {
    const b = await this.kv.get<Bearer>("bearer");
    if (b && Date.now() - b.issuedAt < BEARER_REUSE_MS && (await this.container.bearerWorks(await open(b.box, this.env.AGENT_CLOUD_SECRET, "t3-bearer")))) return;
    const token = await this.container.issueBearer();
    if (!(await this.container.bearerWorks(token))) throw new AppError(msg("t3_token_rejected"));
    await this.kv.put("bearer", { box: await seal(token, this.env.AGENT_CLOUD_SECRET, "t3-bearer"), issuedAt: Date.now() } satisfies Bearer);
  }

  private async failBoot(e: unknown) {
    await this.note("boot-failed", { error: message(e) });
    if ((await this.session())?.phase === "stopping") return;
    await this.kv.put("lastError", msg("boot_failed", { reason: textOf(e) }));
    // まだ何も変わっていないので保存せずに消す
    await this.patch({ phase: "stopping", reason: "boot-failed", tries: 0 });
    await this.finish("boot-failed");
  }

  private async tick(s: Session) {
    const told = await this.unit?.beat(s);
    if (told) return this.beginStop(told);
    if (!(await this.container.running())) {
      await this.note("lost", { ranMs: Date.now() - s.startedAt });
      await this.kv.put("lastError", msg("container_lost"));
      return this.close("lost");
    }
    const conflict = await this.reportEnvironment(s, false);
    if (conflict) return this.beginStop(conflict);
    // 開いた直後は、ターンが無くても止める時刻を延ばす
    if (await this.ledger.runRepoJob()) s = { ...s, lastTurnAt: Date.now() };
    // No project の会話から頼まれた repo で始める
    if (await this.ledger.linkTick()) s = { ...s, lastTurnAt: Date.now() };
    if (Date.now() - (s.cluesAt ?? 0) > CLUES_MS) this.ctx.waitUntil(Promise.all([this.ledger.writeLinks(), this.ledger.writeClues()]));
    // run が動いている間は、ターンが動いているのと同じに扱う（質問の答えを待つ間や、やり直しの間隔の間も止めない）
    if (await this.ledger.runTick()) s = { ...s, lastTurnAt: Date.now() };
    // 履歴の控え。止まっても一覧が開くよう、動いている間に写す。失敗しても投げない
    await this.ledger.syncSessions();
    await this.ledger.pruneWorktrees();
    let turnActive = false;
    let latest: unknown;
    let codexAuthAt: number | null | undefined;
    let moved: unknown;
    try {
      const t = await this.container.turns(true, await this.copySince());
      moved = t.moved;
      turnActive = t.active > 0;
      if (s.apiOnly !== true) latest = t.latestTurnAt;
      codexAuthAt = t.codexAuthAt;
      await this.ledger.ingestEnvReports(t.envNeed).catch((e) => this.note("env-ingest-failed", { error: message(e) }));
      // 画面のスクリプトが動いていないときは、ここで拾って次の alarm で始める
      await this.ledger.ingestStarts(t.projectStarts);
    } catch (e) {
      // 確かめられないときは延ばさない
      console.error(`turns: ${message(e)}`);
    }
    const now = Date.now();
    const lastTurnAt = turnSeenAt({ prev: s.lastTurnAt, now, active: turnActive, latest });
    // ターンが終わった直後、長いターンの途中、Codex のログインが書き換わった直後に、動かしたまま保存する
    let savedAt = s.savedAt;
    const deferred = defersSave(await this.ledger.activeLinks());
    if (checkpointDue({ deferred, wasActive: Boolean(s.turnActive), active: turnActive, now, savedAt: s.savedAt, seenCodexAuthAt: s.codexAuthAt, codexAuthAt, latestTurnAt: latest })) {
      try {
        await this.backups.saveTo(true);
        await this.copyClaudeConfig();
      } catch (e) {
        console.error(`checkpoint: ${message(e)}`);
        await this.note("checkpoint-failed", { error: message(e) });
      }
      savedAt = now;
    }
    await this.copyTranscripts(moved, COPY.tick);
    // 後に回した保存は、対象の会話のターンが終わった直後か、CHECKPOINT_MS が過ぎたときに行う。
    // Codex のログインの時刻は、保存を試した後か初めて見たときだけ覚える。後に回した間は前の値のままにし、後で保存させる。失敗しても覚え、毎分の保存を繰り返さない
    const seen = codexAuthAt === undefined || (deferred && s.codexAuthAt !== undefined) ? s.codexAuthAt : codexAuthAt;
    await this.patch({ turnActive: turnActive || (deferred && Boolean(s.turnActive)), lastTurnAt, savedAt, codexAuthAt: seen, tries: 0 });
    const why = stopReason({ now, startedAt: s.startedAt, lastTurnAt, used: await this.used(now), limits: await this.limits(), apiOnly: (await this.session())?.apiOnly === true });
    if (why) return this.beginStop(why);
    await this.next();
  }

  /** 会話の中身の写し（#94）で、次に見る時刻。environmentId を控えていない台は写さないので undefined */
  private async copySince(): Promise<string | undefined> {
    if (!(await this.session())?.environment) return undefined;
    return (await this.kv.get<CopyState>("transcripts"))?.through ?? "";
  }
  /** 動いた会話の中身を R2 に写す（docs/05 の「会話の中身の写し」）。見回りと停止を止めないよう、投げない */
  private async copyTranscripts(moved: unknown, limit: { max: number; ms: number }) {
    try {
      const env = (await this.session())?.environment;
      const b = await this.kv.get<Bearer>("bearer");
      if (!env || !b || moved === undefined) return;
      const before = await this.kv.get<CopyState>("transcripts");
      const bearer = await open(b.box, this.env.AGENT_CLOUD_SECRET, "t3-bearer");
      const after = await copyMoved({
        env,
        moved,
        state: before,
        max: limit.max,
        until: Date.now() + limit.ms,
        now: () => Date.now(),
        version: () => this.container.t3Version(),
        read: (thread) => this.container.threadCopy(bearer, thread),
        bindings: this.env,
        failed: (thread, e) => this.note("transcript-failed", { thread, error: message(e) }),
      });
      if (after && after !== before) await this.kv.put("transcripts", after);
    } catch (e) {
      console.error(`transcripts: ${message(e)}`);
    }
  }
  private async copyBeforeStop() {
    const since = await this.copySince();
    if (since === undefined) return;
    const t = await this.container.turns(false, since).catch((e) => console.error(`transcripts: ${message(e)}`));
    if (t) await this.copyTranscripts(t.moved, COPY.stop);
  }

  /** 保存は終わっているので、写せなくても投げない */
  private async copyClaudeConfig() {
    if (!this.isMain) return;
    try {
      await saveClaudeConfig(this.kv, this.env, this.container, (event, data) => this.note(event, data));
    } catch (e) {
      if (!(await this.session())?.claudeConfigFailed) {
        await this.patch({ claudeConfigFailed: true });
        await this.note("claude-config-failed", { error: message(e) });
      }
    }
    await this.copyProviders();
  }

  /** 会話の台に写す、main の Codex と Antigravity の有効の値（#63）。変わったときだけ台帳に書く。読めなければ前の値のまま */
  private async copyProviders() {
    try {
      const now = await this.container.readT3Providers();
      const before = await this.kv.get<T3Providers>("t3Providers");
      if (before?.codex !== now.codex || before?.antigravity !== now.antigravity) await this.kv.put("t3Providers", now);
    } catch (e) {
      console.error(`t3 providers: ${message(e)}`);
    }
  }

  /**
   * もう止めている途中なら、先に来た理由と、やり直しの予約を残す。idle だけは後で取り消せるので、後から来た理由に替える。
   * 起動の途中のコンテナは、退避を戻し切っていないことがある。保存すると良い退避を押し出すので、消すだけにする
   */
  private async beginStop(reason: StopReason) {
    const s = await this.session();
    if (s?.phase === "stopping") {
      if (s.reason === "idle") await this.patch({ reason });
      if ((await this.kv.getAlarm()) === null) await this.kv.setAlarm(Date.now());
      return;
    }
    await this.patch({ phase: "stopping", reason, tries: s?.phase === "starting" ? SAVE_TRIES : 0 });
    await this.kv.setAlarm(Date.now());
  }

  private async shutdown(s: Session) {
    if (s.reason !== "boot-failed" && (await this.container.running())) {
      // 止めると決めてから送られたターンがあれば、止めるのをやめる。確かめている間に人が止めたら、やめない
      const t = s.reason === "idle" ? await this.container.turns().catch(() => null) : null;
      const lastTurnAt = t ? turnSeenAt({ prev: s.lastTurnAt, now: Date.now(), active: t.active > 0, latest: s.apiOnly === true ? undefined : t.latestTurnAt }) : s.lastTurnAt;
      if (t && lastTurnAt > s.lastTurnAt && (await this.session())?.reason === "idle") {
        await this.patch({ phase: "running", reason: undefined, turnActive: t.active > 0, lastTurnAt });
        await this.kv.setAlarm(Date.now() + TICK_MS);
        return;
      }
      if (s.tries < SAVE_TRIES) {
        try {
          if (s.tries === 0) {
            await this.copyBeforeStop();
            // 止める前に、最後の状態を一覧の控えに写す
            await this.ledger.syncSessions();
          }
          await this.container.stopT3();
          await this.backups.saveTo(false);
          await this.copyClaudeConfig();
        } catch (e) {
          await this.patch({ tries: s.tries + 1 });
          await this.kv.put("lastError", msg("save_failed", { tries: s.tries + 1, reason: textOf(e) }));
          await this.note("save-failed", { error: message(e), tries: s.tries + 1 });
          await this.kv.setAlarm(Date.now() + 15_000 * (s.tries + 1));
          return;
        }
      }
    }
    await this.finish((await this.session())?.reason ?? "user");
  }

  private async finish(reason: StopReason) {
    const tries = (await this.kv.get<number>("destroyTries")) ?? 0;
    try {
      await this.container.destroy();
    } catch (e) {
      await this.note("destroy-failed", { error: message(e), tries: tries + 1 });
      if (tries < 4) {
        await this.kv.put("destroyTries", tries + 1);
        // 次は保存を飛ばして消すだけにする
        await this.patch({ tries: SAVE_TRIES });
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
    // 下の台帳や GitHub への呼び出しの間に、もう一度起こされることがある。その起動の予約を消したり遅らせたりしないよう、先に済ませる（#48）。
    // 見回りを1回だけ予約する（alarm() の最後の枝。そこでは次を予約しない）
    if (!this.unit || this.unit.strayCheck) await this.kv.setAlarm(now + 2 * TICK_MS);
    // 止めている途中に届いた stop() が予約した分も消す。前の版のコードは、どの名前の Durable Object の alarm でも main のコンテナを扱う（docs/10）
    else await this.kv.deleteAlarm();
    await this.unit?.closed(s, ranMs, reason);
    const job = await this.kv.get<RepoJob>("repoJob");
    if (job && pending(job)) await this.kv.put("repoJob", { ...job, state: "failed", at: now, error: msg("repo_open_stopped") });
    await this.ledger.failActiveRuns(reason);
    for (const l of await this.ledger.activeLinks()) await this.ledger.failLink(l.id, msg("link_stopped"));
    await this.note("stopped", { reason, ranMs });
  }
}
