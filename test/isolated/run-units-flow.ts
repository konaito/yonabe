import { beforeEach, expect, test } from "bun:test";
import { stateOf, type Session } from "../../lib/history";
import { msg } from "../../lib/messages";
import { classifyFailure, type Run } from "../../lib/runs";
import { alarmOf, api, boxes, boxOf, bucket, clock, countAlarms, crash, cut, cutStarts, endTurn, github, logs, MIN, node, pass, phaseOf, post, put, redeploy, reset, rpc, run, stored, threadOf, until, upgradeFrom } from "./cluster";

const state = (id: string) => run(id).state;
const code = (id: string) => (run(id).error?.message as { code: string } | undefined)?.code;
const running = (id: string) => until(`${id} running`, () => state(id) === "running");
const units = () => Object.keys(stored<Record<string, unknown>>("boxes") ?? {});
/** run のスレッドが PR を出してターンを終えた形にし、run が終わるまで進める */
async function finish(id: string, pr = 100 + github.pulls.length) {
  const r = run(id);
  if (!github.pulls.some((p) => p.branch === r.branch)) github.pulls.push({ number: pr, branch: r.branch });
  endTurn(threadOf(r));
  await until(`${id} ended`, () => !["queued", "starting", "running"].includes(state(id)));
}
const stopped = (box: string) => until(`${box} stopped`, () => phaseOf(`container:${box}`) === "stopped" && !units().includes(box));
const followUp = async (pr: number, text = "テストを足して") => {
  const r = await api.createRun({ repo: "octo/app", pr, text, new: false, source: null, model: null }, "t_1", null);
  if (r.status !== 202) throw new Error(JSON.stringify(r));
  return r.run!;
};
/** 次の起動の途中で落ちないよう、main も台も alarm が残っていないことを見る */
const quiet = () => [...boxes.keys()].map((b) => alarmOf(b === "main" ? "main" : `container:${b}`)).concat(alarmOf("main")).every((a) => a === null);

beforeEach(() => reset({ MAX_CONTAINERS: "2" }));

test("台数を渡さない導入でも、1のままの導入でも、run はどれも専用の台で動き、main を起こさない（#96）", async () => {
  for (const vars of [{}, { MAX_CONTAINERS: "1" }] as Record<string, string>[]) {
    await reset(vars);
    const r = await post();
    expect(r.container).toBe(`run-${r.id.slice(2)}`);
    await running(r.id);
    expect([...boxes.keys()]).toEqual([r.container!]);
    await finish(r.id);
    expect(state(r.id)).toBe("done");
    await pass(10 * MIN);
    expect([phaseOf(`container:${r.container}`), phaseOf("main"), quiet()]).toEqual(["stopped", "none", true]);
  }
});

test("月の時間は全部の台の合計で数える。main と run の台が並んで動くと、1台のときの半分の時間で両方が止まる（#96）", async () => {
  await reset({ MAX_CONTAINER_HOURS_PER_MONTH: "1", MAX_RUN_MINUTES: "300", IDLE_MINUTES: "240" });
  await api.start();
  const from = clock();
  const r = await post();
  await running(r.id);
  expect([phaseOf("main"), units()]).toEqual(["running", [r.container!]]);
  await pass(from + 20 * MIN - clock());
  expect(units()).toEqual([r.container!]);
  const used = (await api.status()).usage.usedMs;
  expect(used).toBeGreaterThanOrEqual(38 * MIN);
  expect(used).toBeLessThanOrEqual(40 * MIN);
  await until("both stopped", () => phaseOf("main") === "stopped" && !units().length, 90 * MIN);
  expect(clock() - from).toBeGreaterThanOrEqual(29 * MIN);
  expect(clock() - from).toBeLessThanOrEqual(33 * MIN);
  expect(code(r.id)).toBe("stopped_month_limit");
  expect((await api.status()).usage.usedMs).toBeGreaterThanOrEqual(60 * MIN);
  expect(await api.start()).toMatchObject({ ok: false, error: { code: "month_limit" } });
});

test("既定の台数で、run の台は自分の会話と repo だけを持つ。main の会話はほかの台に入らない（#96）", async () => {
  await reset();
  await api.start();
  await until("main running", () => phaseOf("main") === "running");
  boxOf("main").home.repos.push("octo/private-notes");
  const a = await post();
  await running(a.id);
  const b = await post();
  await finish(a.id);
  await stopped(a.container!);
  await running(b.id);
  for (const r of [a, b]) expect([boxOf(r.container!).home.repos, Object.keys(boxOf(r.container!).home.threads)]).toEqual([["octo/app"], [run(r.id).threadId!]]);
  expect(Object.keys(boxOf("main").home.threads)).toEqual([]);
  crash(b.container!);
  await until("b failed", () => state(b.id) === "failed");
  expect(phaseOf("main")).toBe("running");
});

test("台数が2なら、issue の run は専用の台で始まって PR が出る。main は起きず、台は3分で保存して止まる", async () => {
  const r = await post();
  expect(r).toMatchObject({ state: "starting", container: `run-${r.id.slice(2)}` });
  await running(r.id);
  const box = boxOf(r.container!);
  expect([phaseOf("main"), boxes.has("main"), units()]).toEqual(["none", false, [r.container!]]);
  expect(run(r.id)).toMatchObject({ model: "claude-opus-5-5", turns: 1 });
  expect(Object.values(box.runFiles)[0]).toContain(`branch=${r.branch}`);
  await pass(5 * MIN);
  expect(state(r.id)).toBe("running");
  await finish(r.id, 34);
  expect(run(r.id)).toMatchObject({ state: "done", prNumber: 34 });
  const ended = clock();
  await stopped(r.container!);
  expect(clock() - ended).toBeLessThanOrEqual(4 * MIN);
  expect((stored<{ reason: string }>("session", `container:${r.container}`))!.reason).toBe("idle");
  expect([...bucket.keys()].every((k) => k.startsWith(`workspaces/${r.container}/`))).toBe(true);
  expect(stored<object>(`sess:${run(r.id).threadId}`)).toMatchObject({ container: r.container, runId: r.id, branch: r.branch });
  await pass(30 * MIN);
  expect(quiet()).toBe(true);
  expect(github.comments).toEqual([]);
});

test("PR への続きは、元の台を退避から起こし、同じスレッドに送る。run のファイルは T3 Code より先に書く", async () => {
  const first = await post();
  await running(first.id);
  await finish(first.id, 34);
  await stopped(first.container!);
  const box = boxOf(first.container!);
  const { environment } = box.home;
  box.log.length = 0;
  const next = await followUp(34);
  expect(next).toMatchObject({ kind: "follow-up", container: first.container, threadId: run(first.id).threadId, parent: first.id });
  await running(next.id);
  expect(box.home.environment).toBe(environment);
  expect(box.log.indexOf("state.mjs restore")).toBeGreaterThan(-1);
  expect(box.log.indexOf("state.mjs runfiles")).toBeGreaterThan(-1);
  expect(box.log.indexOf("state.mjs runfiles")).toBeLessThan(box.log.indexOf("start-t3"));
  expect(threadOf(next).sent).toHaveLength(1);
  expect(threadOf(next).sent[0]).toContain("テストを足して");
  await finish(next.id);
  expect(state(next.id)).toBe("done");
  expect(Object.keys(box.home.threads)).toHaveLength(1);
  expect(boxes.has("main")).toBe(false);
});

test("台がまだ動いている間に来た続きは、その台が1分以内に始める。起こし直さない", async () => {
  const first = await post();
  await running(first.id);
  await finish(first.id, 34);
  const next = await followUp(34);
  expect(next.state).toBe("queued");
  const at = clock();
  await running(next.id);
  expect(clock() - at).toBeLessThanOrEqual(MIN);
  expect(boxOf(first.container!).boots).toBe(1);
});

test("止めている途中の台に来た続きは、止まった後に台を起こし直して送る", async () => {
  const first = await post();
  await running(first.id);
  await finish(first.id, 34);
  await until("stopping", () => phaseOf(`container:${first.container}`) === "stopping");
  const next = await followUp(34);
  expect(next.state).toBe("queued");
  await running(next.id);
  expect(boxOf(first.container!).boots).toBe(2);
  expect(threadOf(next).sent).toHaveLength(1);
});

test("起動の途中で人が止めた台への続きも、止まり終えた後に起こし直して送る", async () => {
  const first = await post();
  await running(first.id);
  await finish(first.id, 34);
  await stopped(first.container!);
  const cancelled = await followUp(34);
  const box = boxOf(first.container!);
  let next: Run | undefined;
  box.during.set("state.mjs restore", async () => {
    box.during.clear();
    await api.stop();
    expect(phaseOf(`container:${first.container}`)).toBe("stopping");
    next = await followUp(34, "もう一度");
  });
  await until("stopped by user", () => state(cancelled.id) === "failed");
  expect([code(cancelled.id), state(next!.id)]).toEqual(["stopped_by_user", "starting"]);
  await running(next!.id);
  expect(threadOf(next!).sent).toHaveLength(1);
  expect(threadOf(next!).sent[0]).toContain("もう一度");
});

test("台帳の控えに無い台が止めている途中でも、run は待ちに戻り、止まり終えるとすぐ始まる", async () => {
  const first = await post();
  await running(first.id);
  await finish(first.id, 34);
  await until("stopping", () => phaseOf(`container:${first.container}`) === "stopping");
  put("boxes", {});
  const next = await followUp(34);
  expect([next.state, units()]).toEqual(["queued", []]);
  await until("stopped", () => phaseOf(`container:${first.container}`) !== "stopping");
  expect([state(next.id), phaseOf(`container:${first.container}`), run(next.id).startTries]).toEqual(["starting", "starting", undefined]);
  await running(next.id);
  expect(threadOf(next).sent).toHaveLength(1);
});

for (const main of [false, true])
  test(`枠が埋まっていれば待ち、空くと人の操作なしで始まる。main は${main ? "動いている" : "止まっている"}`, async () => {
    if (main) expect(await api.start()).toEqual({ ok: true });
    const a = await post();
    const b = await post();
    expect([a.state, b.state]).toEqual(["starting", "queued"]);
    await running(a.id);
    await pass(10 * MIN);
    expect([state(b.id), units()]).toEqual(["queued", [a.container!]]);
    await finish(a.id);
    await until("a stopped", () => phaseOf(`container:${a.container}`) === "stopped");
    expect(state(b.id)).toBe("starting");
    await running(b.id);
    expect(units()).toEqual([b.container!]);
    await finish(b.id);
    expect([state(a.id), state(b.id)]).toEqual(["done", "done"]);
  });

test("run が枠を使い切っていても、人は main を起こせる", async () => {
  const [a, b] = [await post(), await post()];
  await running(a.id);
  expect(await api.start()).toEqual({ ok: true });
  await until("main running", () => phaseOf("main") === "running");
  expect([state(a.id), state(b.id)]).toEqual(["running", "queued"]);
  expect(await api.status()).toMatchObject({ phase: "running", runContainers: 1 });
});

test("1台が落ちても、ほかの台の run と main は動き続ける。落ちた台の run だけが失敗し、issue に1回書く", async () => {
  await reset({ MAX_CONTAINERS: "3" });
  await api.start();
  const [a, b] = [await post(), await post()];
  await running(a.id);
  await running(b.id);
  crash(a.container!);
  await until("a failed", () => state(a.id) === "failed");
  expect([code(a.id), state(b.id), phaseOf("main")]).toEqual(["stopped_lost", "running", "running"]);
  expect(github.comments.map((c) => c.issue)).toEqual([a.issue]);
  expect(await post(a.issue)).toMatchObject({ issue: a.issue });
  await finish(b.id);
  expect(state(b.id)).toBe("done");
});

test("途中で止まった台の会話は、履歴に動いているまま残らない。続きで台が起きれば、T3 Code の状態に戻る", async () => {
  const shown = (id: string) => stateOf(stored<Session>(`sess:${run(id).threadId}`)!);
  const a = await post();
  await running(a.id);
  await pass(11 * MIN);
  expect(shown(a.id)).toBe("running");
  crash(a.container!);
  await until("a failed", () => state(a.id) === "failed");
  expect([shown(a.id), stored<Session>(`sess:${run(a.id).threadId}`)!.error]).toEqual(["failed", { code: "stopped_lost" }]);
  const b = await post();
  await running(b.id);
  await pass(2 * MIN);
  await api.stop();
  await until("b failed", () => state(b.id) === "failed");
  expect(shown(b.id)).toBe("failed");
  const next = (await api.sendMessage(a.id, "続けて", "t_1", null)).run!;
  await running(next.id);
  await pass(2 * MIN);
  expect(shown(next.id)).toBe("running");
});

test("台の起動に失敗した run は、起動の失敗で終わる。待っていた run は続けて始まる", async () => {
  const a = await post();
  const b = await post();
  boxOf(a.container!).fail.add("start-t3");
  await until("a failed", () => state(a.id) === "failed");
  expect(code(a.id)).toBe("stopped_boot_failed");
  await running(b.id);
});

test("止まった知らせが台帳に届かなくても、run を失敗にし、使った時間を足し、待っている run を始める", async () => {
  const [a, b] = [await post(), await post()];
  await running(a.id);
  cut.add("main.unitClosed");
  crash(a.container!);
  await until("a lost", () => phaseOf(`container:${a.container}`) === "stopped");
  expect([state(a.id), state(b.id)]).toEqual(["running", "queued"]);
  cut.clear();
  await running(b.id);
  expect([state(a.id), code(a.id)]).toEqual(["failed", "stopped_lost"]);
  expect((stored<{ ms: number }>("usage"))!.ms).toBeGreaterThan(0);
});

test("起こす頼みが台に届かなければ1回だけ並べ直し、届けば動く。2回とも届かなければ失敗にする", async () => {
  cutStarts(1);
  const a = await post();
  expect([a.state, units()]).toEqual(["starting", [a.container!]]);
  await running(a.id);
  expect(run(a.id).startTries).toBe(1);
  await api.cancelRun(a.id, "t_1");
  await stopped(a.container!);
  cutStarts(2);
  const b = await post();
  await until("b failed", () => state(b.id) === "failed");
  expect([code(b.id), boxes.has(b.container!), units()]).toEqual(["stopped_lost", false, []]);
  await pass(30 * MIN);
  expect(quiet()).toBe(true);
});

test("人が止めると、動いている run も待っている run も終わり、次の台は起きない", async () => {
  const [a, b] = [await post(), await post()];
  await running(a.id);
  expect(await api.stop()).toEqual({ ok: true });
  await pass(60 * MIN);
  expect([a, b].map((r) => [state(r.id), code(r.id)])).toEqual([["failed", "stopped_by_user"], ["failed", "stopped_by_user"]]);
  expect([boxes.has(b.container!), units(), quiet()]).toEqual([false, [], true]);
  expect(github.comments).toEqual([]);
});

test("Claude の利用上限に当たると、まだ送っていない run も同じ理由で終わる", async () => {
  const [a, b] = [await post(), await post()];
  await running(a.id);
  endTurn(threadOf(run(a.id)), { status: "failed", failure: "You've hit your limit" });
  await until("a failed", () => state(a.id) === "failed");
  expect([run(a.id).error!.kind, state(b.id), code(b.id)]).toEqual(["limit", "failed", "claude_limit_previous"]);
  expect(boxes.has(b.container!)).toBe(false);
});

test("中止すると、その台の Claude Code だけを止める。待っている run の中止は、台を起こさずに終わる", async () => {
  const [a, b] = [await post(), await post()];
  await running(a.id);
  expect((await api.cancelRun(b.id, "t_1")).ok).toBe(true);
  expect((await api.cancelRun(a.id, "t_1")).ok).toBe(true);
  expect(threadOf(run(a.id)).killed).toBe(1);
  expect([state(a.id), state(b.id)]).toEqual(["cancelled", "cancelled"]);
  await stopped(a.container!);
  expect(boxes.has(b.container!)).toBe(false);
});

test("スレッドを起こしている間に中止された run は、起こしたスレッドを止め、中止のまま終わる", async () => {
  const a = await post();
  boxOf(a.container!).during.set("t3 thread start", async () => void (await api.cancelRun(a.id, "t_1")));
  await until("thread", () => Boolean(run(a.id).threadId));
  expect([state(a.id), threadOf(run(a.id)).killed]).toEqual(["cancelled", 1]);
  await stopped(a.container!);
});

test("足りない環境変数で終わった run は、値がそろうと同じ台で続く", async () => {
  const a = await post();
  await running(a.id);
  boxOf(a.container!).envNeed.push({ repo: "octo/app", names: ["API_KEY"], thread: run(a.id).threadId });
  endTurn(threadOf(run(a.id)));
  await until("a failed", () => state(a.id) === "failed");
  expect([run(a.id).error!.kind, run(a.id).envNeeded]).toEqual(["needs-env", ["API_KEY"]]);
  await stopped(a.container!);
  expect(await api.setRepoEnv("octo/app", "API_KEY", "v")).toMatchObject({ ok: true, continued: 1 });
  const next = run(run(a.id).envResumed!);
  expect(next.container).toBe(a.container!);
  await running(next.id);
  expect(threadOf(next).sent[0]).toContain("API_KEY");
});

test("ターンの途中で知らせた足りない環境変数は、台の1分ごとの見回りが台帳へ送る", async () => {
  const a = await post();
  await running(a.id);
  boxOf(a.container!).envNeed.push({ repo: "octo/app", names: ["API_KEY"], thread: run(a.id).threadId });
  await pass(2 * MIN);
  expect([state(a.id), run(a.id).envNeeded]).toEqual(["running", ["API_KEY"]]);
});

test("質問への答え、催促、やり直しを台が送る。間隔を待つ間も台は止まらない", async () => {
  const a = await post();
  await running(a.id);
  const t = () => threadOf(run(a.id));
  for (let i = 0; i < 3; i++) {
    endTurn(t(), { status: "failed", failure: "socket hang up" });
    await until(`retry ${i}`, () => run(a.id).retries === i + 1);
  }
  endTurn(t(), { reply: "できた" });
  await until("nudge", () => run(a.id).nudged === 1);
  endTurn(t(), { reply: "直せない" });
  await until("no pr", () => state(a.id) === "failed");
  expect([run(a.id).error!.kind, t().sent.length, boxOf(a.container!).boots]).toEqual(["no-pr", 4, 1]);
  expect(github.comments).toHaveLength(1);
});

test("スレッドを起こせずにやり直す間、台を止めない。止めるまでの時間が一番短い1分でも、同じ台でやり直す", async () => {
  put("limitOverrides", { apiIdleMinutes: 1 });
  const a = await post();
  boxOf(a.container!).fail.add("t3 thread start: timeout");
  await until("retry", () => state(a.id) === "queued");
  boxOf(a.container!).fail.clear();
  await running(a.id);
  expect([run(a.id).startTries, boxOf(a.container!).boots]).toEqual([1, 1]);
});

test("台を起こす途中で台帳が切れても、見張りが並べ直して始める", async () => {
  const a = await post();
  await running(a.id);
  const b = await post();
  expect(alarmOf("main")).not.toBeNull();
  put(`run:${b.id}`, { ...run(b.id), state: "starting" });
  await finish(a.id);
  await running(b.id);
  expect(run(b.id).startTries).toBe(1);
});

test("1件の時間の上限で、台の Claude Code を止めてから run を終える", async () => {
  const a = await post();
  await running(a.id);
  await until("timeout", () => state(a.id) === "failed");
  expect([code(a.id), threadOf(run(a.id)).killed]).toEqual(["run_timeout", 1]);
  expect(clock() - run(a.id).startedAt!).toBeLessThanOrEqual(31 * MIN);
});

test("24時間始められない run は失敗にして issue に書く。待つ間の見張りは5分に1回までで、終われば予約しない", async () => {
  const a = await post();
  const b = await post();
  await running(a.id);
  put("claudeHold", { until: clock() + 48 * 60 * MIN, message: msg("unknown_reason") });
  await finish(a.id);
  await stopped(a.container!);
  const alarms = await countAlarms(() => until("b ended", () => state(b.id) !== "queued", 30 * 60 * MIN));
  expect([state(b.id), code(b.id)]).toEqual(["failed", "run_queue_timeout"]);
  expect(clock() - b.createdAt).toBeLessThanOrEqual(24 * 60 * MIN + 10 * MIN);
  expect(github.comments.map((c) => c.issue)).toEqual([b.issue]);
  expect(alarms).toBeLessThanOrEqual(24 * 12 + 2);
  await pass(30 * MIN);
  expect([quiet(), boxes.has(b.container!)]).toEqual([true, false]);
});

test("待っている間に月の上限に届いたら、失敗にする", async () => {
  const [a, b] = [await post(), await post()];
  await running(a.id);
  put("usage", { month: "2026-12", ms: 40 * 60 * MIN });
  await until("both ended", () => state(a.id) === "failed" && state(b.id) === "failed");
  expect([code(a.id), code(b.id)]).toEqual(["stopped_month_limit", "month_limit"]);
  expect(boxes.has(b.container!)).toBe(false);
});

const postWithKey = (key: string) => api.createRun({ repo: "octo/app", issue: 900, source: null, model: null }, "t_1", key);

test("台を起こせずに429を返した run は、同じ Idempotency-Key で送り直すと、前の失敗を返さずに受け付け直す（専用の台）", async () => {
  await reset({ MAX_CONTAINERS: "3" });
  const a = await post();
  await running(a.id);
  await pass(2 * MIN);
  put("usage", { month: "2026-12", ms: 40 * 60 * MIN - MIN });
  const first = await postWithKey("key-unit");
  expect([first.status, first.error?.code]).toEqual([429, "month_limit"]);
  const again = await postWithKey("key-unit");
  expect([again.status, again.error?.code]).toEqual([429, "month_limit"]);
  put("usage", { month: "2026-12", ms: 0 });
  const later = await postWithKey("key-unit");
  expect(later.status).toBe(202);
  expect((await postWithKey("key-unit"))).toMatchObject({ status: 200, run: { id: later.run!.id } });
});

test("main を起こせずに429を返した続きの run は、同じ Idempotency-Key で送り直すと、前の失敗を返さずに受け付け直す（main）", async () => {
  await upgradeFrom("stopped");
  const old = stored<string[]>("runIds")!.map(run).find((r) => r.state === "done")!;
  github.pulls.push({ number: 34, branch: old.branch });
  const send = () => api.sendMessage(old.id, "続けて", "t_1", "key-main");
  const a = await post(900);
  await running(a.id);
  const ledger = node("main") as unknown as { startUnit(id: string): Promise<{ ok: boolean }>; stopUnit(id: string): Promise<boolean> };
  expect((await ledger.startUnit("chat-1")).ok).toBe(true);
  for (let i = 0; i < 2; i++) {
    const refused = await send();
    expect([refused.status, refused.error?.code]).toEqual([429, "container_limit"]);
  }
  await ledger.stopUnit("chat-1");
  await stopped("chat-1");
  const later = await send();
  expect(later.status).toBe(202);
  expect(later.run!.container).toBeUndefined();
  expect(await send()).toMatchObject({ status: 200, run: { id: later.run!.id } });
});

test("専用の台の会話の続きは、1のままの設定で出し直しても、main が動いている横でその台で動く（#96）", async () => {
  const a = await post();
  await running(a.id);
  await finish(a.id, 34);
  await stopped(a.container!);
  redeploy({ MAX_CONTAINERS: "1" });
  await api.start();
  await until("main running", () => phaseOf("main") === "running");
  const next = await followUp(34);
  expect(next).toMatchObject({ state: "starting", container: a.container });
  await running(next.id);
  expect(phaseOf("main")).toBe("running");
  expect(threadOf(next).sent).toHaveLength(1);
});

test("台が持つのは自分の run だけ。ほかの台の run を、id を知っていても読めず、書けない", async () => {
  await reset({ MAX_CONTAINERS: "3" });
  const [a, b] = [await post(), await post()];
  await running(a.id);
  await running(b.id);
  const ledger = (await import("../../durable-objects/workspace")).Workspace.get("main") as unknown as { unitRun(id: string, s: string, op: string, args: unknown[]): Promise<unknown> };
  const s = stored<Record<string, { session: string }>>("boxes")![a.container!].session;
  await ledger.unitRun(a.container!, s, "did", [b.id, { do: "stop", error: { kind: "internal", message: "x" } }, 0]);
  expect(await ledger.unitRun(a.container!, s, "begin", [b.id])).toBeNull();
  expect(state(b.id)).toBe("running");
  expect(ledger.unitRun(a.container!, "stale", "look", [])).rejects.toThrow();
  expect(ledger.unitRun(a.container!, s, "constructor", [])).rejects.toThrow("not a run operation");
});

test("status の記録は、main のものも台のものも、同じ中身で console にも1行ずつ出る（#55）", async () => {
  const r = await post();
  await running(r.id);
  await finish(r.id, 34);
  await stopped(r.container!);
  await api.start();
  await until("main running", () => phaseOf("main") === "running");
  await api.stop();
  await until("main stopped", () => phaseOf("main") === "stopped");
  const notes = stored<Record<string, unknown>[]>("log")!.map(({ at, event, ...data }) => ({ workspace: event, ...data }));
  expect(notes.length).toBeLessThan(60);
  const of = (container?: string) => notes.filter((n) => (n as { container?: string }).container === container).map((n) => n.workspace);
  expect(of(r.container)).toEqual(expect.arrayContaining(["started", "run-started", "saved", "stopped"]));
  expect(of()).toEqual(expect.arrayContaining(["run-queued", "run-done", "started", "saved", "stopped"]));
  expect(logs.filter((l) => l.startsWith('{"workspace":')).map((l) => JSON.parse(l) as object).reverse()).toEqual(notes);
});

// ---- main の ~/.claude の写し（#51）

type Copies = { fingerprint: string; copies: { object: string; at: number }[] };
const copies = () => stored<Copies>("claudeConfig");
const mainCycle = async (claude?: Record<string, string>) => {
  expect(await api.start()).toEqual({ ok: true });
  await until("main running", () => phaseOf("main") === "running");
  if (claude) boxOf("main").home.claude = claude;
  await pass(MIN);
  await api.stop();
  await until("main stopped", () => phaseOf("main") === "stopped");
};

test("main の ~/.claude の写しを、main が止まったままの台が起動のたびに広げる。台の書き換えは main に戻らない", async () => {
  await mainCycle({ "skills/review/SKILL.md": "review" });
  const saved = copies()!;
  expect(saved.copies).toHaveLength(1);
  expect(saved.copies[0].object.startsWith("claude-config/")).toBe(true);
  expect(bucket.has(saved.copies[0].object)).toBe(true);
  const r = await post();
  await running(r.id);
  const box = boxOf(r.container!);
  expect(phaseOf("main")).toBe("stopped");
  expect(box.home.claude).toEqual({ "skills/review/SKILL.md": "review" });
  expect(box.log.indexOf("state.mjs claude-apply")).toBeGreaterThan(-1);
  expect(box.log.indexOf("state.mjs claude-apply")).toBeLessThan(box.log.indexOf("start-t3"));
  box.home.claude["skills/review/SKILL.md"] = "changed by the run";
  box.home.claude["skills/extra/SKILL.md"] = "added by the run";
  await finish(r.id, 34);
  await stopped(r.container!);
  expect(box.log).not.toContain("state.mjs claude-save");
  expect(copies()).toEqual(saved);
  expect(bucket.get(saved.copies[0].object)).toBe(JSON.stringify({ "skills/review/SKILL.md": "review" }));
  const own = [...bucket.keys()].filter((k) => k.startsWith(`workspaces/${r.container}/`));
  expect(own.length).toBeGreaterThan(0);
  for (const k of own) expect(JSON.parse(bucket.get(k)!).claude).toEqual({});
  const next = await followUp(34);
  await running(next.id);
  expect(box.home.claude).toEqual({ "skills/review/SKILL.md": "review" });
  await mainCycle();
  expect(boxOf("main").home.claude).toEqual({ "skills/review/SKILL.md": "review" });
});

test("run でない台も、起こすときに main の写しを広げる", async () => {
  await mainCycle({ "CLAUDE.md": "rules" });
  expect(await (api as unknown as { startUnit(id: string): Promise<{ ok: boolean }> }).startUnit("chat-1")).toEqual({ ok: true });
  await until("chat-1 running", () => phaseOf("container:chat-1") === "running");
  expect(boxOf("chat-1").home.claude).toEqual({ "CLAUDE.md": "rules" });
});

test("人が止まった台の画面から起こした台は、そのときの main の写しを広げる", async () => {
  await mainCycle({ "skills/old/SKILL.md": "old" });
  const r = await post();
  await running(r.id);
  await finish(r.id);
  await stopped(r.container!);
  await mainCycle({ "skills/new/SKILL.md": "new" });
  const ledger = api as unknown as { startEnvironment(env: string): Promise<{ ok: boolean }> };
  expect(await ledger.startEnvironment(boxOf(r.container!).home.environment)).toEqual({ ok: true });
  await until("unit running", () => phaseOf(`container:${r.container}`) === "running");
  expect(boxOf(r.container!).home.claude).toEqual({ "skills/new/SKILL.md": "new" });
});

test("写す分が変わらない保存では写しを作り直さない。写しは新しい2つまでで、消すのは写しだけ", async () => {
  await mainCycle({ a: "1" });
  const first = copies()!;
  await mainCycle();
  expect(copies()).toEqual(first);
  await mainCycle({ a: "2" });
  await mainCycle({ a: "3" });
  expect(copies()!.copies.map((c) => bucket.get(c.object))).toEqual([JSON.stringify({ a: "3" }), JSON.stringify({ a: "2" })]);
  expect(bucket.has(first.copies[0].object)).toBe(false);
  expect([...bucket.keys()].filter((k) => k.startsWith("claude-config/"))).toHaveLength(2);
  const backup = stored<{ object: string }[]>("backups")![0].object;
  const sessions = [...bucket.keys()].filter((k) => !k.startsWith("claude-config/"));
  put("claudeConfig", { ...copies()!, copies: [...copies()!.copies, { object: backup, keyBox: "", size: 1, at: 1 }] });
  await mainCycle({ a: "4" });
  expect(bucket.has(backup)).toBe(true);
  expect(copies()!.copies.map((c) => bucket.get(c.object))).toEqual([JSON.stringify({ a: "4" }), JSON.stringify({ a: "3" })]);
  const kept = stored<{ object: string }[]>("backups")!.map((b) => b.object);
  expect(kept.every((k) => bucket.has(k))).toBe(true);
  const removed = sessions.filter((k) => !bucket.has(k));
  expect(removed).toHaveLength(1);
  expect(kept).not.toContain(removed[0]);
});

test("写しが無いときも、広げられないときも、台は起きて run は進む", async () => {
  const a = await post();
  await running(a.id);
  expect(boxOf(a.container!).log).not.toContain("state.mjs claude-apply");
  await finish(a.id, 34);
  await stopped(a.container!);
  await mainCycle({ "skills/x/SKILL.md": "x" });
  await mainCycle({ "skills/x/SKILL.md": "y" });
  const [newest, older] = copies()!.copies;
  bucket.delete(newest.object);
  const b = await post();
  await running(b.id);
  expect(boxOf(b.container!).home.claude).toEqual({ "skills/x/SKILL.md": "x" });
  await finish(b.id, 35);
  await stopped(b.container!);
  bucket.delete(older.object);
  const c = await post();
  await running(c.id);
  expect(boxOf(c.container!).home.claude).toEqual({});
  expect(stored<{ event: string }[]>("log")!.some((n) => n.event === "claude-config-failed")).toBe(true);
});

test("main のイメージが古く写しを作れなくても、main の保存は終わり、記録は1回だけ書く", async () => {
  boxOf("main").fail.add("state.mjs claude-save: unknown command: claude-save");
  expect(await api.start()).toEqual({ ok: true });
  await until("main running", () => phaseOf("main") === "running");
  const main = boxOf("main");
  main.home.claude = { a: "1" };
  main.home.threads.t = { threadId: "t", title: "t", branch: "b", status: "running", runCount: 1, reply: "", failure: "", sent: [], killed: 0, updatedAt: clock() };
  await pass(MIN);
  endTurn(main.home.threads.t);
  await pass(MIN);
  await api.stop();
  await until("main stopped", () => phaseOf("main") === "stopped");
  expect(stored<{ object: string; live: boolean }[]>("backups")!.map((b) => b.live)).toEqual([false, true]);
  expect(copies()).toBeUndefined();
  expect(stored<{ event: string }[]>("log")!.filter((n) => n.event === "claude-config-failed")).toHaveLength(1);
});

const HOUR = 60 * MIN;
const WEEKLY = "Claude API rate limit reached. Try again later. You've hit your weekly limit · resets Dec 23, 3am (UTC)";
const KEY = { kind: "api-key", value: "sk-ant-api03-" + "K".repeat(40) };
const ask = () => api.createRun({ repo: "octo/app", issue: 900, source: null, model: null }, "t_1", null);
async function hitLimit(failure: string) {
  const r = await post();
  await running(r.id);
  endTurn(threadOf(run(r.id)), { status: "failed", failure });
  await until("the run hits the limit", () => state(r.id) === "failed");
  return run(r.id);
}

test("週の利用上限は、run にリセットの時刻を書き、新しい run は6時間だけ止める。続けて当たれば、また6時間止める（#103）", async () => {
  for (let i = 0; i < 2; i++) {
    const r = await hitLimit(WEEKLY);
    expect(r.error).toMatchObject({ kind: "limit", resetAt: Date.UTC(2026, 11, 23, 3) });
    const held = await ask();
    expect([held.status, held.error?.code]).toEqual([429, "claude_limit_hold"]);
    expect(held.retryAfter! * 1000).toBeGreaterThan(5.9 * HOUR);
    expect(held.retryAfter! * 1000).toBeLessThanOrEqual(6 * HOUR);
    await pass(6 * HOUR);
  }
  expect((await ask()).status).toBe(202);
});

test("6時間より早くリセットされるなら、その時刻まで止める（#103）", async () => {
  await hitLimit("You've hit your limit · resets 5:30am (UTC)");
  expect(stored<{ until: number }>("claudeHold")!.until).toBe(Date.UTC(2026, 11, 16, 5, 30));
});

test("Claude の認証の情報を保存するか消すと、利用上限の止めを解く（#103）", async () => {
  for (const change of [() => api.setKey(KEY), () => api.deleteKey()]) {
    await reset({ MAX_CONTAINERS: "2" });
    await hitLimit(WEEKLY);
    expect((await ask()).status).toBe(429);
    await change();
    expect((await ask()).status).toBe(202);
  }
});

test("認証の情報を替える前に始まった run の失敗が後から届いても、新しい run を止めない（#103）", async () => {
  for (const change of [() => api.setKey(KEY), () => api.deleteKey()]) {
    await reset({ MAX_CONTAINERS: "2" });
    const old = await post();
    await running(old.id);
    await pass(MIN);
    const { session } = stored<Record<string, { session: string }>>("boxes")![old.container!];
    await change();
    await node("main").unitRun(old.container!, session, "did", [old.id, { do: "stop", error: classifyFailure(WEEKLY, clock()) }, 1]);
    expect(run(old.id).error?.kind).toBe("limit");
    expect(stored("claudeHold")).toBeUndefined();
    expect((await ask()).status).toBe(202);
  }
});
