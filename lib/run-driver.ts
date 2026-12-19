// API の run を、コンテナを触りながら進める（docs/04、docs/10）。main と、run の台が、それぞれ自分の alarm の中で使う。
// 記録、GitHub、次の手の判断は台帳（durable-objects/workspace.ts）が持つ。台からは RPC で呼ぶので、渡す値も返す値も写せるものだけにする
import type { Container, TaskLaunch, TaskSeen } from "./container";
import { AppError, textOf, type Text } from "./messages";
import { message } from "./redact";
import { runFileBody, runFileName, type Asked, type Run, type RunError, type ThreadView } from "./runs";

export const t3Unauthorized = (e: unknown) => e instanceof AppError && typeof e.msg !== "string" && e.msg.code === "t3_mcp_unauthorized";

/** 台帳が決めた、スレッドにする次の手。stop は、そのスレッドを止めてから run を終える。quiet なら issue に書かない */
export type RunAct =
  | { do: "none" }
  | { do: "send"; kind: "answer" | "nudge" | "retry"; text: string; key: string }
  | { do: "stop"; error: RunError; questions?: Asked[]; quiet?: true };
export type SeenThread = ThreadView & { worktreePath: string | null; link: string | null };
/** 決まった命令の run で、台帳が決めた次の手。clean は、動いていれば組ごと止めてから、状態と作業場所を消す */
export type TaskAct = { do: "none" } | { do: "clean" };
export type RunFailure = { log: string; shown: Text };

/** 台帳がする分。どれも、呼んだ台の run だけを扱う。終わった run には何もしない */
export type RunLedger = {
  /** 見回りの始め。holding は、run があるので台を止めないか */
  look(): Promise<{ holding: boolean; running: Run[] }>;
  next(): Promise<Run | null>;
  /**
   * starting にし、GitHub を読んで依頼の文を作る。決まった命令の run は、文の代わりに task（開けた値を含む）を返す。
   * 始められなければ、台帳が run を終えるか並べ直して null を返す
   */
  begin(run: string): Promise<{ run: Run; text: string; model: string; task?: TaskLaunch } | null>;
  thread(run: string, threadId: string, model: string | null): Promise<void>;
  /** 頼みを送り終えた。false は、送っている間に run が終わった（中止など） */
  started(run: string, sentRunCount: number, ms: number): Promise<boolean>;
  /** true は、やり直さずに run を終えた */
  failed(run: string, e: RunFailure): Promise<boolean>;
  seen(run: string, view: SeenThread, envReports: unknown): Promise<RunAct>;
  unread(run: string, e: RunFailure): Promise<RunAct>;
  did(run: string, act: RunAct, runCount: number): Promise<void>;
  /** 決まった命令の run の見回り。命令の状態と、台本が値を伏せた出力の末尾を渡す */
  taskSeen(run: string, seen: TaskSeen): Promise<TaskAct>;
};

const OPS = ["look", "next", "begin", "thread", "started", "failed", "seen", "unread", "did", "taskSeen"] as const satisfies readonly (keyof RunLedger)[];
export const isRunOp = (op: string): op is keyof RunLedger => (OPS as readonly string[]).includes(op);
/** 台が、台帳の RunLedger を1つの口（unitRun）を通して呼ぶ */
export const remoteRunLedger = (ask: (op: keyof RunLedger, args: unknown[]) => Promise<unknown>) =>
  Object.fromEntries(OPS.map((op) => [op, (...args: unknown[]) => ask(op, args)])) as unknown as RunLedger;

type Deps = {
  container: Pick<Container, "openRepo" | "startThread" | "sendTurn" | "stopThread" | "readThread" | "writeRunFile" | "takeEnvReports" | "mcpTool" | "startTask" | "readTask" | "cleanTask">;
  /** その台の t3 を読むだけのトークン */
  token(): Promise<string>;
  dropToken(): Promise<unknown>;
  ledger: RunLedger;
  note(event: string, data: Record<string, unknown>): Promise<void>;
};

export class RunDriver {
  constructor(private readonly d: Deps) {}

  /** alarm ごとに1回。1回に始めるのは1件だけ。repo を開くのに数分かかることがあるため。投げない */
  async tick(): Promise<{ holding: boolean; started: boolean }> {
    let holding = false;
    try {
      const l = await this.d.ledger.look();
      holding = l.holding;
      for (const r of l.running) await this.poll(r);
      const next = await this.d.ledger.next();
      if (next) {
        await this.start(next.id);
        return { holding: true, started: true };
      }
    } catch (e) {
      await this.d.note("run-tick-failed", { error: message(e) });
    }
    return { holding, started: false };
  }

  private async failure(e: unknown): Promise<RunFailure> {
    if (t3Unauthorized(e)) await this.d.dropToken();
    return { log: message(e), shown: textOf(e) };
  }
  private stop(threadId: string) {
    return this.d.container.stopThread(threadId).catch(() => {});
  }

  private cleanTask(run: string) {
    return this.d.container.cleanTask(run).catch((e) => this.d.note("task-clean-failed", { run, error: message(e) }));
  }

  private async poll(r: Run) {
    if (r.kind === "task") return this.pollTask(r);
    if (!r.threadId) return;
    try {
      const view = await this.d.container.readThread(await this.d.token(), r.threadId);
      // ターンの終わりを見たら、台帳が催促や終わりを決める前に、足りない変数の知らせを拾う（1分ごとの見回りを待たない）
      const ended = (view.status === "completed" || view.status === "idle") && view.runCount >= (r.sentRunCount ?? 0);
      const reports = ended ? await this.d.container.takeEnvReports().catch(() => []) : null;
      await this.act(r.id, r.threadId, await this.d.ledger.seen(r.id, view, reports), view.runCount);
    } catch (e) {
      await this.act(r.id, r.threadId, await this.d.ledger.unread(r.id, await this.failure(e)), 0);
    }
  }
  private async pollTask(r: Run) {
    try {
      const act = await this.d.ledger.taskSeen(r.id, await this.d.container.readTask(r.id));
      if (act.do === "clean") await this.cleanTask(r.id);
    } catch (e) {
      const act = await this.d.ledger.unread(r.id, await this.failure(e));
      if (act.do === "none") return;
      if (act.do === "stop") await this.cleanTask(r.id);
      await this.d.ledger.did(r.id, act, 0);
    }
  }
  private async act(run: string, threadId: string, act: RunAct, runCount: number) {
    if (act.do === "none") return;
    if (act.do === "send") await this.d.container.sendTurn(threadId, act.text, act.key);
    else await this.stop(threadId);
    await this.d.ledger.did(run, act, runCount);
  }

  private async start(run: string) {
    const t0 = Date.now();
    const b = await this.d.ledger.begin(run);
    if (!b) return;
    const r = b.run;
    if (r.kind === "task") return this.launchTask(r, b.task!, t0);
    try {
      const sentRunCount = r.kind === "follow-up" ? await this.followUp(r, b.text) : await this.launch(r, b.text, b.model);
      if (!(await this.d.ledger.started(run, sentRunCount, Date.now() - t0))) await this.stop(r.threadId!);
    } catch (e) {
      // スレッドまでできていたら、歯止めのファイルが無いまま動かさない
      if (r.threadId && r.kind !== "follow-up") await this.stop(r.threadId);
      await this.d.ledger.failed(run, await this.failure(e));
    }
  }

  /**
   * 受けたときの commit を取り出して命令を走らせる。台本は run の id で1回しか走らせないので、切れてやり直しても命令は1回である。
   * やり直さずに終えたときは、走り出していたかもしれない命令を止める
   */
  private async launchTask(r: Run, launch: TaskLaunch, t0: number) {
    try {
      const repo = await this.d.container.openRepo(r.repo);
      await this.d.container.startTask({ run: r.id, repo: repo.path, commit: r.commit!, ...launch });
      if (!(await this.d.ledger.started(r.id, 0, Date.now() - t0))) await this.cleanTask(r.id);
    } catch (e) {
      if (await this.d.ledger.failed(r.id, await this.failure(e))) await this.cleanTask(r.id);
    }
  }

  private async launch(r: Run, text: string, model: string): Promise<number> {
    // 前の起動が途中で切れていたら、そのスレッドを使う（同じ run のスレッドを2つ作らない）
    let used: string | null = null;
    if (!r.threadId && r.kind !== "pr") {
      const found = (await this.d.container.mcpTool(await this.d.token(), "t3_thread_list", { allProjects: true, titleContains: r.id, limit: 5 }).catch(() => null)) as { threads?: { threadId: string }[] } | null;
      r.threadId = found?.threads?.[0]?.threadId;
    }
    if (!r.threadId) {
      const repo = await this.d.container.openRepo(r.repo);
      const started = await this.d.container.startThread({
        path: repo.path,
        base: `origin/${r.kind === "pr" && r.head ? r.head : r.base}`,
        branch: r.branch,
        title: (r.kind === "pr" ? `PR #${r.pr} ${r.title}` : `#${r.issue} ${r.title}`).slice(0, 70) + ` (${r.id})`,
        model,
        message: text,
        key: `${r.id}-0`,
      });
      r.threadId = started.threadId;
      used = model;
    }
    // 先に台帳に保存する。この後で切れても、同じ run のスレッドをもう1つ作らない
    await this.d.ledger.thread(r.id, r.threadId, used);
    await this.d.container.writeRunFile(runFileName(r.threadId), runFileBody(r));
    return 1;
  }

  private async followUp(r: Run, text: string): Promise<number> {
    const threadId = r.threadId!;
    // 画面から始めたスレッドでも、信用できない文を流すので run のスレッドとして扱う。/tmp は退避しないので毎回書く
    await this.d.container.writeRunFile(runFileName(threadId), runFileBody(r));
    const view = await this.d.container.readThread(await this.d.token(), threadId);
    await this.d.container.sendTurn(threadId, text, `${r.id}-0`);
    return view.runCount + 1;
  }
}
