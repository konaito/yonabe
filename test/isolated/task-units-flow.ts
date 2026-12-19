// 決まった命令の run（#92）を、台帳と run の台の Durable Object、偽の container/task.mjs、偽の GitHub の上で通す
import { expect, test } from "bun:test";
import { CLAUDE_PURPOSE } from "../../lib/claude-auth";
import { seal } from "../../lib/crypto";
import { CLAUDE_PLACEHOLDER } from "../../lib/egress";
import { msg } from "../../lib/messages";
import { api, boxOf, clock, cut, endTask, endTurn, everyStore, github, logs, MIN, pass, post, put, reset, run, stored, threadOf, until, type Task } from "./cluster";

const SECRET_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const VALUE = "MARK-s3cr3t-0123456789";
const REPORT = { command: ["python3", "report.py", "--quiet"], cwd: "jobs", timeoutMinutes: 10, env: ["REPORT_TOKEN"] };
const FILE = JSON.stringify({ tasks: { report: REPORT, plain: { command: ["true"], timeoutMinutes: 5 }, ai: { command: ["claude", "-p", "hi"], timeoutMinutes: 5, claude: true } } });
const ask = (task: string, key: string | null = null) => api.createRun({ repo: "octo/app", task, source: "scheduler" }, "t_1", key);

async function setup(vars: Record<string, string> = { MAX_CONTAINERS: "3" }, file: string | null = FILE) {
  await reset(vars);
  github.tasksFile = file;
  expect(await api.setRepoEnv("octo/app", "REPORT_TOKEN", VALUE)).toMatchObject({ ok: true });
}
const taskOf = (id: string): Task | undefined => boxOf(run(id).container ?? "main").tasks[id];
async function accepted(task: string) {
  const r = await ask(task);
  expect(r.status).toBe(202);
  return r.run!.id;
}
async function launched(id: string) {
  await until("the command starts", () => run(id).state === "running" && taskOf(id) !== undefined);
  return taskOf(id)!;
}
const ended = (id: string) => until("the run ends", () => ["done", "failed", "cancelled"].includes(run(id).state), 30 * MIN);
const runIds = () => stored<string[]>("runIds") ?? [];

test("受けたときの commit の命令を専用の台で走らせ、終了コード0で done にする。スレッドを作らず、issue に書かない", async () => {
  await setup();
  const r = await ask("report");
  expect(r.status).toBe(202);
  expect(r.run).toMatchObject({ kind: "task", task: "report", commit: "a".repeat(40), issue: 0, source: "scheduler", container: expect.stringMatching(/^run-/) });
  expect(github.reads).toEqual(["a".repeat(40)]);
  expect(stored(`unitRepo:${run(r.run!.id).container}`)).toEqual({ repo: "octo/app" });
  github.head = "b".repeat(40);
  const id = r.run!.id;
  const t = await launched(id);
  expect(t.launch).toEqual({ repo: "/home/node/work/octo/app", commit: "a".repeat(40), cwd: "jobs", argv: ["python3", "report.py", "--quiet"], timeoutSec: 600, env: { REPORT_TOKEN: VALUE }, redact: ["REPORT_TOKEN"] });
  expect(boxOf(run(id).container!).log).not.toContain("t3 thread start");
  endTask(t, { exitCode: 0, tail: `sent with ${VALUE}\n` });
  await ended(id);
  expect(run(id)).toMatchObject({ state: "done", exitCode: 0 });
  expect(run(id).error).toBeUndefined();
  expect(await api.runOutput(id, "t_1")).toEqual({ tail: "sent with [redacted]\n", bytes: t.bytes, truncated: false });
  expect(taskOf(id)).toBeUndefined();
  expect(github.comments).toEqual([]);
});

test("0以外の終了コードは failed（exit）にし、終了コードを残す。issue には書かない", async () => {
  await setup();
  const id = await accepted("report");
  endTask(await launched(id), { exitCode: 3, tail: "Traceback\n" });
  await ended(id);
  expect(run(id)).toMatchObject({ state: "failed", exitCode: 3, error: { kind: "exit", message: msg("task_exit", { code: 3 }) } });
  expect((await api.runOutput(id, "t_1"))?.tail).toBe("Traceback\n");
  expect(github.comments).toEqual([]);
});

test("main でも同じに走る（台数が1の導入）", async () => {
  await setup({ MAX_CONTAINERS: "1" });
  const id = await accepted("plain");
  expect(run(id).container).toBeUndefined();
  endTask(await launched(id));
  await ended(id);
  expect(run(id)).toMatchObject({ state: "done", exitCode: 0 });
});

test("repo の環境変数が足りなければ、命令を走らせずに needs-env で終える。足りない名前は画面に出し、値を保存しても続きは並べない", async () => {
  await reset({ MAX_CONTAINERS: "3" });
  github.tasksFile = FILE;
  const id = await accepted("report");
  await ended(id);
  expect(run(id)).toMatchObject({ state: "failed", envNeeded: ["REPORT_TOKEN"], error: { kind: "needs-env", message: msg("task_needs_env", { names: "REPORT_TOKEN" }) } });
  expect(Object.values(boxOf(run(id).container!).tasks)).toEqual([]);
  expect(Object.keys(stored<{ need: Record<string, unknown> }>("env:octo/app")!.need)).toEqual(["REPORT_TOKEN"]);
  expect(await api.setRepoEnv("octo/app", "REPORT_TOKEN", VALUE)).toMatchObject({ ok: true, continued: 0 });
  expect(runIds()).toEqual([id]);
  expect(github.comments).toEqual([]);
});

test("Claude の利用上限の間も、Claude を使わない task は受けて走らせる。claude が true の task と issue の run は断る", async () => {
  await setup();
  put("claudeHold", { until: clock() + 60 * MIN, message: msg("unknown_reason") });
  for (const r of [await ask("ai"), await api.createRun({ repo: "octo/app", issue: 7, source: null, model: null }, "t_1", null)]) expect([r.status, r.error?.code]).toEqual([429, "claude_limit_hold"]);
  const id = await accepted("report");
  endTask(await launched(id));
  await ended(id);
  expect(run(id).state).toBe("done");
});

test("Claude の利用上限で待つ間は、並んでいる claude が true の task を始めず、後に並んだ Claude を使わない task を先に走らせる", async () => {
  await setup({ MAX_CONTAINERS: "1" });
  const ai = await accepted("ai");
  const plain = await accepted("report");
  put("claudeHold", { until: clock() + 60 * MIN, message: msg("unknown_reason") });
  const t = await launched(plain);
  expect(run(ai).state).toBe("queued");
  endTask(t);
  await ended(plain);
  await pass(30 * MIN);
  expect(run(ai).state).toBe("queued");
  await pass(31 * MIN);
  const a = await launched(ai);
  expect(a.launch.env).toEqual({ NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt" });
});

test("issue の run が Claude の利用上限に当たると、まだ始めていない claude が true の task も終える。Claude を使わない task は残して走らせる", async () => {
  await setup({ MAX_CONTAINERS: "2" });
  const a = await post();
  await until("the issue run runs", () => run(a.id).state === "running");
  const ai = await accepted("ai");
  const plain = await accepted("report");
  endTurn(threadOf(run(a.id)), { status: "failed", failure: "You've hit your limit" });
  await until("the issue run fails", () => run(a.id).state === "failed");
  expect(run(ai)).toMatchObject({ state: "failed", error: { message: { code: "claude_limit_previous" } } });
  endTask(await launched(plain));
  await ended(plain);
  expect(run(plain).state).toBe("done");
});

test("claude が true の task には、預けた鍵の種類の目印だけを渡し、値は渡さない", async () => {
  await setup();
  const key = "sk-ant-oat01-" + "D".repeat(40);
  put("apiKey", { box: await seal(key, SECRET_KEY, CLAUDE_PURPOSE["setup-token"]), savedAt: 1, kind: "setup-token" });
  const t = await launched(await accepted("ai"));
  expect(t.launch.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_PLACEHOLDER["setup-token"], DISABLE_TELEMETRY: "1" });
  expect(t.launch.redact).toEqual([]);
  expect(JSON.stringify(t.launch)).not.toContain(key);
});

test("同じ repo の同じ task が動いている間は 409 で、その run を返す。ほかの task は受ける", async () => {
  await setup();
  const id = await accepted("report");
  const again = await ask("report");
  expect([again.status, again.error?.code, again.run?.id]).toEqual([409, "run_exists", id]);
  expect(again.error).toEqual(msg("run_exists", { target: msg("run_target_task", { repo: "octo/app", task: "report" }), run: id }));
  expect((await ask("plain")).status).toBe(202);
  endTask(await launched(id));
  await ended(id);
  expect((await ask("report")).status).toBe(202);
});

test("tasks.json が無い、決まりに合わない、名前が無いときは 400 で、何も並べない", async () => {
  await setup(undefined, null);
  expect(await ask("report")).toMatchObject({ status: 400, error: { code: "task_invalid" } });
  github.tasksFile = JSON.stringify({ tasks: { report: { ...REPORT, cwd: "../x" } } });
  expect(await ask("report")).toMatchObject({ status: 400, error: { code: "task_invalid" } });
  github.tasksFile = FILE;
  expect(await ask("nightly")).toMatchObject({ status: 400, error: { code: "task_not_found" } });
  expect(runIds()).toEqual([]);
});

test("時間の上限は task.mjs が止める。止めた記録は timeout で、終わりを読めないまま2分を過ぎても台帳が止めて timeout にする", async () => {
  await setup();
  const id = await accepted("report");
  endTask(await launched(id), { exitCode: 143, timedOut: true });
  await ended(id);
  expect(run(id)).toMatchObject({ state: "failed", exitCode: 143, error: { kind: "timeout", message: msg("task_timeout", { minutes: 10 }) } });

  const stuck = await accepted("report");
  const slow = await launched(stuck);
  slow.startedAt = clock() + 2 * MIN;
  await pass(13 * MIN);
  expect(run(stuck).state).toBe("running");
  await ended(stuck);
  expect(run(stuck)).toMatchObject({ state: "failed", exitCode: null, error: { kind: "timeout" } });
  expect(clock() - slow.startedAt).toBeGreaterThanOrEqual(12 * MIN);
  expect(clock() - slow.startedAt).toBeLessThan(14 * MIN);
  expect(taskOf(stuck)).toBeUndefined();
});

test("命令を始められなかったときと、状態が消えたときは failed にする", async () => {
  await setup();
  const id = await accepted("report");
  endTask(await launched(id), { exitCode: null, spawnError: `spawn python3 ENOENT ${VALUE}` });
  await ended(id);
  expect(run(id)).toMatchObject({ state: "failed", exitCode: null, error: { kind: "internal", message: msg("task_spawn_failed", { reason: "spawn python3 ENOENT [redacted]" }) } });

  const lost = await accepted("report");
  await launched(lost);
  delete boxOf(run(lost).container!).tasks[lost];
  await ended(lost);
  expect(run(lost)).toMatchObject({ state: "failed", error: { kind: "stopped", message: msg("task_lost") } });

  const gone = await accepted("report");
  endTask(await launched(gone), { exitCode: null, lost: true, tail: "half\n" });
  await ended(gone);
  expect(run(gone)).toMatchObject({ state: "failed", exitCode: null, error: { kind: "stopped", message: msg("task_lost") } });
  expect((await api.runOutput(gone, "t_1"))?.tail).toBe("half\n");
});

test("repo を開けなければ、命令を走らせずに failed にする。issue には書かない", async () => {
  await setup();
  const id = await accepted("report");
  boxOf(run(id).container!).fail.add("github.mjs open: clone failed (exit 128): repository not found");
  await ended(id);
  expect(run(id)).toMatchObject({ state: "failed", error: { kind: "internal", message: { code: "run_start_failed" } } });
  expect(Object.values(boxOf(run(id).container!).tasks)).toEqual([]);
  expect(github.comments).toEqual([]);
});

test("命令と環境変数が1つの環境変数に入らない大きさなら、走らせずに failed にする", async () => {
  const command = Array.from({ length: 15 }, () => "x".repeat(4_000));
  await setup(undefined, JSON.stringify({ tasks: { big: { command, timeoutMinutes: 5, env: ["BIG_ONE", "BIG_TWO"] } } }));
  for (const name of ["BIG_ONE", "BIG_TWO"]) expect(await api.setRepoEnv("octo/app", name, "y".repeat(32_000))).toMatchObject({ ok: true });
  const id = await accepted("big");
  await ended(id);
  expect(run(id)).toMatchObject({ state: "failed", error: { kind: "internal", message: msg("task_too_large", { kib: 120 }) } });
  expect(Object.values(boxOf(run(id).container!).tasks)).toEqual([]);
});

test("中止すると、台の命令を組ごと止めて作業場所を消す", async () => {
  await setup();
  const id = await accepted("report");
  await launched(id);
  expect(await api.cancelRun(id, "t_1")).toMatchObject({ ok: true, run: { state: "cancelled" } });
  expect(taskOf(id)).toBeUndefined();
  expect(await api.runOutput(id, "t_1")).toBeNull();
});

test("命令を始めた後に台帳への知らせが届かなくても、やり直しで命令を2回走らせない", async () => {
  await setup();
  for (const op of ["started", "failed"]) cut.add(`main.unitRun:${op}`);
  const id = await accepted("report");
  const box = () => boxOf(run(id).container!);
  await until("the command is started", () => box().tasks[id] !== undefined);
  await pass(2 * MIN);
  expect(run(id).state).toBe("starting");
  cut.clear();
  await until("the run is running", () => run(id).state === "running", 20 * MIN);
  expect(box().log.filter((l) => l === "task.mjs start")).toHaveLength(2);
  expect(Object.keys(box().tasks)).toEqual([id]);
});

test("値は、出力の末尾を伏せたもののほか、run の記録、ログ、ほかの保存に出ない", async () => {
  await setup();
  const id = await accepted("report");
  endTask(await launched(id), { exitCode: 1, tail: `token=${VALUE}\n` });
  await ended(id);
  expect((await api.runOutput(id, "t_1"))!.tail).toBe("token=[redacted]\n");
  expect(JSON.stringify({ stores: everyStore(), logs })).not.toContain("MARK");
});
