import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { monthOf } from "../../lib/limits";
import { runMeta } from "../../lib/meta";
import { msg } from "../../lib/messages";
import type { Run } from "../../lib/runs";
import recorded from "../fixtures/t3-waiting.json";
import { call, comments, HEAD, keys, logs, put, stored, t3, task, workspace, type Waiting } from "./world";

const now = Date.UTC(2026, 11, 16, 3);
const clear = (key: string) => put(key, undefined);
let issue = 100;
const post = () => call("POST", "/api/runs", { repo: "octo/app", issue: ++issue });
/** 専用の台の枠を埋めておく。受け付けた run は、台を起こさずに並ぶ */
const fillSlots = () => put("boxes", { busy: { session: "s", startedAt: Date.now(), seenAt: Number.MAX_SAFE_INTEGER } });
/** この土台のコンテナは main の1つだけなので、上げる前から main に並んでいた run の形にして進める（#96） */
const onMain = (id: string) => put(`run:${id}`, { ...(stored(`run:${id}`) as Run), container: undefined });
async function postOnMain() {
  const { id } = (await post()).body.run;
  onMain(id);
  return id as string;
}
const ended = (id: string) => put(`run:${id}`, { id, repo: "octo/app", issue: 1, title: "t", source: null, model: null, state: "failed", createdAt: 1, updatedAt: 1, branch: "b", base: "main", threadId: "mcp:old", turns: 1, answered: 0, nudged: 0, retries: 0, tokenId: "t_1" });

beforeEach(fillSlots);
afterEach(() => {
  for (const k of ["claudeHold", "usage", "runActive"]) clear(k);
  setSystemTime();
});

test("Claude の利用上限で断る429には、受け付けを再開するまでの秒数を切り上げて付ける", async () => {
  setSystemTime(now);
  ended("r_held00001");
  for (const [ms, seconds] of [[90_000, "90"], [90_001, "91"], [1, "1"]] as const) {
    put("claudeHold", { until: now + ms, message: msg("unknown_reason") });
    for (const r of [await post(), await call("POST", "/api/runs/r_held00001/messages", { text: "SQLite にして" })]) {
      expect([r.status, r.retryAfter]).toEqual([429, seconds]);
      expect(Object.keys(r.body)).toEqual(["error", "code"]);
      expect(r.body.code).toBe("claude_limit_hold");
    }
  }
  put("claudeHold", { until: now, message: msg("unknown_reason") });
  expect(await post()).toMatchObject({ status: 202, retryAfter: null });
});

test("月の上限と、順番待ちがいっぱいの429には付けない。Claude の利用上限より先に月の上限で断るときも同じ", async () => {
  setSystemTime(now);
  const first = await post();
  put("runActive", Array(20).fill(first.body.run.id));
  expect(await post()).toMatchObject({ status: 429, retryAfter: null, body: { code: "queue_full" } });
  clear("runActive");
  put("usage", { month: monthOf(now), ms: 1e12 });
  put("claudeHold", { until: now + 90_000, message: msg("unknown_reason") });
  expect(await post()).toMatchObject({ status: 429, retryAfter: null, body: { code: "month_limit" } });
});

// t3 0.1.16 と Claude Code 2.1.347 の応答を写したもの。id だけを架空のものに替えた
const { questions, secondQuestion, approvalAfterAnswer } = recorded as unknown as Record<keyof typeof recorded, Waiting>;
const DATABASE = { kind: "question", text: "Which database should the new table go in?", header: "Database", options: [{ label: "Postgres", description: "The main database" }, { label: "SQLite", description: "The local cache" }] };
const FEATURES = { kind: "question", text: "Which features do you want to enable?", header: "Features", options: [{ label: "Search", description: "Full text search" }, { label: "Export", description: "CSV export" }], multiSelect: true };
const NEEDS_INPUT = { kind: "needs-input", message: "Stopped because it kept waiting for an answer. Open the thread to continue", code: "run_needs_input" };
const tick = () => workspace.runTick();
const get = async (id: string) => (await call("GET", `/api/runs/${id}`)).body.run;
const running = (runCount: number): Waiting => ({ head: { status: "running", runCount, pendingRequestCount: 0 }, items: [], requests: {} });
const at = (v: Waiting, runCount: number): Waiting => ({ ...v, head: { ...v.head, runCount } });

async function failWith(first: Waiting, second: Waiting): Promise<string> {
  t3.view = running(1);
  const id = await postOnMain();
  await tick();
  t3.view = first;
  await tick();
  expect(t3.sent.at(-1)).toBe((await get(id)).threadId);
  expect(await get(id)).toMatchObject({ state: "running", answered: 1 });
  expect(await get(id)).not.toHaveProperty("error");
  t3.view = second;
  await tick();
  expect(await get(id)).toMatchObject({ state: "failed", error: NEEDS_INPUT });
  return id;
}

test("needs-input で終わった run の error に、止めたときの質問を入れる。自動で答えた1回目の質問は入れない", async () => {
  const id = await failWith(secondQuestion, questions);
  expect((await get(id)).error).toEqual({ ...NEEDS_INPUT, questions: [DATABASE, FEATURES] });
  const other = await failWith(questions, secondQuestion);
  expect((await get(other)).error).toEqual({ ...NEEDS_INPUT, questions: [DATABASE] });
  expect(await get(id)).not.toHaveProperty("questions");
});

test("許可を待って止まったときは、許可を求めたコマンドを入れる。自動の答えが次のターンに並んだ後でも取れる", async () => {
  const id = await failWith(approvalAfterAnswer, approvalAfterAnswer);
  expect((await get(id)).error).toEqual({ ...NEEDS_INPUT, questions: [{ kind: "approval", text: "npm publish --dry-run" }] });
});

test("質問の文が取れないときは、項目を付けずに needs-input で終える", async () => {
  t3.failRequests = true;
  const id = await failWith(questions, questions);
  t3.failRequests = false;
  expect((await get(id)).error).toEqual(NEEDS_INPUT);
});

test("質問の文は、issue のコメント、ログ、履歴、状態、get_session の run に出ない", async () => {
  const asked = structuredClone(questions);
  const [request] = Object.values(asked.requests) as { question: string; header: string; options: { label: string; description: string }[] }[][];
  Object.assign(request[0], { question: "MARK-text", header: "MARK-header", options: [{ label: "MARK-label", description: "MARK-description" }] });
  comments.length = 0;
  const id = await failWith(secondQuestion, asked);
  expect(JSON.stringify((await get(id)).error.questions[0]).match(/MARK/g)).toHaveLength(4);
  expect(comments).toHaveLength(1);
  expect(comments[0]).toContain("needs-input");
  expect(logs.join("\n")).toContain(id);
  const outside = {
    comments, logs, history: await workspace.history({ repo: null, state: null, q: null, limit: 100 }), status: await workspace.status(), runMeta: runMeta(stored(`run:${id}`) as Run, "en"),
    others: keys().filter((k) => k !== `run:${id}`).map((k) => [k, stored(k)]),
  };
  expect(JSON.stringify(outside.history)).toContain(id);
  expect(JSON.stringify(outside)).not.toContain("MARK");
});

test("続きでスレッドが動き出したら、前の run に残した質問を消す。届くまでは残す", async () => {
  const first = await failWith(secondQuestion, questions);
  const reply = async (id: string) => (await call("POST", `/api/runs/${id}/messages`, { text: "SQLite にして" })).body.run.id as string;
  const second = await reply(first);
  expect((await get(first)).error.questions).toHaveLength(2);
  expect(await get(second)).not.toHaveProperty("error");
  await tick();
  expect((await get(first)).error).toEqual(NEEDS_INPUT);
  expect(await get(second)).toMatchObject({ state: "running", parent: first });

  t3.view = at(questions, 2);
  await tick();
  t3.view = at(secondQuestion, 2);
  await tick();
  expect((await get(second)).error).toEqual({ ...NEEDS_INPUT, questions: [DATABASE] });
  t3.view = running(2);
  const third = await reply(second);
  await tick();
  expect(await get(third)).toMatchObject({ state: "running", parent: first });
  for (const id of [first, second]) expect((await get(id)).error).toEqual(NEEDS_INPUT);
});

test("決まった命令の run は、POST と GET で決めた形を返す。出力の末尾は、終わった後の1件の GET だけに付ける", async () => {
  setSystemTime(now);
  comments.length = 0;
  for (const [body, code] of [
    [{ repo: "octo/app", task: "report", issue: 1 }, "unknown_field"],
    [{ repo: "octo/app", task: "report", model: "claude-opus-5-5" }, "unknown_field"],
    [{ repo: "octo/app", task: "Report" }, "task_not_found"],
    [{ repo: "octo/app", task: "nightly" }, "task_not_found"],
  ] as const)
    expect(await call("POST", "/api/runs", body)).toMatchObject({ status: 400, body: { code } });
  const posted = await call("POST", "/api/runs", { repo: "octo/app", task: "report", source: "scheduler" });
  expect(posted.status).toBe(202);
  const keysOfRun = ["commit", "createdAt", "endedAt", "error", "exitCode", "id", "kind", "repo", "source", "startedAt", "state", "task", "updatedAt", "waitUntil"];
  expect(Object.keys(posted.body.run).sort()).toEqual(keysOfRun);
  expect(posted.body.run).toMatchObject({ kind: "task", repo: "octo/app", task: "report", commit: HEAD, source: "scheduler", state: "queued", exitCode: null, error: null, startedAt: null, endedAt: null });
  const id = posted.body.run.id as string;
  expect(await call("POST", "/api/runs", { repo: "octo/app", task: "report" })).toMatchObject({ status: 409, body: { code: "run_exists", run: { id } } });
  expect(await call("POST", `/api/runs/${id}/messages`, { text: "もう一度" })).toMatchObject({ status: 409, body: { code: "run_no_thread" } });

  onMain(id);
  await tick();
  expect((await call("GET", `/api/runs/${id}`)).body.run).toMatchObject({ state: "running", output: null });
  task.seen = { ...task.seen, state: "done", exitCode: 0, tail: "sent 3 items\n", bytes: 13, endedAt: 2 };
  await tick();
  const got = (await call("GET", `/api/runs/${id}`)).body.run;
  expect(Object.keys(got).sort()).toEqual([...keysOfRun, "output"].sort());
  expect(got).toMatchObject({ state: "done", exitCode: 0, error: null, output: { tail: "sent 3 items\n", bytes: 13, truncated: false } });
  const listed = (await call("GET", "/api/runs?source=scheduler")).body.runs;
  expect(listed.map((r: { id: string }) => r.id)).toEqual([id]);
  expect(listed[0]).not.toHaveProperty("output");
  expect(comments).toEqual([]);
});
